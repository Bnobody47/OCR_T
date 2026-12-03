import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { getQueueToken } from '@nestjs/bullmq';
import type { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import sharp from 'sharp';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  prepareZXingModule as prepareZXingWriter,
  writeBarcode,
} from 'zxing-wasm/writer';
import { configureApp } from '../src/app.setup.js';
import { ApiKeyGuard } from '../src/common/guards/api-key.guard.js';
import { envSchema } from '../src/config/env.schema.js';
import {
  OCR_QUEUE,
  type ProcessDocumentJobData,
} from '../src/documents/documents.constants.js';
import { DocumentsController } from '../src/documents/documents.controller.js';
import { DocumentsProcessor } from '../src/documents/documents.processor.js';
import { DocumentsService } from '../src/documents/documents.service.js';
import { PdfService } from '../src/ingestion/pdf.service.js';
import { MasterModule } from '../src/master/master.module.js';
import { OcrModule } from '../src/ocr/ocr.module.js';
import { PreprocessingModule } from '../src/preprocessing/preprocessing.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { StorageModule } from '../src/storage/storage.module.js';
import { VerificationController } from '../src/verification/verification.controller.js';
import { VerificationService } from '../src/verification/verification.service.js';

const API_KEY = 'e2e-verification-secret-key';

function createMemoryPrisma() {
  const docs = new Map<string, Record<string, unknown>>();
  const pages: Array<Record<string, unknown>> = [];
  const extractions: Array<Record<string, unknown>> = [];

  const prisma = {
    document: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const doc = {
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        };
        docs.set(String(data.id), doc);
        return doc;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const doc = docs.get(where.id)!;
        Object.assign(doc, data);
        return doc;
      },
      findUnique: async ({
        where,
        include,
      }: {
        where: { id: string };
        include?: Record<string, unknown>;
      }) => {
        const doc = docs.get(where.id);
        if (!doc) return null;
        const out = { ...doc };
        if (include?.pages) {
          out.pages = pages.filter((p) => p.documentId === where.id);
        }
        if (include?.extractions) {
          out.extractions = extractions
            .filter((e) => e.documentId === where.id)
            .sort((a, b) => Number(b.version) - Number(a.version));
        }
        return out;
      },
      findMany: async () => [...docs.values()],
      count: async () => docs.size,
    },
    page: {
      deleteMany: async ({ where }: { where: { documentId: string } }) => {
        for (let i = pages.length - 1; i >= 0; i--) {
          if (pages[i].documentId === where.documentId) pages.splice(i, 1);
        }
      },
      createMany: async ({
        data,
      }: {
        data: Array<Record<string, unknown>>;
      }) => {
        pages.push(...data);
      },
      findUnique: async ({
        where,
      }: {
        where: { documentId_number: { documentId: string; number: number } };
      }) =>
        pages.find(
          (p) =>
            p.documentId === where.documentId_number.documentId &&
            p.number === where.documentId_number.number,
        ) ?? null,
    },
    extraction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        extractions.push(data);
        return data;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(prisma),
  };

  return prisma;
}

describe('M2 Verification Corrections, Promote to Master & Training Export (e2e)', () => {
  let app: INestApplication<App>;
  let tmpStorageDir: string;
  let processor: DocumentsProcessor;

  beforeAll(async () => {
    tmpStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-verify-e2e-'));

    const prismaMock = createMemoryPrisma();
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
              OCR_PROVIDER: 'fake',
              OCR_ROUTING: 'vlm_only',
            }),
        }),
        StorageModule,
        PreprocessingModule,
        OcrModule,
        MasterModule,
      ],
      controllers: [DocumentsController, VerificationController],
      providers: [
        DocumentsService,
        DocumentsProcessor,
        PdfService,
        VerificationService,
        ApiKeyGuard,
        { provide: APP_GUARD, useExisting: ApiKeyGuard },
        { provide: PrismaService, useValue: prismaMock },
        {
          provide: getQueueToken(OCR_QUEUE),
          useValue: {
            add: async (_name: string, data: ProcessDocumentJobData) => {
              await processor.process({
                data,
                attemptsMade: 0,
                opts: { attempts: 1 },
              } as never);
              return { id: 'e2e-job' };
            },
          },
        },
      ],
    }).compile();

    processor = moduleRef.get(DocumentsProcessor);
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
    await fs.rm(tmpStorageDir, { recursive: true, force: true });
  });

  it('saves correction without mutating raw OCR, exports JSONL, and promotes page to Master Library', async () => {
    const pngBuf = await sharp({
      create: {
        width: 80,
        height: 60,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();

    const uploadRes = await request(app.getHttpServer())
      .post('/documents?wait=true')
      .set('x-api-key', API_KEY)
      .field('provider', 'fake')
      .attach('file', pngBuf, {
        filename: 'letter.png',
        contentType: 'image/png',
      })
      .expect(202);

    const docId = uploadRes.body.id as string;
    const rawOcrRes = await request(app.getHttpServer())
      .get(`/documents/${docId}/text`)
      .set('x-api-key', API_KEY)
      .expect(200);
    const originalRawOcr = rawOcrRes.text;

    const corrRes = await request(app.getHttpServer())
      .post(`/documents/${docId}/pages/1/correction`)
      .set('x-api-key', API_KEY)
      .send({
        verifiedText: 'ለአቶ አበበ ሲሚንቶ 30 ጆንያ',
        fields: { refNo: 'INV-303' },
      })
      .expect(201);
    expect(corrRes.body.totalSamples).toBe(1);

    // Raw OCR text remains completely unchanged
    const rawOcrAfter = await request(app.getHttpServer())
      .get(`/documents/${docId}/text`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(rawOcrAfter.text).toBe(originalRawOcr);

    const exportRes = await request(app.getHttpServer())
      .get('/export/training-data?format=jsonl')
      .set('x-api-key', API_KEY)
      .expect(200);
    const parsedLine = JSON.parse(exportRes.text.trim()) as {
      verifiedText: string;
      ocrText: string;
    };
    expect(parsedLine.verifiedText).toBe('ለአቶ አበበ ሲሚንቶ 30 ጆንያ');
    expect(parsedLine.ocrText).toBe(originalRawOcr);

    const promoteRes = await request(app.getHttpServer())
      .post(`/documents/${docId}/pages/1/add-to-master`)
      .set('x-api-key', API_KEY)
      .send({
        code: 'LTR-303',
        type: 'letter',
        language: 'am',
        verifiedText: 'ለአቶ አበበ ሲሚንቶ 30 ጆንያ',
        fields: { refNo: 'INV-303' },
      })
      .expect(201);

    expect(promoteRes.body.record.code).toBe('LTR-303');
    expect(promoteRes.body.record.source).toBe('from_correction');
    expect(promoteRes.body.record.sourceImages).toHaveLength(1);

    // M3 safe matching & confirmation flow
    const matchBefore = await request(app.getHttpServer())
      .post(`/documents/${docId}/match`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(matchBefore.body.documentId).toBe(docId);
    expect(matchBefore.body.pages).toHaveLength(1);
    expect(matchBefore.body.pages[0].ocrText).toBe(originalRawOcr);

    await request(app.getHttpServer())
      .post(`/documents/${docId}/pages/1/confirm-match`)
      .set('x-api-key', API_KEY)
      .send({
        masterRecordId: promoteRes.body.record.id,
        decision: 'CONFIRMED',
        reviewerName: 'E2E Reviewer',
      })
      .expect(201);

    const matchAfter = await request(app.getHttpServer())
      .post(`/documents/${docId}/match`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(matchAfter.body.pages[0].status).toBe('MATCHED');
    expect(matchAfter.body.pages[0].confirmedByUser).toBe(true);
    expect(matchAfter.body.pages[0].flags).toContain('MANUALLY_CONFIRMED');
    expect(matchAfter.body.pages[0].match.record.code).toBe('LTR-303');

    // Barcode anchor matching offline e2e test
    const req = createRequire(import.meta.url);
    const writerWasmPath = req.resolve('zxing-wasm/writer/zxing_writer.wasm');
    const wasmBuf = await fs.readFile(writerWasmPath);
    await prepareZXingWriter({
      overrides: {
        wasmBinary: wasmBuf.buffer.slice(
          wasmBuf.byteOffset,
          wasmBuf.byteOffset + wasmBuf.byteLength,
        ),
        locateFile: (file: string) =>
          file.endsWith('.wasm') ? writerWasmPath : file,
      },
      fireImmediately: true,
    });
    const qr = await writeBarcode('LTR-303', {
      format: 'QRCode',
      scale: 4,
      withQuietZones: true,
    });
    const qrRaw = Buffer.from(await qr.image!.arrayBuffer());
    const qrPng = await sharp(qrRaw)
      .flatten({ background: '#ffffff' })
      .extend({
        top: 24,
        bottom: 24,
        left: 24,
        right: 24,
        background: '#ffffff',
      })
      .png()
      .toBuffer();

    const qrUpload = await request(app.getHttpServer())
      .post('/documents?wait=true')
      .set('x-api-key', API_KEY)
      .field('provider', 'fake')
      .attach('file', qrPng, {
        filename: 'qr-letter.png',
        contentType: 'image/png',
      })
      .expect(202);

    // Background Master matching runs automatically inside DocumentsProcessor
    const autoDetail = await request(app.getHttpServer())
      .get(`/documents/${qrUpload.body.id}`)
      .set('x-api-key', API_KEY)
      .expect(200);
    const autoMatch =
      autoDetail.body.extractions[0]?.json?.pages?.[0]?.masterMatch;
    expect(autoMatch?.status).toBe('MATCHED');
    expect(autoMatch?.flags).toContain('BARCODE_ANCHOR_MATCH');
    expect(autoMatch?.match?.record?.code).toBe('LTR-303');

    const qrMatch = await request(app.getHttpServer())
      .post(`/documents/${qrUpload.body.id}/match`)
      .set('x-api-key', API_KEY)
      .expect(200);
    expect(qrMatch.body.pages[0].status).toBe('MATCHED');
    expect(qrMatch.body.pages[0].flags).toContain('BARCODE_ANCHOR_MATCH');
    expect(qrMatch.body.pages[0].match.record.code).toBe('LTR-303');
  });
});
