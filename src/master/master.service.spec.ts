import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { PdfService } from '../ingestion/pdf.service.js';
import type { StorageService } from '../storage/storage.interface.js';
import { MasterService } from './master.service.js';

function createMemoryStorage(): {
  storage: StorageService;
  store: Map<string, Buffer>;
} {
  const store = new Map<string, Buffer>();
  const storage: StorageService = {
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
  };
  return { storage, store };
}

describe('MasterService (M1 Library, Migration & Import)', () => {
  function makeService(pdfPages: unknown[] = []) {
    const { storage, store } = createMemoryStorage();
    const pdfService = {
      extractPages: vi.fn(async () => pdfPages),
    } as unknown as PdfService;
    return {
      service: new MasterService(storage, pdfService),
      storage,
      store,
      pdfService,
    };
  }

  it('migrates legacy catalog.json -> library.json and strips HW-LTR test leakage', async () => {
    const { service, store } = makeService();
    const legacyCatalog = {
      documents: [
        {
          id: 'batch-1',
          title: 'Legacy',
          filename: 'legacy.csv',
          format: 'csv',
          entryCount: 2,
          storagePath: '',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      entries: [
        {
          id: 'batch-1:1',
          masterDocId: 'batch-1',
          masterDocTitle: 'Legacy',
          text: 'HW-LTR-002 | leaked sample text',
          fields: {
            code: 'HW-LTR-002',
            category: 'Handwritten Dialogue Letter',
            titleEn: 'Leaked sample',
          },
          aliases: ['leaked'],
        },
        {
          id: 'batch-1:2',
          masterDocId: 'batch-1',
          masterDocTitle: 'Legacy',
          text: 'UNIT-BAG | ጆንያ',
          fields: {
            code: 'UNIT-BAG',
            category: 'unit',
            language: 'mixed',
            verifiedText: 'ጆንያ | bag',
          },
          aliases: ['sack'],
        },
      ],
    };

    store.set(
      'master/catalog.json',
      Buffer.from(JSON.stringify(legacyCatalog), 'utf8'),
    );

    const listed = await service.listRecords();
    expect(listed.total).toBe(1);
    expect(listed.items[0]?.code).toBe('UNIT-BAG');
    expect(store.has('master/library.json')).toBe(true);
    expect(store.has('master/catalog.legacy.json.bak')).toBe(true);
    expect(store.has('master/catalog.json')).toBe(false);
  });

  it('supports Master Library CRUD, auto-generated codes, filtering, and image attachments without OCR', async () => {
    const { service, store } = makeService();
    const png = await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 3,
        background: { r: 240, g: 240, b: 240 },
      },
    })
      .png()
      .toBuffer();

    const created = await service.createRecord(
      {
        type: 'letter',
        language: 'am',
        verifiedText: 'የሲሚንቶ ወጪ ደብዳቤ 50 ጆንያ',
        fields: { refNo: 'INV-101', site: 'Bole' },
        aliases: ['ሲሚንቶ 50'],
        tags: ['approved'],
        source: 'manual',
      },
      [{ buffer: png, originalname: 'page1.png', mimetype: 'image/png' }],
    );

    expect(created.code).toBe('REC-0001');
    expect(created.sourceImages).toHaveLength(1);
    expect(store.has(created.sourceImages[0]!.storagePath)).toBe(true);

    const updated = await service.updateRecord(created.id, {
      language: 'mixed',
      tags: ['approved', 'cement'],
    });
    expect(updated.language).toBe('mixed');
    expect(updated.tags).toEqual(['approved', 'cement']);

    const filtered = await service.listRecords({
      type: 'letter',
      language: 'mixed',
      q: 'INV-101',
    });
    expect(filtered.total).toBe(1);

    await service.attachImages(created.id, [
      { buffer: png, originalname: 'page2.png', mimetype: 'image/png' },
    ]);
    const fetched = await service.getRecord(created.id);
    expect(fetched.sourceImages).toHaveLength(2);

    await service.deleteRecord(created.id);
    const afterDelete = await service.listRecords();
    expect(afterDelete.total).toBe(0);
    expect(store.has(created.sourceImages[0]!.storagePath)).toBe(false);
  });

  it('stages import preview and commits mapped columns without OCR', async () => {
    const { service } = makeService();
    const csv = [
      'item_code,item_type,am_name,en_name,uom',
      'MAT-100,item,ሲሚንቶ ኦፒሲ,OPC Cement,bag',
      'MAT-200,item,የብረት ዘንግ,Rebar 12mm,pcs',
    ].join('\n');

    const preview = await service.previewImport({
      buffer: Buffer.from(csv, 'utf8'),
      originalname: 'items.csv',
      mimetype: 'text/csv',
    });

    expect(preview.format).toBe('csv');
    expect(preview.totalRows).toBe(2);
    expect(preview.previewRows).toHaveLength(2);
    expect(preview.headers).toContain('am_name');

    const committed = await service.commitImport({
      importId: preview.importId,
      defaultType: 'item',
      defaultLanguage: 'mixed',
      tags: ['inventory'],
      mapping: {
        codeColumn: 'item_code',
        typeColumn: 'item_type',
        verifiedTextColumns: ['am_name', 'en_name'],
        languageByColumn: { am_name: 'am', en_name: 'en' },
        fieldsMap: { unit: 'uom' },
      },
    });

    expect(committed.importedCount).toBe(2);
    expect(committed.records[0]?.verifiedText).toBe('ሲሚንቶ ኦፒሲ | OPC Cement');
    expect(committed.records[0]?.language).toBe('mixed');
    expect(committed.records[0]?.fields.unit).toBe('bag');
    expect(committed.records[0]?.source).toBe('imported');
  });

  it('rejects image files and scanned PDFs on master import', async () => {
    const { service } = makeService([
      { pageNumber: 1, source: 'raster', textLayer: null, languages: [] },
    ]);
    const png = await sharp({
      create: {
        width: 20,
        height: 20,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    await expect(
      service.previewImport({
        buffer: png,
        originalname: 'handwriting.png',
        mimetype: 'image/png',
      }),
    ).rejects.toThrow('Image files cannot be OCR-imported');

    await expect(
      service.previewImport({
        buffer: Buffer.from('%PDF-1.4\n'),
        originalname: 'scanned.pdf',
        mimetype: 'application/pdf',
      }),
    ).rejects.toThrow('Scanned or image-only PDFs cannot be OCR-imported');
  });

  it('keeps legacy upload, search, addEntryToMaster, and verifyText working cleanly', async () => {
    const { service } = makeService();
    const csv = [
      'code,type,am_name,en_name,unit,aliases',
      'CEM-01,item,ሲሚንቶ,Portland Cement,bag,cement;ሲምንቶ',
    ].join('\n');

    const uploaded = await service.uploadMasterDocument(
      {
        buffer: Buffer.from(csv, 'utf8'),
        originalname: 'master-items.csv',
        mimetype: 'text/csv',
      },
      'Master Inventory',
    );

    expect(uploaded.document.entryCount).toBe(1);

    const added = await service.addEntryToMaster(uploaded.document.id, {
      code: 'SYN-LTR-01',
      type: 'letter',
      titleEn: 'Synthetic Dispatch Notice',
      titleAm: 'የዕቃ መላኪያ ደብዳቤ',
      aliases: 'Dispatch Notice;የዕቃ መላኪያ',
    });
    expect(added.document.entryCount).toBe(2);

    const searchHits = await service.searchMaster('Portland Cement', 3);
    expect(searchHits.length).toBeGreaterThan(0);

    const report = await service.verifyText('CEM-01 Portland Cement 40 bag');
    expect(report.results[0]?.numberMismatch).toBe(true);
  });
});
