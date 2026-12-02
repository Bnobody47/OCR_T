import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { PdfService } from '../ingestion/pdf.service.js';
import { MasterService } from '../master/master.service.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import type { StorageService } from '../storage/storage.interface.js';
import { VerificationService } from './verification.service.js';

function createMemoryStorage(): {
  storage: StorageService;
  store: Map<string, Buffer>;
} {
  const store = new Map<string, Buffer>();
  return {
    store,
    storage: {
      save: vi.fn(async (key: string, data: Buffer) => {
        store.set(key, Buffer.from(data));
        return key;
      }),
      read: vi.fn(async (key: string) => {
        const buf = store.get(key);
        if (!buf) throw new Error(`Missing key: ${key}`);
        return buf;
      }),
      exists: vi.fn(async (key: string) => store.has(key)),
      delete: vi.fn(async (key: string) => {
        store.delete(key);
      }),
      getAbsolutePath: vi.fn((key: string) => key),
    },
  };
}

describe('VerificationService (M2 Corrections, JSONL Export & Promote to Master)', () => {
  it('saves verified correction to storage/verified/, exports JSONL, and preserves raw OCR', async () => {
    const { storage, store } = createMemoryStorage();
    const png = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 245, g: 245, b: 245 },
      },
    })
      .png()
      .toBuffer();

    await storage.save('pages/doc-1/page-1.png', png);

    const prisma = {
      document: {
        findUnique: vi.fn(async () => ({
          id: 'doc-1',
          extractions: [
            {
              version: 1,
              json: {
                pages: [{ pageNumber: 1, text: 'raw noisy ocr text' }],
              },
            },
          ],
        })),
      },
      page: {
        findUnique: vi.fn(async () => ({
          documentId: 'doc-1',
          number: 1,
          imagePath: 'pages/doc-1/page-1.png',
          originalPath: 'originals/doc-1/1.png',
          kind: 'HANDWRITTEN',
          languages: ['am', 'en'],
          provider: 'tesseract',
        })),
      },
    } as unknown as PrismaService;

    const masterService = new MasterService(
      storage,
      {} as unknown as PdfService,
    );
    const service = new VerificationService(prisma, storage, masterService);

    const saved = await service.savePageCorrection('doc-1', 1, {
      verifiedText: 'የሲሚንቶ 50 ጆንያ',
      fields: { refNo: 'INV-55' },
    });

    expect(saved.totalSamples).toBe(1);
    expect(saved.sample.ocrText).toBe('raw noisy ocr text');
    expect(saved.sample.verifiedText).toBe('የሲሚንቶ 50 ጆንያ');
    expect(store.has(saved.sample.imagePath)).toBe(true);

    const exported = await service.exportTrainingData('jsonl');
    expect(exported.totalSamples).toBe(1);
    const line = JSON.parse(exported.body.trim()) as {
      verifiedText: string;
      ocrText: string;
    };
    expect(line.verifiedText).toBe('የሲሚንቶ 50 ጆንያ');
    expect(line.ocrText).toBe('raw noisy ocr text');

    const promoted = await service.promotePageToMaster('doc-1', 1, {
      code: 'LTR-VER-1',
      type: 'letter',
      language: 'am',
      verifiedText: 'የሲሚንቶ 50 ጆንያ',
      fields: { refNo: 'INV-55' },
      aliases: [],
      tags: ['corrected'],
    });
    expect(promoted.record.source).toBe('from_correction');
    expect(promoted.record.sourceImages).toHaveLength(1);
    expect(promoted.rawOcrPreserved).toBe('raw noisy ocr text');
  });
});
