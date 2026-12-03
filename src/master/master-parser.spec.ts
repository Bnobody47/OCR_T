import { describe, expect, it, vi } from 'vitest';
import type { PdfService } from '../ingestion/pdf.service.js';
import {
  normalizeRecordType,
  parseCsvOrTsv,
  parseTabularImport,
  parseXlsxRows,
  suggestImportMapping,
} from './master-parser.js';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createMinimalZip(
  files: Array<{ name: string; content: string }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const dataBuf = Buffer.from(file.content, 'utf8');
    const crc = crc32(dataBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    localParts.push(local, dataBuf);
    centralParts.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function buildTestXlsxBuffer(): Buffer {
  return createMinimalZip([
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="inlineStr"><is><t>code</t></is></c>
      <c r="B1" t="inlineStr"><is><t>am_name</t></is></c>
      <c r="C1" t="inlineStr"><is><t>unit</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>MAT-01</t></is></c>
      <c r="B2" t="inlineStr"><is><t>ሲሚንቶ</t></is></c>
      <c r="C2" t="inlineStr"><is><t>bag</t></is></c>
    </row>
  </sheetData>
</worksheet>`,
    },
  ]);
}

describe('master-parser (M1 XLSX & No-OCR Import)', () => {
  it('parses multiline quoted CSV values cleanly', () => {
    const csv = 'code,verifiedText\nLTR-1,"Line one\nLine two"';
    const entries = parseCsvOrTsv(csv, ',');
    expect(entries).toHaveLength(1);
    expect(entries[0]?.fields.verifiedText).toBe('Line one\nLine two');
  });

  it('parses XLSX spreadsheets using read-excel-file/node', async () => {
    const xlsxBuf = buildTestXlsxBuffer();
    const rows = await parseXlsxRows(xlsxBuf);
    expect(rows).toEqual([{ code: 'MAT-01', am_name: 'ሲሚንቶ', unit: 'bag' }]);
  });

  it('accepts digital text-layer PDFs and blocks OCR-requiring PDFs', async () => {
    const textPdf = {
      extractPages: vi.fn(async () => [
        {
          pageNumber: 1,
          source: 'pdf_text_layer',
          textLayer: 'Ref: INV-90\nCement | 50 | bag',
          languages: ['en'],
        },
      ]),
    } as unknown as PdfService;

    const ok = await parseTabularImport(
      Buffer.from('%PDF-1.4\n'),
      'catalog.pdf',
      'application/pdf',
      textPdf,
    );
    expect(ok.format).toBe('pdf_text');
    expect(ok.rows).toHaveLength(2);

    const scannedPdf = {
      extractPages: vi.fn(async () => [
        { pageNumber: 1, source: 'raster', textLayer: null, languages: [] },
      ]),
    } as unknown as PdfService;

    await expect(
      parseTabularImport(
        Buffer.from('%PDF-1.4\n'),
        'scan.pdf',
        'application/pdf',
        scannedPdf,
      ),
    ).rejects.toThrow('Scanned or image-only PDFs cannot be OCR-imported');
  });

  it('maps inventory CSV categories (material/unit/movement/header/closing) cleanly', () => {
    const suggested = suggestImportMapping(
      [
        'code',
        'category',
        'am_name',
        'en_name',
        'aliases',
        'unit',
        'direction_hint',
      ],
      [
        {
          code: 'MAT-CMT-OPC',
          category: 'material',
          am_name: 'ሲሚንቶ ኦፒሲ',
          en_name: 'OPC Cement',
          aliases: 'ሲሚንቶ|Cement',
          unit: 'bag',
          direction_hint: '',
        },
      ],
    );
    expect(suggested.codeColumn).toBe('code');
    expect(suggested.typeColumn).toBe('category');
    expect(suggested.verifiedTextColumns).toEqual(['am_name', 'en_name']);
    expect(suggested.aliasesColumn).toBe('aliases');
    expect(suggested.fieldsMap.directionHint).toBe('direction_hint');
    expect(suggested.languageByColumn.am_name).toBe('am');
    expect(suggested.languageByColumn.en_name).toBe('en');

    expect(normalizeRecordType('material', 'phrase')).toBe('item');
    expect(normalizeRecordType('unit', 'phrase')).toBe('unit');
    expect(normalizeRecordType('movement', 'item')).toBe('phrase');
    expect(normalizeRecordType('header', 'item')).toBe('phrase');
    expect(normalizeRecordType('closing', 'item')).toBe('phrase');
  });
});
