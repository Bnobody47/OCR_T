import * as path from 'node:path';
import { BadRequestException } from '@nestjs/common';
import { readSheet, type CellValue } from 'read-excel-file/node';
import { hasEthiopicScript, hasLatinScript } from '../ocr/flags.js';
import type { PdfService } from '../ingestion/pdf.service.js';
import type {
  MasterLanguage,
  MasterRecordType,
} from './master-library.types.js';

export type ImportFormat =
  'csv' | 'tsv' | 'xlsx' | 'json' | 'text' | 'pdf_text';

export interface ParsedMasterEntry {
  text: string;
  fields: Record<string, string>;
  aliases: string[];
  lineNumber?: number;
  pageNumber?: number;
}

export interface TabularImportParseResult {
  format: ImportFormat;
  headers: string[];
  rows: Array<Record<string, string>>;
}

export interface SuggestedImportMapping {
  codeColumn?: string;
  typeColumn?: string;
  languageColumn?: string;
  verifiedTextColumns: string[];
  aliasesColumn?: string;
  tagsColumn?: string;
  fieldsMap: Record<string, string>;
  languageByColumn: Record<string, MasterLanguage>;
}

function splitDelimitedLine(line: string, delimiter: ',' | '\t'): string[] {
  if (delimiter === '\t') {
    return line.split('\t').map((c) => c.trim());
  }
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function splitCsvLogicalRecords(content: string): string[] {
  const normalized = content.replace(/^\uFEFF/, '');
  const records: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '"') {
      if (inQuotes && normalized[i + 1] === '"') {
        current += '""';
        i++;
      } else {
        inQuotes = !inQuotes;
        current += ch;
      }
    } else if ((ch === '\n' || ch === '\r') && !inQuotes) {
      if (ch === '\r' && normalized[i + 1] === '\n') {
        i++;
      }
      if (current.trim().length > 0) {
        records.push(current.trim());
      }
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim().length > 0) {
    records.push(current.trim());
  }
  return records;
}

export function parseCsvOrTsv(
  content: string,
  delimiter: ',' | '\t' = ',',
): ParsedMasterEntry[] {
  const lines =
    delimiter === ','
      ? splitCsvLogicalRecords(content)
      : content
          .replace(/^\uFEFF/, '')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l.length > 0);

  if (lines.length === 0) return [];

  const headers = splitDelimitedLine(lines[0], delimiter).map(
    (h, idx) => h || `col_${idx + 1}`,
  );
  const startRow = lines.length > 1 ? 1 : 0;
  const entries: ParsedMasterEntry[] = [];

  for (let i = startRow; i < lines.length; i++) {
    const values = splitDelimitedLine(lines[i], delimiter);
    const fields: Record<string, string> = {};
    const aliases: string[] = [];

    for (let c = 0; c < Math.max(headers.length, values.length); c++) {
      const key = headers[c] ?? `col_${c + 1}`;
      const val = values[c] ?? '';
      if (!val) continue;
      fields[key] = val;
      if (key.toLowerCase().includes('alias')) {
        aliases.push(
          ...val
            .split(/[;|]/)
            .map((a) => a.trim())
            .filter(Boolean),
        );
      }
    }

    const text = Object.values(fields).join(' | ');
    if (text) {
      entries.push({
        text,
        fields,
        aliases,
        lineNumber: i + 1,
      });
    }
  }

  return entries;
}

function scalarToString(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime())
      ? ''
      : value.toISOString().slice(0, 10);
  }
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  ) {
    return String(value).trim();
  }
  return JSON.stringify(value) ?? '';
}

function recordToEntry(
  record: Record<string, unknown>,
  lineNumber: number,
): ParsedMasterEntry | null {
  const fields: Record<string, string> = {};
  const aliases: string[] = [];

  for (const [k, v] of Object.entries(record)) {
    if (v === null || v === undefined) continue;
    if (Array.isArray(v)) {
      const joined = v.map(scalarToString).filter(Boolean).join(', ');
      if (joined) {
        fields[k] = joined;
        if (k.toLowerCase().includes('alias')) {
          aliases.push(...v.map(scalarToString).filter(Boolean));
        }
      }
    } else if (typeof v === 'object') {
      fields[k] = JSON.stringify(v);
    } else {
      const str = scalarToString(v);
      if (str) fields[k] = str;
    }
  }

  const text = Object.values(fields).join(' | ');
  if (!text) return null;
  return { text, fields, aliases, lineNumber };
}

export function parseJsonMaster(content: string): ParsedMasterEntry[] {
  const parsed: unknown = JSON.parse(content.replace(/^\uFEFF/, ''));
  let rows: unknown[] = [];

  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const listCandidate = obj.items ?? obj.records ?? obj.data ?? obj.entries;
    if (Array.isArray(listCandidate)) {
      rows = listCandidate;
    } else {
      return Object.entries(obj).map(([k, v], idx) => ({
        text: `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`,
        fields: {
          key: k,
          value: typeof v === 'string' ? v : JSON.stringify(v),
        },
        aliases: [k],
        lineNumber: idx + 1,
      }));
    }
  }

  const entries: ParsedMasterEntry[] = [];
  rows.forEach((row, idx) => {
    if (row && typeof row === 'object' && !Array.isArray(row)) {
      const entry = recordToEntry(row as Record<string, unknown>, idx + 1);
      if (entry) entries.push(entry);
    } else if (row !== null && row !== undefined) {
      const text = scalarToString(row);
      if (text) {
        entries.push({
          text,
          fields: { value: text },
          aliases: [],
          lineNumber: idx + 1,
        });
      }
    }
  });
  return entries;
}

export function parsePlainTextMaster(
  content: string,
  pageNumber?: number,
): ParsedMasterEntry[] {
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 2);

  return lines.map((line, idx) => {
    const fields: Record<string, string> = {};
    if (line.includes('|')) {
      line
        .split('|')
        .map((p) => p.trim())
        .filter(Boolean)
        .forEach((val, colIdx) => {
          fields[`col_${colIdx + 1}`] = val;
        });
    } else {
      const kv = line.match(/^([^:]{1,40}):\s+(.+)$/);
      if (kv) {
        fields[kv[1].trim()] = kv[2].trim();
      } else {
        fields.text = line;
      }
    }

    return {
      text: line,
      fields,
      aliases: [],
      lineNumber: idx + 1,
      ...(pageNumber !== undefined ? { pageNumber } : {}),
    };
  });
}

function cellToString(cell: CellValue | null | undefined): string {
  return scalarToString(cell);
}

export async function parseXlsxRows(
  buffer: Buffer,
): Promise<Array<Record<string, string>>> {
  const sheetData = await readSheet(buffer);
  const nonEmptyRows = sheetData.filter((row) =>
    row.some((cell) => cellToString(cell).length > 0),
  );
  if (nonEmptyRows.length === 0) {
    return [];
  }

  const headerRow = nonEmptyRows[0].map(
    (cell, idx) => cellToString(cell) || `col_${idx + 1}`,
  );
  const startRow = nonEmptyRows.length > 1 ? 1 : 0;
  const out: Array<Record<string, string>> = [];

  for (let r = startRow; r < nonEmptyRows.length; r++) {
    const rawRow = nonEmptyRows[r];
    const obj: Record<string, string> = {};
    for (let c = 0; c < Math.max(headerRow.length, rawRow.length); c++) {
      const key = headerRow[c] ?? `col_${c + 1}`;
      const val = cellToString(rawRow[c] ?? null);
      if (val) {
        obj[key] = val;
      }
    }
    if (Object.keys(obj).length > 0) {
      out.push(obj);
    }
  }
  return out;
}

export function detectImportFormat(
  filename: string,
  mimeType: string,
): ImportFormat {
  const ext = path.extname(filename).toLowerCase();
  const mime = mimeType.toLowerCase();

  if (
    ['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff'].includes(ext) ||
    mime.startsWith('image/')
  ) {
    throw new BadRequestException(
      'Image files cannot be OCR-imported into the Master Library. Type or paste verifiedText manually (or import CSV, TSV, XLSX, JSON, or a digital text-layer PDF) and attach images separately.',
    );
  }

  if (ext === '.csv' || mime.includes('csv')) return 'csv';
  if (ext === '.tsv' || mime.includes('tab-separated')) return 'tsv';
  if (
    ext === '.xlsx' ||
    mime.includes(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
  ) {
    return 'xlsx';
  }
  if (ext === '.json' || mime.includes('json')) return 'json';
  if (ext === '.pdf' || mime === 'application/pdf') return 'pdf_text';
  if (['.txt', '.md'].includes(ext) || mime.startsWith('text/')) return 'text';

  throw new BadRequestException(
    `Unsupported master import format (${filename}). Supported formats: CSV, TSV, XLSX, JSON, TXT, or digital text-layer PDF.`,
  );
}

export async function parseTabularImport(
  buffer: Buffer,
  filename: string,
  mimeType: string,
  pdfService: PdfService,
): Promise<TabularImportParseResult> {
  const format = detectImportFormat(filename, mimeType);
  let rows: Array<Record<string, string>> = [];

  if (format === 'csv' || format === 'tsv') {
    const entries = parseCsvOrTsv(
      buffer.toString('utf8'),
      format === 'tsv' ? '\t' : ',',
    );
    rows = entries.map((e) => e.fields);
  } else if (format === 'xlsx') {
    try {
      rows = await parseXlsxRows(buffer);
    } catch (err) {
      throw new BadRequestException(
        `Invalid XLSX spreadsheet: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (format === 'json') {
    try {
      const entries = parseJsonMaster(buffer.toString('utf8'));
      rows = entries.map((e) => e.fields);
    } catch (err) {
      throw new BadRequestException(
        `Invalid JSON master file: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (format === 'text') {
    const entries = parsePlainTextMaster(buffer.toString('utf8'));
    rows = entries.map((e) => e.fields);
  } else if (format === 'pdf_text') {
    const pages = await pdfService.extractPages(buffer, 50);
    const hasUnreadableScannedPage = pages.some(
      (p) => p.source !== 'pdf_text_layer' || !p.textLayer?.trim(),
    );
    if (pages.length === 0 || hasUnreadableScannedPage) {
      throw new BadRequestException(
        'Scanned or image-only PDFs cannot be OCR-imported into the Master Library. Upload only digital PDFs with an embedded text layer, or type verifiedText manually.',
      );
    }
    for (const page of pages) {
      const entries = parsePlainTextMaster(
        page.textLayer ?? '',
        page.pageNumber,
      );
      for (const e of entries) {
        rows.push({
          ...e.fields,
          pageNumber: String(page.pageNumber),
        });
      }
    }
  }

  const headerSet = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      headerSet.add(key);
    }
  }

  return {
    format,
    headers: [...headerSet],
    rows,
  };
}

export function inferColumnLanguage(
  columnName: string,
  rows: Array<Record<string, string>>,
): MasterLanguage {
  const nameTokens = columnName
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const hasAmTag =
    nameTokens.includes('am') ||
    nameTokens.includes('amh') ||
    nameTokens.includes('amharic');
  const hasEnTag =
    nameTokens.includes('en') ||
    nameTokens.includes('eng') ||
    nameTokens.includes('english');
  if (hasAmTag && hasEnTag) return 'mixed';
  if (hasAmTag) return 'am';
  if (hasEnTag) return 'en';

  let amCount = 0;
  let enCount = 0;
  for (const row of rows.slice(0, 20)) {
    const val = row[columnName] ?? '';
    if (hasEthiopicScript(val)) amCount++;
    if (hasLatinScript(val)) enCount++;
  }
  if (amCount > 0 && enCount > 0) return 'mixed';
  if (amCount > 0) return 'am';
  if (enCount > 0) return 'en';
  return 'mixed';
}

export function suggestImportMapping(
  headers: string[],
  rows: Array<Record<string, string>>,
): SuggestedImportMapping {
  const byLower = new Map(headers.map((h) => [h.toLowerCase(), h]));
  const findAny = (candidates: string[]) => {
    for (const c of candidates) {
      const exact = byLower.get(c);
      if (exact) return exact;
    }
    return headers.find((h) =>
      candidates.some((c) => h.toLowerCase().includes(c)),
    );
  };

  const codeColumn = findAny(['code', 'sku', 'id']);
  const typeColumn = findAny(['type', 'kind']) ?? findAny(['category']);
  const languageColumn = findAny(['language', 'lang']);
  const aliasesColumn = findAny(['aliases', 'alias']);
  const tagsColumn = findAny(['tags', 'tag']);

  const verifiedTextColumns = headers.filter((h) => {
    const l = h.toLowerCase();
    return (
      l === 'verifiedtext' ||
      l === 'text' ||
      l.includes('name') ||
      l.includes('title') ||
      l.includes('content') ||
      l.includes('description')
    );
  });

  if (verifiedTextColumns.length === 0) {
    const fallback = headers.filter(
      (h) =>
        h !== codeColumn &&
        h !== typeColumn &&
        h !== languageColumn &&
        h !== aliasesColumn &&
        h !== tagsColumn,
    );
    if (fallback.length > 0) {
      verifiedTextColumns.push(fallback[0]);
    } else if (headers[0]) {
      verifiedTextColumns.push(headers[0]);
    }
  }

  const fieldsMap: Record<string, string> = {};
  const fieldCandidates: Array<[string, string[]]> = [
    ['refNo', ['refno', 'ref', 'reference']],
    ['date', ['date', 'ቀን']],
    ['sender', ['sender', 'from']],
    ['receiver', ['receiver', 'to']],
    ['site', ['site', 'location', 'branch']],
    ['category', ['category', 'group']],
    ['unit', ['unit', 'uom']],
    ['directionHint', ['directionhint', 'direction', 'movement']],
  ];
  for (const [targetField, keys] of fieldCandidates) {
    const found = findAny(keys);
    if (found) fieldsMap[targetField] = found;
  }

  const languageByColumn: Record<string, MasterLanguage> = {};
  for (const h of headers) {
    languageByColumn[h] = inferColumnLanguage(h, rows);
  }

  return {
    ...(codeColumn ? { codeColumn } : {}),
    ...(typeColumn ? { typeColumn } : {}),
    ...(languageColumn ? { languageColumn } : {}),
    verifiedTextColumns,
    ...(aliasesColumn ? { aliasesColumn } : {}),
    ...(tagsColumn ? { tagsColumn } : {}),
    fieldsMap,
    languageByColumn,
  };
}

export function normalizeRecordType(
  raw: string | undefined,
  fallback: MasterRecordType,
): MasterRecordType {
  if (!raw) return fallback;
  const l = raw.trim().toLowerCase();
  if (
    l === 'letter' ||
    l === 'form' ||
    l === 'item' ||
    l === 'person' ||
    l === 'site' ||
    l === 'unit' ||
    l === 'phrase'
  ) {
    return l;
  }
  if (
    l === 'material' ||
    l === 'stationery' ||
    l === 'inventory' ||
    l === 'tool' ||
    l === 'fuel' ||
    l === 'consumable'
  ) {
    return 'item';
  }
  if (l === 'staff' || l === 'employee') return 'person';
  if (l === 'location') return 'site';
  if (
    l === 'movement' ||
    l === 'header' ||
    l === 'letter_header' ||
    l === 'honorific' ||
    l === 'salutation' ||
    l === 'closing'
  ) {
    return 'phrase';
  }
  return fallback;
}

export function normalizeRecordLanguage(
  raw: string | undefined,
  fallback: MasterLanguage,
): MasterLanguage {
  if (!raw) return fallback;
  const l = raw.trim().toLowerCase();
  if (l === 'am' || l === 'amh') return 'am';
  if (l === 'en' || l === 'eng') return 'en';
  if (l.includes('am') && l.includes('en')) return 'mixed';
  if (l === 'mixed') return 'mixed';
  return fallback;
}
