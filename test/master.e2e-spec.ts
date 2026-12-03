import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureApp } from '../src/app.setup.js';
import { ApiKeyGuard } from '../src/common/guards/api-key.guard.js';
import { envSchema } from '../src/config/env.schema.js';
import { MasterModule } from '../src/master/master.module.js';

const API_KEY = 'e2e-master-secret-key';

describe('M1 Master Library CRUD, Attachments & No-OCR Import (e2e)', () => {
  let app: INestApplication<App>;
  let tmpStorageDir: string;

  beforeAll(async () => {
    tmpStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-master-e2e-'));

    const moduleRef: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validate: (cfg) =>
            envSchema.parse({
              ...cfg,
              NODE_ENV: 'test',
              API_KEY,
              DATABASE_URL:
                'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db',
              STORAGE_LOCAL_DIR: tmpStorageDir,
            }),
        }),
        MasterModule,
      ],
      providers: [
        ApiKeyGuard,
        { provide: APP_GUARD, useExisting: ApiKeyGuard },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    await fs.rm(tmpStorageDir, { recursive: true, force: true });
  });

  it('seeds generic starter vocabulary with zero HW-LTR test leakage and enforces x-api-key', async () => {
    await request(app.getHttpServer()).get('/master/records').expect(401);

    const seedRes = await request(app.getHttpServer())
      .post('/master/seed')
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(seedRes.body.seeded).toBe(true);
    expect(seedRes.body.importedCount).toBeGreaterThan(10);

    const listRes = await request(app.getHttpServer())
      .get('/master/records?type=item')
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(listRes.body.items.length).toBeGreaterThan(0);
    const allRes = await request(app.getHttpServer())
      .get('/master/records?limit=100')
      .set('x-api-key', API_KEY)
      .expect(200);
    const leaked = (allRes.body.items as Array<{ code: string }>).filter((r) =>
      r.code.startsWith('HW-LTR-'),
    );
    expect(leaked).toHaveLength(0);
  });

  it('creates, updates, attaches images to, serves images from, and deletes a Master record', async () => {
    const imgBuf = await sharp({
      create: {
        width: 50,
        height: 40,
        channels: 3,
        background: { r: 230, g: 230, b: 230 },
      },
    })
      .png()
      .toBuffer();

    const createRes = await request(app.getHttpServer())
      .post('/master/records')
      .set('x-api-key', API_KEY)
      .field('type', 'letter')
      .field('language', 'am')
      .field('verifiedText', 'ለአቶ ሀይሌ ሲሚንቶ 25 ጆንያ')
      .field('fields', JSON.stringify({ sender: 'Bole Store', refNo: 'L-202' }))
      .attach('images', imgBuf, {
        filename: 'letter-scan.png',
        contentType: 'image/png',
      })
      .expect(201);

    const record = createRes.body as {
      id: string;
      code: string;
      sourceImages: Array<{ id: string }>;
    };
    expect(record.code).toMatch(/^REC-\d{4}$/);
    expect(record.sourceImages).toHaveLength(1);

    await request(app.getHttpServer())
      .get(`/master/records/${record.id}/images/${record.sourceImages[0]!.id}`)
      .set('x-api-key', API_KEY)
      .expect(200)
      .expect('Content-Type', /image\/png/);

    const patchRes = await request(app.getHttpServer())
      .patch(`/master/records/${record.id}`)
      .set('x-api-key', API_KEY)
      .send({ language: 'mixed', tags: ['verified'] })
      .expect(200);
    expect(patchRes.body.language).toBe('mixed');
    expect(patchRes.body.tags).toEqual(['verified']);

    await request(app.getHttpServer())
      .delete(`/master/records/${record.id}`)
      .set('x-api-key', API_KEY)
      .expect(200);

    await request(app.getHttpServer())
      .get(`/master/records/${record.id}`)
      .set('x-api-key', API_KEY)
      .expect(404);
  });

  it('rejects images on import preview and supports two-step CSV preview -> commit', async () => {
    const imgBuf = await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    await request(app.getHttpServer())
      .post('/master/import/preview')
      .set('x-api-key', API_KEY)
      .attach('file', imgBuf, {
        filename: 'photo.png',
        contentType: 'image/png',
      })
      .expect(400);

    const csvBuf = Buffer.from(
      'ref,am_text,en_text,site\nINV-900,ብረት 12 ሚሜ,Rebar 12mm,Bole Site\n',
      'utf8',
    );
    const previewRes = await request(app.getHttpServer())
      .post('/master/import/preview')
      .set('x-api-key', API_KEY)
      .attach('file', csvBuf, {
        filename: 'dispatch.csv',
        contentType: 'text/csv',
      })
      .expect(200);

    expect(previewRes.body.totalRows).toBe(1);
    expect(previewRes.body.headers).toContain('am_text');

    const commitRes = await request(app.getHttpServer())
      .post('/master/import/commit')
      .set('x-api-key', API_KEY)
      .send({
        importId: previewRes.body.importId,
        defaultType: 'form',
        defaultLanguage: 'mixed',
        mapping: {
          codeColumn: 'ref',
          verifiedTextColumns: ['am_text', 'en_text'],
          fieldsMap: { site: 'site' },
          languageByColumn: { am_text: 'am', en_text: 'en' },
        },
      })
      .expect(201);

    expect(commitRes.body.importedCount).toBe(1);
    expect(commitRes.body.records[0].code).toBe('INV-900');
    expect(commitRes.body.records[0].type).toBe('form');
    expect(commitRes.body.records[0].fields.site).toBe('Bole Site');

    // Offline QR generation + printable A4 form template HTML
    const recordId = commitRes.body.records[0].id as string;
    const qrPngRes = await request(app.getHttpServer())
      .get(`/master/records/${recordId}/qr?format=png`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(qrPngRes.headers['content-type']).toContain('image/png');

    const printableRes = await request(app.getHttpServer())
      .get(`/master/records/${recordId}/printable-form`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(printableRes.headers['content-type']).toContain('text/html');
    expect(printableRes.text).toContain('INV-900');
    expect(printableRes.text).toContain('<svg');
  });
});
