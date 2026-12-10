import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createPersistentUiPrisma } from './ui-store.js';

describe('Persistent UI Store', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('persists documents, pages, extractions, and review updates across store reloads', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-ui-store-'));
    tempDirs.push(tmpDir);
    const dbPath = path.join(tmpDir, 'ui-workbench-db.json');

    const storeA = createPersistentUiPrisma(dbPath);
    await storeA.document.create({
      data: {
        id: 'doc-101',
        profile: 'inventory_letter',
        status: 'UPLOADED',
        review: 'REQUIRED',
        originalPaths: ['originals/doc-101/1.png'],
        mimeTypes: ['image/png'],
        languageHints: ['am', 'en'],
      },
    });
    await storeA.$transaction(async (tx) => {
      const t = tx as typeof storeA;
      await t.page.createMany({
        data: [
          {
            documentId: 'doc-101',
            number: 1,
            imagePath: 'pages/doc-101/page-1.png',
            originalPath: 'originals/doc-101/1.png',
            kind: 'PRINTED',
            languages: ['am', 'en'],
            legibility: 'clear',
            source: 'OCR',
            flags: [],
            provider: 'tesseract',
            latencyMs: 120,
          },
        ],
      });
      await t.extraction.create({
        data: {
          documentId: 'doc-101',
          version: 1,
          source: 'MODEL',
          json: { fullText: 'Stock Out', pages: [], fields: { items: [] } },
          flags: [],
        },
      });
      await t.document.update({
        where: { id: 'doc-101' },
        data: { status: 'DONE', review: 'APPROVED' },
      });
    });

    const storeB = createPersistentUiPrisma(dbPath);
    const total = await storeB.document.count({ where: { status: 'DONE' } });
    expect(total).toBe(1);

    const fetched = (await storeB.document.findUnique({
      where: { id: 'doc-101' },
      include: { pages: true, extractions: true },
    })) as {
      id: string;
      profile: string;
      status: string;
      review: string;
      createdAt: Date;
      pages: Array<{ number: number }>;
      extractions: Array<{ version: number }>;
    } | null;

    expect(fetched).not.toBeNull();
    expect(fetched!.profile).toBe('inventory_letter');
    expect(fetched!.status).toBe('DONE');
    expect(fetched!.review).toBe('APPROVED');
    expect(fetched!.createdAt).toBeInstanceOf(Date);
    expect(fetched!.pages).toHaveLength(1);
    expect(fetched!.extractions).toHaveLength(1);
  });
});
