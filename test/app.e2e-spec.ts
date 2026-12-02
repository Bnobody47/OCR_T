import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../src/app.module.js';
import { configureApp } from '../src/app.setup.js';
import { OCR_QUEUE } from '../src/documents/documents.constants.js';
import { HealthService } from '../src/health/health.service.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

describe('M1 App & Health (e2e)', () => {
  let app: INestApplication<App>;
  const healthCheckMock = vi.fn();

  beforeEach(async () => {
    healthCheckMock.mockResolvedValue({
      status: 'ok',
      timestamp: '2026-12-01T00:00:00.000Z',
      checks: {
        database: { status: 'up', latencyMs: 1 },
        redis: { status: 'up', latencyMs: 1 },
        storage: { status: 'up', latencyMs: 1 },
      },
    });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue({
        $queryRaw: vi.fn(),
        $connect: vi.fn(),
        $disconnect: vi.fn(),
      })
      .overrideProvider(HealthService)
      .useValue({ check: healthCheckMock })
      .overrideProvider(getQueueToken(OCR_QUEUE))
      .useValue({ add: vi.fn(), close: vi.fn() })
      .compile();

    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  it('GET /health is public and returns 200 when healthy', async () => {
    const res = await request(app.getHttpServer()).get('/health').expect(200);
    expect(res.body.status).toBe('ok');
  });

  it('GET /health returns 503 when degraded', async () => {
    healthCheckMock.mockResolvedValueOnce({
      status: 'degraded',
      timestamp: '2026-12-01T00:00:00.000Z',
      checks: {
        database: { status: 'down', error: 'unreachable' },
        redis: { status: 'up', latencyMs: 1 },
        storage: { status: 'up', latencyMs: 1 },
      },
    });

    const res = await request(app.getHttpServer()).get('/health').expect(503);
    expect(res.body.status).toBe('degraded');
  });

  it('GET / rejects missing x-api-key and allows valid x-api-key', async () => {
    await request(app.getHttpServer()).get('/').expect(401);
    await request(app.getHttpServer())
      .get('/')
      .set('x-api-key', 'test-api-key')
      .expect(200)
      .expect('Hello World!');
  });

  it('GET /docs-json serves OpenAPI document', async () => {
    const res = await request(app.getHttpServer())
      .get('/docs-json')
      .expect(200);
    expect(res.body.openapi).toBeDefined();
    expect(res.body.paths['/health']).toBeDefined();
  });

  it('GET /ui is public and serves the OCR Workbench HTML', async () => {
    const res = await request(app.getHttpServer()).get('/ui').expect(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('Amharic &amp; English OCR Workbench');
  });
});
