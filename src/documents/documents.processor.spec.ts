import type { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../config/env.schema.js';
import { DocumentStatus } from '../generated/prisma/client.js';
import type { PdfService } from '../ingestion/pdf.service.js';
import type { OcrRouterService } from '../ocr/ocr-router.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StorageService } from '../storage/storage.interface.js';
import type { ProcessDocumentJobData } from './documents.constants.js';
import { DocumentsProcessor } from './documents.processor.js';

describe('DocumentsProcessor', () => {
  const makeConfig = () =>
    ({
      get: vi.fn((key: keyof EnvConfig) => {
        const map: Record<string, unknown> = {
          WORKER_CONCURRENCY: 2,
          JOB_TIMEOUT_MS: 30000,
          MAX_PAGES: 20,
          OCR_PROVIDER: 'fake',
          OCR_ROUTING: 'vlm_only',
          REVIEW_POLICY: 'strict',
        };
        return map[key];
      }),
    }) as unknown as ConfigService<EnvConfig, true>;

  it('skips already DONE documents unless force=true (idempotent)', async () => {
    const updateMock = vi.fn();
    const prisma = {
      document: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'doc-1',
          status: DocumentStatus.DONE,
          extractions: [{ version: 1 }],
        }),
        update: updateMock,
      },
    } as unknown as PrismaService;

    const processor = new DocumentsProcessor(
      prisma,
      {} as StorageService,
      {} as PdfService,
      {} as OcrRouterService,
      makeConfig(),
    );

    await processor.process({
      data: { documentId: 'doc-1' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as Job<ProcessDocumentJobData>);

    expect(updateMock).not.toHaveBeenCalled();
  });

  it('marks document FAILED on final attempt error', async () => {
    const updateMock = vi.fn().mockResolvedValue({});
    const prisma = {
      document: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'doc-2',
          status: DocumentStatus.UPLOADED,
          profile: 'generic',
          originalPaths: ['originals/doc-2/1.png'],
          mimeTypes: ['image/png'],
          languageHints: ['am', 'en'],
          requestedProvider: null,
          extractions: [],
        }),
        update: updateMock,
      },
    } as unknown as PrismaService;

    const storage = {
      read: vi.fn().mockRejectedValue(new Error('Disk read failed')),
    } as unknown as StorageService;

    const processor = new DocumentsProcessor(
      prisma,
      storage,
      {} as PdfService,
      {} as OcrRouterService,
      makeConfig(),
    );

    await expect(
      processor.process({
        data: { documentId: 'doc-2' },
        attemptsMade: 2,
        opts: { attempts: 3 },
      } as Job<ProcessDocumentJobData>),
    ).rejects.toThrow('Disk read failed');

    expect(updateMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'doc-2' },
        data: expect.objectContaining({
          status: DocumentStatus.FAILED,
          error: 'Disk read failed',
        }),
      }),
    );
  });

  it('populates structured fields and validation flags when profile=inventory_letter', async () => {
    const extractionCreateMock = vi.fn().mockResolvedValue({});
    const docUpdateMock = vi.fn().mockResolvedValue({});
    const txMock = {
      page: {
        deleteMany: vi.fn().mockResolvedValue({}),
        createMany: vi.fn().mockResolvedValue({}),
      },
      extraction: { create: extractionCreateMock },
      document: { update: docUpdateMock },
    };

    const prisma = {
      document: {
        findUnique: vi.fn().mockResolvedValue({
          id: 'doc-inv-1',
          status: DocumentStatus.UPLOADED,
          profile: 'inventory_letter',
          originalPaths: ['originals/doc-inv-1/1.pdf'],
          mimeTypes: ['application/pdf'],
          languageHints: ['am', 'en'],
          requestedProvider: null,
          extractions: [],
        }),
        update: docUpdateMock,
      },
      $transaction: vi.fn((fn: (tx: typeof txMock) => Promise<unknown>) =>
        fn(txMock),
      ),
    } as unknown as PrismaService;

    const storage = {
      read: vi.fn().mockResolvedValue(Buffer.from('%PDF-1.4 fake')),
      save: vi.fn().mockResolvedValue(undefined),
    } as unknown as StorageService;

    const pdfService = {
      extractPages: vi.fn().mockResolvedValue([
        {
          pageNumber: 1,
          source: 'pdf_text_layer',
          languages: ['en'],
          textLayer: [
            'Stock Issue Voucher (FRM-INV-OUT)',
            'Ref No: ISS-01',
            'Date: 2026-12-04',
            '120 bags Portland Cement',
          ].join('\n'),
          pngBuffer: Buffer.from('png'),
        },
      ]),
    } as unknown as PdfService;

    const masterService = {
      getAllRecords: vi.fn().mockResolvedValue([
        {
          id: 'cmt-1',
          code: 'MAT-CMT-OPC',
          type: 'item',
          language: 'mixed',
          verifiedText: 'ሲሚንቶ ኦፒሲ | OPC Cement',
          fields: { unit: 'bag' },
          sourceImages: [],
          aliases: ['Portland Cement'],
          tags: [],
          source: 'manual',
          createdAt: '2026-12-01T00:00:00.000Z',
          updatedAt: '2026-12-01T00:00:00.000Z',
        },
      ]),
    };

    const processor = new DocumentsProcessor(
      prisma,
      storage,
      pdfService,
      {} as OcrRouterService,
      {
        get: vi.fn((key: keyof EnvConfig) => {
          const map: Record<string, unknown> = {
            WORKER_CONCURRENCY: 2,
            JOB_TIMEOUT_MS: 30000,
            MAX_PAGES: 20,
            OCR_PROVIDER: 'tesseract',
            OCR_ROUTING: 'vlm_only',
            REVIEW_POLICY: 'strict',
            MAX_ITEM_QUANTITY: 1000000,
          };
          return map[key];
        }),
      } as unknown as ConfigService<EnvConfig, true>,
      undefined,
      masterService as never,
    );

    await processor.process({
      data: { documentId: 'doc-inv-1' },
      attemptsMade: 0,
      opts: { attempts: 3 },
    } as Job<ProcessDocumentJobData>);

    expect(extractionCreateMock).toHaveBeenCalledTimes(1);
    const savedCall = extractionCreateMock.mock.calls[0][0] as {
      data: {
        json: {
          fields: {
            referenceNo: string;
            letterDateIso: string;
            movement: string;
            items: Array<{
              quantity: number;
              unit: string;
              matchedItem: { code: string };
            }>;
          };
        };
      };
    };
    const fields = savedCall.data.json.fields;
    expect(fields.referenceNo).toBe('ISS-01');
    expect(fields.letterDateIso).toBe('2026-12-04');
    expect(fields.movement).toBe('OUT');
    expect(fields.items[0].quantity).toBe(120);
    expect(fields.items[0].unit).toBe('bag');
    expect(fields.items[0].matchedItem.code).toBe('MAT-CMT-OPC');
  });
});
