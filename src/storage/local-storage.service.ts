import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../config/env.schema.js';
import type { StorageService } from './storage.interface.js';

@Injectable()
export class LocalStorageService implements StorageService {
  private readonly rootDir: string;

  constructor(config: ConfigService<EnvConfig, true>) {
    this.rootDir = path.resolve(
      config.get('STORAGE_LOCAL_DIR', { infer: true }),
    );
  }

  getAbsolutePath(key: string): string {
    const normalizedKey = key.replace(/^[/\\]+/, '');
    const resolved = path.resolve(this.rootDir, normalizedKey);
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : `${this.rootDir}${path.sep}`;

    if (resolved !== this.rootDir && !resolved.startsWith(rootWithSep)) {
      throw new Error(`Invalid storage key outside root directory: ${key}`);
    }
    return resolved;
  }

  async save(key: string, data: Buffer): Promise<string> {
    const absPath = this.getAbsolutePath(key);
    await fs.mkdir(path.dirname(absPath), { recursive: true });
    await fs.writeFile(absPath, data);
    return key.replace(/\\/g, '/');
  }

  async read(key: string): Promise<Buffer> {
    const absPath = this.getAbsolutePath(key);
    return fs.readFile(absPath);
  }

  async exists(key: string): Promise<boolean> {
    const absPath = this.getAbsolutePath(key);
    try {
      await fs.access(absPath);
      return true;
    } catch {
      return false;
    }
  }

  async delete(key: string): Promise<void> {
    const absPath = this.getAbsolutePath(key);
    await fs.rm(absPath, { force: true });
  }
}
