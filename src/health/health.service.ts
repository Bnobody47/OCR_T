import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { EnvConfig } from '../config/env.schema.js';
import { PrismaService } from '../prisma/prisma.service.js';

export interface DependencyCheckResult {
  status: 'up' | 'down';
  latencyMs?: number;
  error?: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  timestamp: string;
  checks: {
    database: DependencyCheckResult;
    redis: DependencyCheckResult;
    storage: DependencyCheckResult;
  };
}

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async check(): Promise<HealthReport> {
    const [database, redis, storage] = await Promise.all([
      this.checkDatabase(),
      this.checkRedis(),
      this.checkStorage(),
    ]);

    const allUp =
      database.status === 'up' &&
      redis.status === 'up' &&
      storage.status === 'up';

    return {
      status: allUp ? 'ok' : 'degraded',
      timestamp: new Date().toISOString(),
      checks: { database, redis, storage },
    };
  }

  private async checkDatabase(): Promise<DependencyCheckResult> {
    const started = Date.now();
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'up', latencyMs: Date.now() - started };
    } catch (err) {
      return {
        status: 'down',
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Database check failed',
      };
    }
  }

  private async checkRedis(): Promise<DependencyCheckResult> {
    const started = Date.now();
    const host = this.config.get('REDIS_HOST', { infer: true });
    const port = this.config.get('REDIS_PORT', { infer: true });
    const password = this.config.get('REDIS_PASSWORD', { infer: true });

    const client = new Redis({
      host,
      port,
      password: password || undefined,
      lazyConnect: true,
      connectTimeout: 1500,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });

    try {
      await client.connect();
      await client.ping();
      return { status: 'up', latencyMs: Date.now() - started };
    } catch (err) {
      return {
        status: 'down',
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Redis check failed',
      };
    } finally {
      client.disconnect();
    }
  }

  private async checkStorage(): Promise<DependencyCheckResult> {
    const started = Date.now();
    const storageDir = path.resolve(
      this.config.get('STORAGE_LOCAL_DIR', { infer: true }),
    );
    try {
      await fs.mkdir(storageDir, { recursive: true });
      await fs.access(storageDir, fs.constants.R_OK | fs.constants.W_OK);
      return { status: 'up', latencyMs: Date.now() - started };
    } catch (err) {
      return {
        status: 'down',
        latencyMs: Date.now() - started,
        error: err instanceof Error ? err.message : 'Storage check failed',
      };
    }
  }
}
