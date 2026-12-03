import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  prepareZXingModule as prepareZXingWriter,
  writeBarcode,
} from 'zxing-wasm/writer';
import { LocalStorageService } from '../storage/local-storage.service.js';
import { BarcodeDecoderService } from './barcode-decoder.js';
import type { MasterRecord } from './master-library.types.js';
import { MasterService } from './master.service.js';
import { SafeMatcherService } from './safe-matcher.service.js';

const require = createRequire(import.meta.url);

function makeRecord(overrides: Partial<MasterRecord>): MasterRecord {
  const now = '2026-12-01T10:00:00.000Z';
  return {
    id: overrides.id ?? `rec-${Math.random().toString(36).slice(2, 8)}`,
    code: overrides.code ?? 'REC-0001',
    type: overrides.type ?? 'letter',
    language: overrides.language ?? 'mixed',
    verifiedText: overrides.verifiedText ?? '',
    fields: overrides.fields ?? {},
    sourceImages: [],
    aliases: overrides.aliases ?? [],
    tags: overrides.tags ?? [],
    source: overrides.source ?? 'manual',
    createdAt: now,
    updatedAt: now,
  };
}

const SAMPLE_LIBRARY: MasterRecord[] = [
  makeRecord({
    id: 'ltr-en-1',
    code: 'LTR-2026-01',
    type: 'letter',
    language: 'en',
    verifiedText:
      'Ref No: LTR-2026-01 Date: 2026-11-28 To: Bole Warehouse Please issue 120 bags Portland Cement and 40 pieces Rebar 12mm to Abebe Bikila',
    fields: {
      refNo: 'LTR-2026-01',
      date: '2026-11-28',
      site: 'Bole Warehouse',
      receiver: 'Abebe Bikila',
    },
  }),
  makeRecord({
    id: 'ltr-am-1',
    code: 'LTR-AM-01',
    type: 'letter',
    language: 'am',
    verifiedText:
      'ቀን 12/04/2018 ቁጥር 45/18 ለቦሌ መጋዘን 150 ከረጢት ሲሚንቶ እና 30 ብረት ለአቶ ሀዲስ ይውጣ',
    fields: {
      refNo: '45/18',
      date: '12/04/2018',
      site: 'ቦሌ መጋዘን',
      receiver: 'አቶ ሀዲስ',
    },
  }),
  makeRecord({
    id: 'item-cem',
    code: 'MAT-CEM',
    type: 'item',
    language: 'mixed',
    verifiedText: 'Cement 50kg / ሲሚንቶ',
    aliases: ['cements', 'siminto', 'portland cement'],
    fields: { category: 'material', unit: 'Bag' },
  }),
  makeRecord({
    id: 'unit-bag',
    code: 'UNIT-BAG',
    type: 'unit',
    language: 'mixed',
    verifiedText: 'Bag / ከረጢት',
    aliases: ['bags', 'ከረጢት'],
  }),
  makeRecord({
    id: 'phrase-out',
    code: 'ACT-OUT',
    type: 'phrase',
    language: 'mixed',
    verifiedText: 'Out / Issued / ወጪ',
    aliases: ['issue', 'issued', 'ይውጣ'],
  }),
];

async function generateQrPng(payload: string): Promise<Buffer> {
  const writerWasmPath = require.resolve('zxing-wasm/writer/zxing_writer.wasm');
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
  const written = await writeBarcode(payload, {
    format: 'QRCode',
    scale: 4,
    withQuietZones: true,
  });
  const rawPng = Buffer.from(await written.image!.arrayBuffer());
  return sharp(rawPng)
    .flatten({ background: '#ffffff' })
    .extend({
      top: 20,
      bottom: 20,
      left: 20,
      right: 20,
      background: '#ffffff',
    })
    .png()
    .toBuffer();
}

describe('SafeMatcherService', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  async function createHarness(prismaMock?: Record<string, unknown>) {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-matcher-'));
    tempDirs.push(tmpDir);
    const storage = new LocalStorageService({
      get: () => tmpDir,
    } as never);
    const masterService = new MasterService(storage);
    const barcodeDecoder = new BarcodeDecoderService();
    const matcher = new SafeMatcherService(
      masterService,
      barcodeDecoder,
      storage,
      prismaMock as never,
    );
    return { matcher, masterService, storage };
  }

  it('matches noisy handwritten English letter cleanly above threshold with evidence', async () => {
    const { matcher } = await createHarness();
    const ocr =
      'Ref No: LTR-2026-01 Date: 2026-11-28 To: Bole Warehose Please issue 120 bags Portland Cemeet and 40 pieces Rebar 12mm to Abebe Bikila';

    const res = await matcher.matchPageText({
      ocrText: ocr,
      ocrConfidence: 82,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.status).toBe('MATCHED');
    expect(res.match?.record.code).toBe('LTR-2026-01');
    expect(res.match?.score).toBeGreaterThanOrEqual(85);
    expect(res.match?.evidence.anchorTokens.length).toBeGreaterThanOrEqual(3);
    expect(res.ocrText).toBe(ocr);
    expect(res.suggestedFields.some((f) => f.code === 'UNIT-BAG')).toBe(true);
  });

  it('matches Amharic letter across Ethiopic homophones and minor typo', async () => {
    const { matcher } = await createHarness();
    const ocr =
      'ቀን 12/04/2018 ቁጥር 45/18 ለቦሌ መጋዘን 150 ከረጢት ሲምንቶ እና 30 ብረት ለአቶ ሐዲስ ይውጣ';

    const res = await matcher.matchPageText({
      ocrText: ocr,
      ocrConfidence: 78,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.status).toBe('MATCHED');
    expect(res.match?.record.code).toBe('LTR-AM-01');
    expect(res.match?.score).toBeGreaterThanOrEqual(85);
  });

  it('NEGATIVE CONTROL: returns UNMATCHED on random Ethiopic and random Latin garbage', async () => {
    const { matcher } = await createHarness();

    const ethGarbage = await matcher.matchPageText({
      ocrText: 'ኸቸኘጠጰፀ ዠየገጠ ጰጸፈ ከቸገዘ ጠጨኘ ቀበተቸ ተቸፐኘ',
      ocrConfidence: 85,
      recordsOverride: SAMPLE_LIBRARY,
    });
    expect(ethGarbage.status).toBe('UNMATCHED');
    expect(ethGarbage.match).toBeNull();

    const latinGarbage = await matcher.matchPageText({
      ocrText: 'qxzw vbnm plkj hgfd zxcv mnbv qazx wsxc plok',
      ocrConfidence: 85,
      recordsOverride: SAMPLE_LIBRARY,
    });
    expect(latinGarbage.status).toBe('UNMATCHED');
    expect(latinGarbage.match).toBeNull();
  });

  it('NEGATIVE CONTROL: rejects shuffled OCR tokens of a master entry as UNMATCHED', async () => {
    const { matcher } = await createHarness();
    // Exact words of LTR-2026-01 scrambled out of document order
    const shuffled =
      'Abebe 12mm issue Bikila 2026-11-28 Bole Portland Rebar LTR-2026-01 40 bags To: Date: pieces 120 Cement Please Warehouse';

    const res = await matcher.matchPageText({
      ocrText: shuffled,
      ocrConfidence: 90,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.status).toBe('UNMATCHED');
    expect(res.match).toBeNull();
    expect(res.flags).toContain('ORDER_MISMATCH');
  });

  it('NEGATIVE CONTROL: rejects unrelated document sharing only stopwords/headers', async () => {
    const { matcher } = await createHarness();
    const unrelated =
      'Ref No: HR-99 Date: 2025-01-01 To: Accounting Office From: Payroll Department Dear Sir Please approve annual leave schedule Thanks Regards';

    const res = await matcher.matchPageText({
      ocrText: unrelated,
      ocrConfidence: 92,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.status).toBe('UNMATCHED');
    expect(res.match).toBeNull();
  });

  it('returns OCR_UNRELIABLE when confidence is too low or text is symbol/fragment noise', async () => {
    const { matcher } = await createHarness();

    const lowConf = await matcher.matchPageText({
      ocrText: 'Ref No LTR-2026-01 Bole Warehouse Cement',
      ocrConfidence: 41,
      recordsOverride: SAMPLE_LIBRARY,
    });
    expect(lowConf.status).toBe('OCR_UNRELIABLE');
    expect(lowConf.match).toBeNull();
    expect(lowConf.flags).toContain('OCR_UNRELIABLE');

    const symbolNoise = await matcher.matchPageText({
      ocrText: '# * ~ | ^ x y z < > =',
      ocrConfidence: 85,
      recordsOverride: SAMPLE_LIBRARY,
    });
    expect(symbolNoise.status).toBe('OCR_UNRELIABLE');
    expect(symbolNoise.match).toBeNull();
  });

  it('treats PDF_TEXT_LAYER pages as high-confidence for matching', async () => {
    const { matcher } = await createHarness();
    const res = await matcher.matchPageText({
      ocrText: SAMPLE_LIBRARY[0].verifiedText,
      pageSource: 'PDF_TEXT_LAYER',
      recordsOverride: SAMPLE_LIBRARY,
    });
    expect(res.status).toBe('MATCHED');
    expect(res.match?.score).toBe(100);
  });

  it('returns PARTIAL when top margin is narrow (<10) or anchors (<3)', async () => {
    const { matcher } = await createHarness();
    const nearTieRecords: MasterRecord[] = [
      makeRecord({
        id: 'tie-1',
        code: 'TIE-01',
        type: 'letter',
        verifiedText:
          'Bole Construction Warehouse Dispatch Portland Cement Hundred Bags Approved Manager Tesfaye',
      }),
      makeRecord({
        id: 'tie-2',
        code: 'TIE-02',
        type: 'letter',
        verifiedText:
          'Bole Construction Warehouse Dispatch Portland Cement Hundred Bags Approved Manager Dawit',
      }),
    ];

    const narrowRes = await matcher.matchPageText({
      ocrText:
        'Bole Construction Warehouse Dispatch Portland Cement Hundred Bags Approved Manager',
      ocrConfidence: 88,
      recordsOverride: nearTieRecords,
    });

    expect(narrowRes.status).toBe('PARTIAL');
    expect(narrowRes.match).toBeNull();
    expect(narrowRes.candidates.length).toBe(2);
    expect(narrowRes.flags).toContain('AMBIGUOUS_MATCH_MARGIN');

    const fewAnchorRecords: MasterRecord[] = [
      makeRecord({
        id: 'short-1',
        code: 'SHORT-01',
        type: 'form',
        verifiedText: 'To: Bole From: Office Date: Alpha',
      }),
    ];
    const shortRes = await matcher.matchPageText({
      ocrText: 'To: Bole From: Office Date: Alpha',
      ocrConfidence: 90,
      recordsOverride: fewAnchorRecords,
    });
    expect(shortRes.status).toBe('PARTIAL');
    expect(shortRes.flags).toContain('INSUFFICIENT_ANCHORS');
  });

  it('keeps item/unit/phrase records in suggestedFields only (never whole-document match)', async () => {
    const { matcher } = await createHarness();
    const vocabOnly = SAMPLE_LIBRARY.filter(
      (r) => r.type !== 'letter' && r.type !== 'form',
    );
    const res = await matcher.matchPageText({
      ocrText: 'Issued Portland Cement 50kg Bag at Bole',
      ocrConfidence: 90,
      recordsOverride: vocabOnly,
    });

    expect(res.status).toBe('UNMATCHED');
    expect(res.match).toBeNull();
    expect(res.suggestedFields.length).toBeGreaterThanOrEqual(2);
    expect(res.suggestedFields.some((s) => s.code === 'MAT-CEM')).toBe(true);
    expect(res.suggestedFields.some((s) => s.code === 'UNIT-BAG')).toBe(true);
  });

  it('flags NUMBER_MISMATCH without auto-correcting raw OCR text', async () => {
    const { matcher } = await createHarness();
    const ocrWrongQty =
      'Ref No: LTR-2026-01 Date: 2026-11-28 To: Bole Warehouse Please issue 17 bags Portland Cement and 4 pieces Rebar 12mm to Abebe Bikila';

    const res = await matcher.matchPageText({
      ocrText: ocrWrongQty,
      ocrConfidence: 86,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.flags).toContain('NUMBER_MISMATCH');
    expect(res.numberMismatch?.ocrOnly).toEqual(
      expect.arrayContaining(['17', '4']),
    );
    expect(res.numberMismatch?.masterOnly).toEqual(
      expect.arrayContaining(['120', '40']),
    );
    expect(res.ocrText).toBe(ocrWrongQty);
  });

  it('matches directly by offline decoded QR barcode anchor', async () => {
    const { matcher } = await createHarness();
    const qrBuf = await generateQrPng('LTR-AM-01');

    const res = await matcher.matchPageText({
      ocrText: 'unreadable smudge',
      ocrConfidence: 40,
      imageBuffer: qrBuf,
      recordsOverride: SAMPLE_LIBRARY,
    });

    expect(res.status).toBe('MATCHED');
    expect(res.match?.record.code).toBe('LTR-AM-01');
    expect(res.match?.score).toBe(100);
    expect(res.flags).toContain('BARCODE_ANCHOR_MATCH');
    expect(res.decodedBarcodes.some((b) => b.text === 'LTR-AM-01')).toBe(true);
  });

  it('persists human confirmation without modifying raw OCR text', async () => {
    const docs = new Map<string, unknown>();
    const rawOcr = 'ቀን 12/04/2018 ቁጥር 45/18 ለቦሌ መጋዘን 150 ከረጢት ሲምንቶ ለአቶ ሐዲስ';
    const prismaMock = {
      document: {
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
          where.id === 'doc-1' ? docs.get('doc-1') : null,
        ),
      },
      page: {
        findUnique: vi.fn(async () => ({
          id: 'page-1',
          documentId: 'doc-1',
          number: 1,
          imagePath: 'pages/doc-1/1.png',
          legibility: 'uncertain',
          source: 'OCR',
        })),
      },
    };
    const { matcher, masterService, storage } = await createHarness(prismaMock);
    const created = await masterService.createRecord({
      code: 'LTR-AM-01',
      type: 'letter',
      language: 'am',
      verifiedText: SAMPLE_LIBRARY[1].verifiedText,
    });

    docs.set('doc-1', {
      id: 'doc-1',
      routingInfo: null,
      pages: [
        {
          id: 'page-1',
          number: 1,
          imagePath: 'pages/doc-1/1.png',
          legibility: 'uncertain',
          source: 'OCR',
        },
      ],
      extractions: [
        {
          version: 1,
          json: {
            pages: [{ pageNumber: 1, text: rawOcr }],
          },
        },
      ],
    });

    await matcher.confirmPageMatch({
      documentId: 'doc-1',
      pageNumber: 1,
      masterRecordId: created.id,
      reviewerName: 'Tester',
    });

    expect(await storage.exists('confirmations/confirmations.jsonl')).toBe(
      true,
    );

    const matched = await matcher.matchDocument('doc-1');
    expect(matched.pages[0].status).toBe('MATCHED');
    expect(matched.pages[0].confirmedByUser).toBe(true);
    expect(matched.pages[0].ocrText).toBe(rawOcr);
    expect(matched.pages[0].flags).toContain('MANUALLY_CONFIRMED');
  });

  it('extracts printed/written exact item codes (e.g. MAT-CMT-OPC) even alongside low-legibility cursive notes', async () => {
    const { matcher } = await createHarness();
    const formRecord = makeRecord({
      id: 'frm-inv-out',
      code: 'FRM-INV-OUT',
      type: 'form',
      language: 'mixed',
      verifiedText: 'Stock Issue Voucher / የዕቃ ወጪ ደብዳቤ',
    });
    const itemRecord = makeRecord({
      id: 'mat-cmt',
      code: 'MAT-CMT-OPC',
      type: 'item',
      language: 'mixed',
      verifiedText: 'ሲሚንቶ ኦፒሲ | OPC Cement',
    });
    const qrBuf = await generateQrPng('FRM-INV-OUT');

    const res = await matcher.matchPageText({
      ocrText: 'MAT-CMT-OPC 50 # * ~ ^ unreadable cursive scribble',
      ocrConfidence: 38,
      imageBuffer: qrBuf,
      recordsOverride: [formRecord, itemRecord],
    });

    expect(res.status).toBe('MATCHED');
    expect(res.match?.record.code).toBe('FRM-INV-OUT');
    expect(res.flags).toContain('BARCODE_ANCHOR_MATCH');
    expect(res.suggestedFields.some((s) => s.code === 'MAT-CMT-OPC')).toBe(
      true,
    );
  });
});
