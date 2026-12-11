import * as fs from 'node:fs/promises';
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
import { OcrModule } from '../src/ocr/ocr.module.js';
import * as mupdf from 'mupdf';
import { PreprocessingModule } from '../src/preprocessing/preprocessing.module.js';
import { PrismaService } from '../src/prisma/prisma.service.js';
import { StorageModule } from '../src/storage/storage.module.js';

interface StoredDoc {
  id: string;
  profile: string;
  status: string;
  review: string;
  originalPaths: string[];
  mimeTypes: string[];
  languageHints: string[];
  requestedProvider: string | null;
  routingInfo: unknown;
  error: string | null;
  processingStartedAt: Date | null;
  processingFinishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface StoredPage {
  id: string;
  documentId: string;
  number: number;
  imagePath: string;
  originalPath: string | null;
  kind: string;
  languages: string[];
  legibility: string | null;
  source: string;
  flags: string[];
  provider: string | null;
  latencyMs: number | null;
  usage: unknown;
  createdAt: Date;
}

interface StoredExtraction {
  id: string;
  documentId: string;
  version: number;
  source: string;
  reviewerName: string | null;
  json: unknown;
  flags: string[];
  createdAt: Date;
}

function asStr(val: unknown, fallback = ''): string {
  return typeof val === 'string' ? val : fallback;
}

function createInMemoryPrisma() {
  const docs = new Map<string, StoredDoc>();
  const pages: StoredPage[] = [];
  const extractions: StoredExtraction[] = [];

  const prisma = {
    document: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const doc: StoredDoc = {
          id: asStr(data.id),
          profile: asStr(data.profile, 'generic'),
          status: asStr(data.status, 'UPLOADED'),
          review: asStr(data.review, 'REQUIRED'),
          originalPaths: (data.originalPaths as string[]) ?? [],
          mimeTypes: (data.mimeTypes as string[]) ?? [],
          languageHints: (data.languageHints as string[]) ?? ['am', 'en'],
          requestedProvider: (data.requestedProvider as string | null) ?? null,
          routingInfo: null,
          error: null,
          processingStartedAt: null,
          processingFinishedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        docs.set(doc.id, doc);
        return doc;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const doc = docs.get(where.id);
        if (!doc) throw new Error('Doc not found');
        Object.assign(doc, data, { updatedAt: new Date() });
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
        const result: Record<string, unknown> = { ...doc };
        if (include?.pages) {
          result.pages = pages
            .filter((p) => p.documentId === doc.id)
            .sort((a, b) => a.number - b.number);
        }
        if (include?.extractions) {
          result.extractions = extractions
            .filter((e) => e.documentId === doc.id)
            .sort((a, b) => b.version - a.version);
        }
        return result;
      },
      findMany: async () => {
        return [...docs.values()].map((d) => ({
          ...d,
          _count: {
            pages: pages.filter((p) => p.documentId === d.id).length,
            extractions: extractions.filter((e) => e.documentId === d.id)
              .length,
          },
        }));
      },
      count: async () => docs.size,
    },
    page: {
      deleteMany: async ({ where }: { where: { documentId: string } }) => {
        for (let i = pages.length - 1; i >= 0; i--) {
          if (pages[i].documentId === where.documentId) {
            pages.splice(i, 1);
          }
        }
      },
      createMany: async ({
        data,
      }: {
        data: Array<Record<string, unknown>>;
      }) => {
        for (const item of data) {
          pages.push({
            id: crypto.randomUUID(),
            documentId: String(item.documentId),
            number: Number(item.number),
            imagePath: String(item.imagePath),
            originalPath: (item.originalPath as string | null) ?? null,
            kind: String(item.kind),
            languages: (item.languages as string[]) ?? [],
            legibility: (item.legibility as string | null) ?? null,
            source: String(item.source),
            flags: (item.flags as string[]) ?? [],
            provider: (item.provider as string | null) ?? null,
            latencyMs: (item.latencyMs as number | null) ?? null,
            usage: item.usage,
            createdAt: new Date(),
          });
        }
      },
      findUnique: async ({
        where,
      }: {
        where: { documentId_number: { documentId: string; number: number } };
      }) => {
        return (
          pages.find(
            (p) =>
              p.documentId === where.documentId_number.documentId &&
              p.number === where.documentId_number.number,
          ) ?? null
        );
      },
    },
    extraction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const ext: StoredExtraction = {
          id: crypto.randomUUID(),
          documentId: String(data.documentId),
          version: Number(data.version),
          source: String(data.source),
          reviewerName: (data.reviewerName as string | null) ?? null,
          json: data.json,
          flags: (data.flags as string[]) ?? [],
          createdAt: new Date(),
        };
        extractions.push(ext);
        return ext;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      return fn(prisma);
    },
  };

  return prisma;
}

describe('M2 Documents Upload -> Worker -> Retrieval (e2e)', () => {
  let app: INestApplication<App>;
  let tempStorageDir: string;
  let processorRef: DocumentsProcessor;

  beforeAll(async () => {
    tempStorageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-t-m2-'));
    process.env.STORAGE_LOCAL_DIR = tempStorageDir;

    const inMemoryPrisma = createInMemoryPrisma();
    const inMemoryQueue = {
      add: async (_name: string, data: ProcessDocumentJobData) => {
        await processorRef.process({
          data,
          attemptsMade: 0,
          opts: { attempts: 3 },
        } as never);
        return { id: `job-${data.documentId}` };
      },
    };

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          validationSchema: envSchema,
        }),
        StorageModule,
        PreprocessingModule,
        OcrModule,
      ],
      controllers: [DocumentsController],
      providers: [
        DocumentsService,
        DocumentsProcessor,
        PdfService,
        ApiKeyGuard,
        { provide: APP_GUARD, useExisting: ApiKeyGuard },
        { provide: PrismaService, useValue: inMemoryPrisma },
        { provide: getQueueToken(OCR_QUEUE), useValue: inMemoryQueue },
      ],
    }).compile();

    processorRef = moduleFixture.get(DocumentsProcessor);
    app = moduleFixture.createNestApplication();
    configureApp(app);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(tempStorageDir, { recursive: true, force: true });
  });

  it('uploads multiple images, processes via FakeOcrProvider, preserves originals, and serves text & page images', async () => {
    const img1 = await sharp({
      create: {
        width: 100,
        height: 80,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();

    const img2 = await sharp({
      create: {
        width: 120,
        height: 90,
        channels: 3,
        background: { r: 230, g: 230, b: 230 },
      },
    })
      .jpeg()
      .toBuffer();

    const uploadRes = await request(app.getHttpServer())
      .post('/documents?wait=true')
      .set('x-api-key', 'test-api-key')
      .field('profile', 'generic')
      .field('languageHints', 'am,en')
      .attach('files', img1, 'page1.png')
      .attach('files', img2, 'page2.jpg')
      .expect(202);

    const docId = uploadRes.body.id as string;
    expect(uploadRes.body.status).toBe('DONE');
    expect(uploadRes.body.review).toBe('REQUIRED');

    const detailRes = await request(app.getHttpServer())
      .get(`/documents/${docId}`)
      .set('x-api-key', 'test-api-key')
      .expect(200);

    expect(detailRes.body.pages).toHaveLength(2);
    expect(detailRes.body.extractions).toHaveLength(1);
    expect(detailRes.body.extractions[0].source).toBe('MODEL');

    const textRes = await request(app.getHttpServer())
      .get(`/documents/${docId}/text`)
      .set('x-api-key', 'test-api-key')
      .expect(200);

    expect(textRes.text).toContain('ገጽ 1');
    expect(textRes.text).toContain('Page 2');

    const pageImageRes = await request(app.getHttpServer())
      .get(`/documents/${docId}/pages/2/image`)
      .set('x-api-key', 'test-api-key')
      .expect(200);

    expect(pageImageRes.headers['content-type']).toContain('image/png');
    expect(Buffer.from(pageImageRes.body).subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );

    const storedOriginal1 = await fs.readFile(
      path.join(tempStorageDir, 'originals', docId, '1.png'),
    );
    const storedOriginal2 = await fs.readFile(
      path.join(tempStorageDir, 'originals', docId, '2.jpg'),
    );
    expect(storedOriginal1.equals(img1)).toBe(true);
    expect(storedOriginal2.equals(img2)).toBe(true);
  });

  it('rejects invalid file signature with 400', async () => {
    await request(app.getHttpServer())
      .post('/documents')
      .set('x-api-key', 'test-api-key')
      .attach('file', Buffer.from('not-an-image'), 'fake.png')
      .expect(400);
  });

  it('processes hybrid PDF (text-layer page + scanned OCR page) and renders previews', async () => {
    const pdf = new mupdf.PDFDocument();
    const font = pdf.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
    const resources = pdf.newDictionary();
    const fonts = pdf.newDictionary();
    fonts.put('F1', font);
    resources.put('Font', fonts);

    const p1 = pdf.addPage(
      [0, 0, 595, 842],
      0,
      pdf.newDictionary(),
      'BT /F1 14 Tf 50 750 Td (Warehouse Inventory Letter Ref 2026-09) Tj ET',
    );
    p1.put('Resources', resources);
    pdf.insertPage(-1, p1);

    const p2 = pdf.addPage([0, 0, 595, 842], 0, pdf.newDictionary(), '');
    pdf.insertPage(-1, p2);

    const pdfBuffer = Buffer.from(pdf.saveToBuffer('').asUint8Array());

    const res = await request(app.getHttpServer())
      .post('/documents?wait=true')
      .set('x-api-key', 'test-api-key')
      .attach('file', pdfBuffer, 'hybrid.pdf')
      .expect(202);

    expect(res.body.status).toBe('DONE');
    const detail = await request(app.getHttpServer())
      .get(`/documents/${res.body.id}`)
      .set('x-api-key', 'test-api-key')
      .expect(200);

    expect(detail.body.pages).toHaveLength(2);
    expect(detail.body.pages[0].source).toBe('PDF_TEXT_LAYER');
    expect(detail.body.pages[1].source).toBe('OCR');

    const textRes = await request(app.getHttpServer())
      .get(`/documents/${res.body.id}/text`)
      .set('x-api-key', 'test-api-key')
      .expect(200);
    expect(textRes.text).toContain('Warehouse Inventory Letter Ref 2026-09');
    expect(textRes.text).toContain('Page 2:');
  });

  it('supports adjustable maxPages up to 200 (accepts >20 files when maxPages=25 and enforces lower maxPages=1)', async () => {
    const tinyPng = await sharp({
      create: {
        width: 80,
        height: 40,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    await request(app.getHttpServer())
      .post('/documents')
      .set('x-api-key', 'test-api-key')
      .field('maxPages', '1')
      .attach('files', tinyPng, 'p1.png')
      .attach('files', tinyPng, 'p2.png')
      .expect(400);

    let req = request(app.getHttpServer())
      .post('/documents?wait=true')
      .set('x-api-key', 'test-api-key')
      .field('maxPages', '25');
    for (let i = 1; i <= 25; i++) {
      req = req.attach('files', tinyPng, `page-${i}.png`);
    }
    const res = await req.expect(202);
    expect(res.body.status).toBe('DONE');

    const detail = await request(app.getHttpServer())
      .get(`/documents/${res.body.id}`)
      .set('x-api-key', 'test-api-key')
      .expect(200);
    expect(detail.body.pages).toHaveLength(25);
  });
});
