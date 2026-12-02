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
});
