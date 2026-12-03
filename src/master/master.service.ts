import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  type OnModuleInit,
} from '@nestjs/common';
import { detectFileSignature } from '../ingestion/file-signature.js';
import { PdfService } from '../ingestion/pdf.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../storage/storage.interface.js';
import type {
  MasterLanguage,
  MasterLibraryStore,
  MasterRecord,
  MasterRecordFields,
  MasterRecordSource,
  MasterRecordType,
  MasterSourceImage,
} from './master-library.types.js';
import {
  normalizeRecordLanguage,
  normalizeRecordType,
  parseTabularImport,
  suggestImportMapping,
  type ImportFormat,
  type SuggestedImportMapping,
} from './master-parser.js';
import type {
  AddMasterEntryBody,
  CommitMasterImportBody,
  CreateMasterRecordBody,
  ListMasterRecordsQuery,
  UpdateMasterRecordBody,
} from './master.schemas.js';
import {
  computeMatchScore,
  extractNumbers,
  fuzzyTokenMatch,
  normalizeForMatching,
  tokenizeWords,
} from './text-normalizer.js';

export type MasterFormat = ImportFormat;

export interface MasterEntry {
  id: string;
  masterDocId: string;
  masterDocTitle: string;
  text: string;
  fields: Record<string, string>;
  aliases: string[];
  lineNumber?: number;
  pageNumber?: number;
}

export interface MasterDocumentMeta {
  id: string;
  title: string;
  filename: string;
  format: string;
  entryCount: number;
  storagePath: string;
  createdAt: string;
}

interface LegacyCatalogStore {
  documents?: MasterDocumentMeta[];
  entries?: MasterEntry[];
}

interface StagedImportMeta {
  importId: string;
  filename: string;
  format: ImportFormat;
  rawStoragePath: string;
  headers: string[];
  rows: Array<Record<string, string>>;
  suggestedMapping: SuggestedImportMapping;
  createdAt: string;
}

export interface MasterSearchCandidate {
  score: number;
  matchedTokens: string[];
  entry: MasterEntry;
}

export interface LineVerificationResult {
  lineNumber: number;
  extractedLine: string;
  status: 'MATCHED' | 'PARTIAL_MATCH' | 'UNMATCHED';
  bestScore: number;
  extractedNumbers: string[];
  masterNumbers: string[];
  numberMismatch: boolean;
  bestMatch: MasterSearchCandidate | null;
  candidates: MasterSearchCandidate[];
}

export interface MasterVerificationReport {
  masterDocsCount: number;
  totalEntriesIndexed: number;
  documentMatches: MasterSearchCandidate[];
  summary: {
    totalLines: number;
    matched: number;
    partial: number;
    unmatched: number;
    matchRate: number;
  };
  results: LineVerificationResult[];
}

const LIBRARY_KEY = 'master/library.json';
const LEGACY_CATALOG_KEY = 'master/catalog.json';
const LEGACY_BACKUP_KEY = 'master/catalog.legacy.json.bak';
const IMPORTS_PREFIX = 'master/imports';
const IMAGES_PREFIX = 'master/images';
const STARTER_TAG = 'starter-vocabulary';

const TEST_LEAKAGE_CODES = new Set([
  'HW-LTR-001',
  'HW-LTR-002',
  'HW-LTR-003',
  'HW-LTR-004',
  'HW-LTR-005',
]);

@Injectable()
export class MasterService implements OnModuleInit {
  private readonly logger = new Logger(MasterService.name);
  private cache: MasterLibraryStore | null = null;

  constructor(
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly pdfService: PdfService,
  ) {}

  async onModuleInit(): Promise<void> {
    if (process.env.NODE_ENV === 'test') {
      return;
    }
    try {
      await this.loadStore();
      await this.seedStarterMaster(false);
    } catch (err) {
      this.logger.warn('Failed to initialize master library', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private emptyStore(): MasterLibraryStore {
    return { version: 2, nextCodeSeq: 1, records: [] };
  }

  private async loadStore(): Promise<MasterLibraryStore> {
    if (this.cache) {
      return this.cache;
    }

    if (await this.storage.exists(LIBRARY_KEY)) {
      try {
        const raw = await this.storage.read(LIBRARY_KEY);
        const parsed = JSON.parse(
          raw.toString('utf8'),
        ) as Partial<MasterLibraryStore>;
        this.cache = {
          version: 2,
          nextCodeSeq:
            typeof parsed.nextCodeSeq === 'number' && parsed.nextCodeSeq >= 1
              ? parsed.nextCodeSeq
              : 1,
          records: Array.isArray(parsed.records) ? parsed.records : [],
        };
        return this.cache;
      } catch (err) {
        this.logger.warn('Failed to load master library; starting empty', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // One-time migration from legacy master/catalog.json (stripping test-sample leakage)
    if (await this.storage.exists(LEGACY_CATALOG_KEY)) {
      const migrated = await this.migrateLegacyCatalog();
      this.cache = migrated;
      return migrated;
    }

    this.cache = this.emptyStore();
    return this.cache;
  }

  private async saveStore(store: MasterLibraryStore): Promise<void> {
    this.cache = store;
    await this.storage.save(
      LIBRARY_KEY,
      Buffer.from(JSON.stringify(store, null, 2), 'utf8'),
    );
  }

  private isLeakedTestSampleEntry(entry: MasterEntry): boolean {
    const code = (entry.fields?.code ?? '').trim().toUpperCase();
    if (TEST_LEAKAGE_CODES.has(code)) {
      return true;
    }
    const category = (entry.fields?.category ?? '').toLowerCase();
    return category.startsWith('handwritten ');
  }

  private async migrateLegacyCatalog(): Promise<MasterLibraryStore> {
    const store = this.emptyStore();
    try {
      const raw = await this.storage.read(LEGACY_CATALOG_KEY);
      await this.storage.save(LEGACY_BACKUP_KEY, raw);
      const legacy = JSON.parse(raw.toString('utf8')) as LegacyCatalogStore;
      const entries = Array.isArray(legacy.entries) ? legacy.entries : [];
      const docMap = new Map(
        (legacy.documents ?? []).map((d) => [d.id, d] as const),
      );
      const seenCodes = new Set<string>();
      const now = new Date().toISOString();

      for (const entry of entries) {
        if (this.isLeakedTestSampleEntry(entry)) {
          continue;
        }
        const f = entry.fields ?? {};
        const rawCode = (f.code ?? '').trim();
        let code = rawCode || this.generateNextCode(store, seenCodes);
        if (seenCodes.has(code.toUpperCase())) {
          code = this.generateNextCode(store, seenCodes);
        }
        seenCodes.add(code.toUpperCase());

        const type = normalizeRecordType(f.type ?? f.category, 'phrase');
        const language = normalizeRecordLanguage(f.language, 'mixed');
        const verifiedText = [
          f.verifiedText,
          f.titleEn,
          f.titleAm,
          f.contentEn,
          f.contentAm,
          entry.text,
        ]
          .filter(
            (v): v is string => typeof v === 'string' && v.trim().length > 0,
          )
          .slice(0, 4)
          .join(' | ');

        if (!verifiedText) continue;

        const cleanFields: MasterRecordFields = {};
        for (const [k, v] of Object.entries(f)) {
          if (
            v &&
            !['code', 'type', 'language', 'verifiedText', 'aliases'].includes(k)
          ) {
            cleanFields[k] = v;
          }
        }

        const docMeta = docMap.get(entry.masterDocId);
        store.records.push({
          id: crypto.randomUUID(),
          code,
          type,
          language,
          verifiedText,
          fields: cleanFields,
          sourceImages: [],
          aliases: Array.isArray(entry.aliases) ? entry.aliases : [],
          tags: ['migrated'],
          source: 'imported',
          importBatchId: entry.masterDocId,
          importFilename: docMeta?.filename,
          createdAt: docMeta?.createdAt ?? now,
          updatedAt: now,
        });
      }

      await this.saveStore(store);
      await this.storage.delete?.(LEGACY_CATALOG_KEY);
      this.logger.log(
        `Migrated ${store.records.length} legacy master records to ${LIBRARY_KEY} (backed up to ${LEGACY_BACKUP_KEY})`,
      );
    } catch (err) {
      this.logger.warn('Legacy catalog migration failed; starting clean', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return store;
  }

  private generateNextCode(
    store: MasterLibraryStore,
    extraUsedCodes?: Set<string>,
  ): string {
    const used = new Set(store.records.map((r) => r.code.toUpperCase()));
    if (extraUsedCodes) {
      for (const c of extraUsedCodes) used.add(c.toUpperCase());
    }
    while (true) {
      const candidate = `REC-${String(store.nextCodeSeq).padStart(4, '0')}`;
      store.nextCodeSeq += 1;
      if (!used.has(candidate)) {
        used.add(candidate);
        return candidate;
      }
    }
  }

  async seedStarterMaster(force = false): Promise<{
    seeded: boolean;
    importedCount: number;
  }> {
    const store = await this.loadStore();
    if (!force && store.records.length > 0) {
      return { seeded: false, importedCount: 0 };
    }

    const starterPath = path.resolve(
      process.cwd(),
      'assets',
      'master',
      'starter-vocabulary.csv',
    );
    let buffer: Buffer;
    try {
      buffer = await fs.readFile(starterPath);
    } catch {
      return { seeded: false, importedCount: 0 };
    }

    if (force) {
      store.records = store.records.filter(
        (r) => !r.tags.includes(STARTER_TAG),
      );
      await this.saveStore(store);
    }

    const preview = await this.previewImport({
      buffer,
      originalname: 'starter-vocabulary.csv',
      mimetype: 'text/csv',
    });

    const committed = await this.commitImport({
      importId: preview.importId,
      defaultType: 'phrase',
      defaultLanguage: 'mixed',
      tags: [STARTER_TAG],
      mapping: {
        codeColumn: 'code',
        typeColumn: 'type',
        languageColumn: 'language',
        verifiedTextColumns: ['verifiedText'],
        aliasesColumn: 'aliases',
        fieldsMap: {
          category: 'category',
          unit: 'unit',
          directionHint: 'directionHint',
        },
        languageByColumn: {},
      },
    });

    this.logger.log('Seeded generic Amharic/English starter vocabulary', {
      importedCount: committed.importedCount,
    });

    let totalImported = committed.importedCount;
    const invPath = path.resolve(
      process.cwd(),
      'assets',
      'master',
      'amharic-english-inventory-master.csv',
    );
    try {
      const invBuf = await fs.readFile(invPath);
      const invPreview = await this.previewImport({
        buffer: invBuf,
        originalname: 'amharic-english-inventory-master.csv',
        mimetype: 'text/csv',
      });
      const invCommit = await this.commitImport({
        importId: invPreview.importId,
        defaultType: 'phrase',
        defaultLanguage: 'mixed',
        tags: [STARTER_TAG, 'inventory-master'],
        mapping: invPreview.suggestedMapping,
      });
      totalImported += invCommit.importedCount;
    } catch {
      // Optional expanded inventory CSV
    }

    const formsPath = path.resolve(
      process.cwd(),
      'assets',
      'master',
      'starter-forms.csv',
    );
    try {
      const formsBuf = await fs.readFile(formsPath);
      const formsPreview = await this.previewImport({
        buffer: formsBuf,
        originalname: 'starter-forms.csv',
        mimetype: 'text/csv',
      });
      const formsCommit = await this.commitImport({
        importId: formsPreview.importId,
        defaultType: 'form',
        defaultLanguage: 'mixed',
        tags: [STARTER_TAG, 'printable-form'],
        mapping: formsPreview.suggestedMapping,
      });
      totalImported += formsCommit.importedCount;
    } catch {
      // Optional starter forms CSV
    }

    return { seeded: true, importedCount: totalImported };
  }

  async listRecords(query: Partial<ListMasterRecordsQuery> = {}) {
    const store = await this.loadStore();
    const page = query.page ?? 1;
    const limit = query.limit ?? 50;
    const q = query.q?.trim() ?? '';

    let filtered = store.records;
    if (query.type) {
      filtered = filtered.filter((r) => r.type === query.type);
    }
    if (query.language) {
      filtered = filtered.filter((r) => r.language === query.language);
    }
    if (query.tag) {
      const targetTag = query.tag.toLowerCase();
      filtered = filtered.filter((r) =>
        r.tags.some((t) => t.toLowerCase() === targetTag),
      );
    }

    const countsByType: Record<string, number> = {};
    const countsByLanguage: Record<string, number> = {};
    for (const r of store.records) {
      countsByType[r.type] = (countsByType[r.type] ?? 0) + 1;
      countsByLanguage[r.language] = (countsByLanguage[r.language] ?? 0) + 1;
    }

    let ordered = [...filtered].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    if (q) {
      const scored = filtered
        .map((r) => {
          const codeExact = r.code.toLowerCase() === q.toLowerCase() ? 100 : 0;
          const haystack = `${r.code} ${r.verifiedText} ${JSON.stringify(r.fields)}`;
          const { score } = computeMatchScore(q, haystack, r.aliases);
          return { record: r, score: Math.max(codeExact, score) };
        })
        .filter((item) => item.score > 0);
      scored.sort((a, b) => b.score - a.score);
      ordered = scored.map((s) => s.record);
    }

    const start = (page - 1) * limit;
    return {
      items: ordered.slice(start, start + limit),
      total: ordered.length,
      libraryTotal: store.records.length,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(ordered.length / limit)),
      countsByType,
      countsByLanguage,
    };
  }

  async getAllRecords(): Promise<MasterRecord[]> {
    const store = await this.loadStore();
    return store.records;
  }

  async getRecord(id: string): Promise<MasterRecord> {
    const store = await this.loadStore();
    const found = store.records.find((r) => r.id === id);
    if (!found) {
      throw new NotFoundException(`Master record ${id} not found`);
    }
    return found;
  }

  async createRecord(
    input: CreateMasterRecordBody,
    files: Array<{
      buffer: Buffer;
      originalname: string;
      mimetype: string;
    }> = [],
  ): Promise<MasterRecord> {
    const store = await this.loadStore();
    const requestedCode = input.code?.trim();
    if (
      requestedCode &&
      store.records.some(
        (r) => r.code.toUpperCase() === requestedCode.toUpperCase(),
      )
    ) {
      throw new ConflictException(
        `Master record with code "${requestedCode}" already exists`,
      );
    }

    const id = crypto.randomUUID();
    const code = requestedCode || this.generateNextCode(store);
    const now = new Date().toISOString();

    const sourceImages = await this.saveAttachedImages(id, files);

    const record: MasterRecord = {
      id,
      code,
      type: input.type ?? 'letter',
      language: input.language ?? 'mixed',
      verifiedText: input.verifiedText.trim(),
      fields: (input.fields ?? {}) as MasterRecordFields,
      sourceImages,
      aliases: input.aliases ?? [],
      tags: input.tags ?? [],
      source: (input.source ?? 'manual') as MasterRecordSource,
      createdAt: now,
      updatedAt: now,
    };

    store.records.unshift(record);
    await this.saveStore(store);
    return record;
  }

  async updateRecord(
    id: string,
    patch: UpdateMasterRecordBody,
  ): Promise<MasterRecord> {
    const store = await this.loadStore();
    const record = store.records.find((r) => r.id === id);
    if (!record) {
      throw new NotFoundException(`Master record ${id} not found`);
    }

    if (patch.code) {
      const duplicate = store.records.some(
        (r) =>
          r.id !== id && r.code.toUpperCase() === patch.code!.toUpperCase(),
      );
      if (duplicate) {
        throw new ConflictException(
          `Another master record already uses code "${patch.code}"`,
        );
      }
      record.code = patch.code;
    }
    if (patch.type !== undefined) record.type = patch.type;
    if (patch.language !== undefined) record.language = patch.language;
    if (patch.verifiedText !== undefined) {
      record.verifiedText = patch.verifiedText.trim();
    }
    if (patch.fields !== undefined) {
      record.fields = patch.fields as MasterRecordFields;
    }
    if (patch.aliases !== undefined) record.aliases = patch.aliases;
    if (patch.tags !== undefined) record.tags = patch.tags;
    record.updatedAt = new Date().toISOString();

    await this.saveStore(store);
    return record;
  }

  async deleteRecord(id: string): Promise<{ deleted: true; id: string }> {
    const store = await this.loadStore();
    const target = store.records.find((r) => r.id === id);
    if (!target) {
      throw new NotFoundException(`Master record ${id} not found`);
    }

    for (const img of target.sourceImages) {
      await this.storage.delete?.(img.storagePath);
    }

    store.records = store.records.filter((r) => r.id !== id);
    await this.saveStore(store);
    return { deleted: true, id };
  }

  private async saveAttachedImages(
    recordId: string,
    files: Array<{ buffer: Buffer; originalname: string; mimetype: string }>,
  ): Promise<MasterSourceImage[]> {
    const saved: MasterSourceImage[] = [];
    for (const file of files) {
      const sig = detectFileSignature(file.buffer);
      if (sig.kind === 'pdf') {
        throw new BadRequestException(
          `Attached file "${file.originalname}" must be a JPEG, PNG, or WebP image.`,
        );
      }
      const imageId = crypto.randomUUID();
      const storagePath = `${IMAGES_PREFIX}/${recordId}/${imageId}.${sig.ext}`;
      const sha256 = crypto
        .createHash('sha256')
        .update(file.buffer)
        .digest('hex');
      await this.storage.save(storagePath, file.buffer);
      saved.push({
        id: imageId,
        filename: path.basename(file.originalname) || `${imageId}.${sig.ext}`,
        mimeType: sig.mimeType,
        storagePath,
        sha256,
        addedAt: new Date().toISOString(),
      });
    }
    return saved;
  }

  async attachImages(
    recordId: string,
    files: Array<{ buffer: Buffer; originalname: string; mimetype: string }>,
  ): Promise<MasterRecord> {
    if (files.length === 0) {
      throw new BadRequestException('At least one image file is required');
    }
    const store = await this.loadStore();
    const record = store.records.find((r) => r.id === recordId);
    if (!record) {
      throw new NotFoundException(`Master record ${recordId} not found`);
    }

    const newlySaved = await this.saveAttachedImages(recordId, files);
    record.sourceImages.push(...newlySaved);
    record.updatedAt = new Date().toISOString();
    await this.saveStore(store);
    return record;
  }

  async getRecordImage(
    recordId: string,
    imageId: string,
  ): Promise<{ buffer: Buffer; mimeType: string; filename: string }> {
    const record = await this.getRecord(recordId);
    const img = record.sourceImages.find((i) => i.id === imageId);
    if (!img) {
      throw new NotFoundException(
        `Image ${imageId} not found on master record ${recordId}`,
      );
    }
    const buffer = await this.storage.read(img.storagePath);
    return { buffer, mimeType: img.mimeType, filename: img.filename };
  }

  async previewImport(file: {
    buffer: Buffer;
    originalname: string;
    mimetype: string;
  }) {
    const parsed = await parseTabularImport(
      file.buffer,
      file.originalname,
      file.mimetype,
      this.pdfService,
    );
    if (parsed.rows.length === 0) {
      throw new BadRequestException(
        'No data rows could be parsed from the import file.',
      );
    }

    const importId = crypto.randomUUID();
    const ext = path.extname(file.originalname) || `.${parsed.format}`;
    const rawStoragePath = `${IMPORTS_PREFIX}/${importId}${ext}`;
    await this.storage.save(rawStoragePath, file.buffer);

    const suggestedMapping = suggestImportMapping(parsed.headers, parsed.rows);
    const meta: StagedImportMeta = {
      importId,
      filename: file.originalname,
      format: parsed.format,
      rawStoragePath,
      headers: parsed.headers,
      rows: parsed.rows,
      suggestedMapping,
      createdAt: new Date().toISOString(),
    };
    await this.storage.save(
      `${IMPORTS_PREFIX}/${importId}.meta.json`,
      Buffer.from(JSON.stringify(meta), 'utf8'),
    );

    return {
      importId,
      filename: file.originalname,
      format: parsed.format,
      totalRows: parsed.rows.length,
      headers: parsed.headers,
      previewRows: parsed.rows.slice(0, 10),
      suggestedMapping,
    };
  }

  async commitImport(input: CommitMasterImportBody) {
    const metaKey = `${IMPORTS_PREFIX}/${input.importId}.meta.json`;
    if (!(await this.storage.exists(metaKey))) {
      throw new NotFoundException(
        `Staged import ${input.importId} not found or expired`,
      );
    }

    const meta = JSON.parse(
      (await this.storage.read(metaKey)).toString('utf8'),
    ) as StagedImportMeta;

    const store = await this.loadStore();
    const usedCodes = new Set(store.records.map((r) => r.code.toUpperCase()));
    const { mapping } = input;
    const now = new Date().toISOString();
    const created: MasterRecord[] = [];
    const errors: Array<{ rowNumber: number; reason: string }> = [];

    meta.rows.forEach((row, idx) => {
      const rowNumber = idx + 1;
      const verifiedParts = mapping.verifiedTextColumns
        .map((col) => (row[col] ?? '').trim())
        .filter(Boolean);
      const verifiedText = verifiedParts.join(' | ');
      if (!verifiedText) {
        errors.push({
          rowNumber,
          reason: 'Empty verifiedText after applying column mapping',
        });
        return;
      }

      const rawCode = mapping.codeColumn
        ? (row[mapping.codeColumn] ?? '').trim()
        : '';
      if (rawCode && usedCodes.has(rawCode.toUpperCase())) {
        errors.push({
          rowNumber,
          reason: `Duplicate code "${rawCode}" skipped`,
        });
        return;
      }

      const code = rawCode || this.generateNextCode(store, usedCodes);
      usedCodes.add(code.toUpperCase());

      const rawType = mapping.typeColumn ? row[mapping.typeColumn] : undefined;
      const type: MasterRecordType = normalizeRecordType(
        rawType,
        input.defaultType,
      );

      let language: MasterLanguage = input.defaultLanguage;
      if (mapping.languageColumn && row[mapping.languageColumn]) {
        language = normalizeRecordLanguage(
          row[mapping.languageColumn],
          input.defaultLanguage,
        );
      } else if (mapping.languageByColumn) {
        const colLangs = new Set(
          mapping.verifiedTextColumns
            .filter((col) => Boolean(row[col]?.trim()))
            .map((col) => mapping.languageByColumn?.[col])
            .filter((v): v is MasterLanguage => Boolean(v)),
        );
        if (colLangs.size === 1) {
          language = [...colLangs][0];
        } else if (colLangs.size > 1) {
          language = 'mixed';
        }
      }

      const fields: MasterRecordFields = {};
      for (const [targetField, sourceCol] of Object.entries(
        mapping.fieldsMap ?? {},
      )) {
        const val = row[sourceCol]?.trim();
        if (val) {
          fields[targetField] = val;
        }
      }
      if (
        mapping.languageByColumn &&
        Object.keys(mapping.languageByColumn).length > 0
      ) {
        fields._columnLanguages = mapping.languageByColumn;
      }

      const aliases = mapping.aliasesColumn
        ? (row[mapping.aliasesColumn] ?? '')
            .split(/[;|]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const rowTags = mapping.tagsColumn
        ? (row[mapping.tagsColumn] ?? '')
            .split(/[;|,]/)
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const tags = [...new Set([...(input.tags ?? []), ...rowTags])];

      const record: MasterRecord = {
        id: crypto.randomUUID(),
        code,
        type,
        language,
        verifiedText,
        fields,
        sourceImages: [],
        aliases,
        tags,
        source: 'imported',
        importBatchId: meta.importId,
        importFilename: meta.filename,
        createdAt: now,
        updatedAt: now,
      };
      store.records.push(record);
      created.push(record);
    });

    await this.saveStore(store);

    return {
      importId: meta.importId,
      filename: meta.filename,
      format: meta.format,
      importedCount: created.length,
      skippedCount: errors.length,
      errors: errors.slice(0, 25),
      records: created,
    };
  }

  // ---- Backwards-compatible v1 wrapper helpers (preserving existing callers until M3) ----

  private recordToLegacyEntry(record: MasterRecord, idx: number): MasterEntry {
    const stringFields: Record<string, string> = {
      code: record.code,
      type: record.type,
      language: record.language,
      verifiedText: record.verifiedText,
    };
    for (const [k, v] of Object.entries(record.fields)) {
      if (v === undefined || v === null || k === '_columnLanguages') continue;
      stringFields[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
    return {
      id: record.id,
      masterDocId: record.importBatchId ?? 'manual',
      masterDocTitle: record.importFilename ?? 'Master Library',
      text: `${record.code} | ${record.verifiedText}`,
      fields: stringFields,
      aliases: record.aliases,
      lineNumber: idx + 1,
    };
  }

  async uploadMasterDocument(
    file: { buffer: Buffer; originalname: string; mimetype: string },
    title?: string,
  ): Promise<{ document: MasterDocumentMeta; entriesPreview: MasterEntry[] }> {
    const preview = await this.previewImport(file);
    const committed = await this.commitImport({
      importId: preview.importId,
      defaultType: 'phrase',
      defaultLanguage: 'mixed',
      tags: title?.trim() ? [title.trim()] : [],
      mapping: {
        codeColumn: preview.suggestedMapping.codeColumn,
        typeColumn: preview.suggestedMapping.typeColumn,
        languageColumn: preview.suggestedMapping.languageColumn,
        verifiedTextColumns: preview.suggestedMapping.verifiedTextColumns,
        aliasesColumn: preview.suggestedMapping.aliasesColumn,
        tagsColumn: preview.suggestedMapping.tagsColumn,
        fieldsMap: preview.suggestedMapping.fieldsMap,
        languageByColumn: preview.suggestedMapping.languageByColumn,
      },
    });

    if (committed.importedCount === 0) {
      throw new BadRequestException(
        'No valid rows with verified text could be imported from this file.',
      );
    }

    const docMeta: MasterDocumentMeta = {
      id: preview.importId,
      title: title?.trim() || preview.filename,
      filename: preview.filename,
      format: preview.format,
      entryCount: committed.importedCount,
      storagePath: `${IMPORTS_PREFIX}/${preview.importId}`,
      createdAt: new Date().toISOString(),
    };

    return {
      document: docMeta,
      entriesPreview: committed.records
        .slice(0, 20)
        .map((r, idx) => this.recordToLegacyEntry(r, idx)),
    };
  }

  async listMasterDocuments(): Promise<{
    documents: MasterDocumentMeta[];
    totalEntries: number;
  }> {
    const store = await this.loadStore();
    const batches = new Map<string, MasterDocumentMeta>();
    for (const r of store.records) {
      const batchId = r.importBatchId ?? 'library-manual';
      const existing = batches.get(batchId);
      if (existing) {
        existing.entryCount += 1;
      } else {
        batches.set(batchId, {
          id: batchId,
          title:
            r.importFilename ??
            (batchId === 'library-manual'
              ? 'Manual & Correction Records'
              : batchId),
          filename: r.importFilename ?? 'manual',
          format: r.source,
          entryCount: 1,
          storagePath: '',
          createdAt: r.createdAt,
        });
      }
    }
    return {
      documents: [...batches.values()],
      totalEntries: store.records.length,
    };
  }

  async getMasterDocument(id: string): Promise<{
    document: MasterDocumentMeta;
    entries: MasterEntry[];
  }> {
    const store = await this.loadStore();
    const matching = store.records.filter(
      (r) => r.importBatchId === id || r.id === id,
    );
    if (matching.length === 0) {
      throw new NotFoundException(`Master document or record ${id} not found`);
    }
    const first = matching[0];
    return {
      document: {
        id,
        title: first.importFilename ?? first.code,
        filename: first.importFilename ?? first.code,
        format: first.source,
        entryCount: matching.length,
        storagePath: '',
        createdAt: first.createdAt,
      },
      entries: matching.map((r, idx) => this.recordToLegacyEntry(r, idx)),
    };
  }

  async deleteMasterDocument(
    id: string,
  ): Promise<{ deleted: true; id: string }> {
    const store = await this.loadStore();
    const matching = store.records.filter(
      (r) => r.importBatchId === id || r.id === id,
    );
    if (matching.length === 0) {
      throw new NotFoundException(`Master document or record ${id} not found`);
    }
    for (const r of matching) {
      for (const img of r.sourceImages) {
        await this.storage.delete?.(img.storagePath);
      }
    }
    store.records = store.records.filter(
      (r) => r.importBatchId !== id && r.id !== id,
    );
    await this.saveStore(store);
    return { deleted: true, id };
  }

  async addEntryToMaster(
    masterDocId: string,
    input: AddMasterEntryBody,
  ): Promise<{ document: MasterDocumentMeta; entry: MasterEntry }> {
    const store = await this.loadStore();
    const verifiedText = [
      input.text,
      input.titleEn,
      input.titleAm,
      input.contentEn,
      input.contentAm,
      input.referenceInfo,
    ]
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .join(' | ');

    const fields: Record<string, unknown> = { ...input.fields };
    if (input.category) fields.category = input.category;
    if (input.referenceInfo) fields.referenceInfo = input.referenceInfo;

    const record = await this.createRecord({
      code: input.code,
      type: input.type ?? 'phrase',
      language: normalizeRecordLanguage(input.language, 'mixed'),
      verifiedText: verifiedText || input.code || 'Entry',
      fields,
      aliases: Array.isArray(input.aliases)
        ? input.aliases
        : typeof input.aliases === 'string'
          ? input.aliases
              .split(/[;|,]/)
              .map((a) => a.trim())
              .filter(Boolean)
          : [],
      tags: [],
      source: 'manual',
    });

    record.importBatchId = masterDocId;
    await this.saveStore(store);

    const batchCount = store.records.filter(
      (r) => r.importBatchId === masterDocId,
    ).length;

    return {
      document: {
        id: masterDocId,
        title: 'Master Library',
        filename: 'manual',
        format: 'manual',
        entryCount: batchCount,
        storagePath: '',
        createdAt: record.createdAt,
      },
      entry: this.recordToLegacyEntry(record, batchCount - 1),
    };
  }

  async searchMaster(
    query: string,
    topK = 5,
    masterDocId?: string,
  ): Promise<MasterSearchCandidate[]> {
    const store = await this.loadStore();
    const records = masterDocId
      ? store.records.filter((r) => r.importBatchId === masterDocId)
      : store.records;

    if (records.length === 0 || !normalizeForMatching(query)) {
      return [];
    }

    const scored: MasterSearchCandidate[] = [];
    records.forEach((record, idx) => {
      const legacy = this.recordToLegacyEntry(record, idx);
      const { score, matchedTokens } = computeMatchScore(
        query,
        legacy.text,
        legacy.aliases,
      );
      if (score > 0) {
        scored.push({ score, matchedTokens, entry: legacy });
      }
    });

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }

  async verifyText(
    extractedText: string,
    masterDocId?: string,
    topK = 3,
  ): Promise<MasterVerificationReport> {
    const store = await this.loadStore();
    const records = masterDocId
      ? store.records.filter((r) => r.importBatchId === masterDocId)
      : store.records;
    const pool = records.map((r, idx) => this.recordToLegacyEntry(r, idx));

    const lines = extractedText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => normalizeForMatching(l).length >= 2);

    const results: LineVerificationResult[] = [];
    let matched = 0;
    let partial = 0;
    let unmatched = 0;

    const docBestLineScore = new Map<string, number>();
    const docBestTokens = new Map<string, Set<string>>();

    lines.forEach((line, idx) => {
      const candidates: MasterSearchCandidate[] = [];
      for (const entry of pool) {
        const { score, matchedTokens } = computeMatchScore(
          line,
          entry.text,
          entry.aliases,
        );
        const prevMax = docBestLineScore.get(entry.id) ?? 0;
        if (score > prevMax) docBestLineScore.set(entry.id, score);
        if (matchedTokens.length > 0) {
          const set = docBestTokens.get(entry.id) ?? new Set<string>();
          for (const t of matchedTokens) set.add(t);
          docBestTokens.set(entry.id, set);
        }
        if (score >= 20) {
          candidates.push({ score, matchedTokens, entry });
        }
      }
      candidates.sort((a, b) => b.score - a.score);
      const topCandidates = candidates.slice(0, topK);
      const best = topCandidates[0] ?? null;
      const bestScore = best?.score ?? 0;

      const status: LineVerificationResult['status'] =
        bestScore >= 70
          ? 'MATCHED'
          : bestScore >= 40
            ? 'PARTIAL_MATCH'
            : 'UNMATCHED';

      if (status === 'MATCHED') matched++;
      else if (status === 'PARTIAL_MATCH') partial++;
      else unmatched++;

      const extractedNums = extractNumbers(line);
      const masterNums = best ? extractNumbers(best.entry.text) : [];
      const numberMismatch =
        best !== null &&
        extractedNums.length > 0 &&
        masterNums.length > 0 &&
        !extractedNums.every((n) => masterNums.includes(n));

      results.push({
        lineNumber: idx + 1,
        extractedLine: line,
        status,
        bestScore,
        extractedNumbers: extractedNums,
        masterNumbers: masterNums,
        numberMismatch,
        bestMatch: best,
        candidates: topCandidates,
      });
    });

    const fullDocTokens = tokenizeWords(normalizeForMatching(extractedText));
    const documentMatches: MasterSearchCandidate[] = [];
    for (const entry of pool) {
      const entryTokens = tokenizeWords(
        normalizeForMatching(`${entry.text} ${entry.aliases.join(' ')}`),
      ).filter((t) => Array.from(t).length >= 2);
      const uniqueEntryTokens = [...new Set(entryTokens)];
      if (uniqueEntryTokens.length === 0) continue;

      const docHits: string[] = [];
      let fuzzySum = 0;
      for (const et of uniqueEntryTokens) {
        const sim = fuzzyTokenMatch(et, fullDocTokens);
        if (sim > 0) {
          fuzzySum += sim;
          docHits.push(et);
        }
      }
      const lineBest = docBestLineScore.get(entry.id) ?? 0;
      const docCoveragePct = Math.round(
        Math.min(
          100,
          (fuzzySum / Math.min(uniqueEntryTokens.length, 10)) * 100,
        ),
      );
      const combinedDocScore = Math.round(
        Math.min(
          100,
          Math.max(lineBest, 0.5 * lineBest + 0.5 * docCoveragePct),
        ),
      );
      if (combinedDocScore >= 30 && docHits.length >= 2) {
        documentMatches.push({
          score: combinedDocScore,
          matchedTokens: [
            ...new Set([...(docBestTokens.get(entry.id) ?? []), ...docHits]),
          ].slice(0, 12),
          entry,
        });
      }
    }
    documentMatches.sort((a, b) => b.score - a.score);

    const totalLines = lines.length;
    const matchRate =
      totalLines > 0
        ? Math.round(((matched + partial * 0.5) / totalLines) * 100)
        : 0;

    return {
      masterDocsCount: pool.length > 0 ? 1 : 0,
      totalEntriesIndexed: pool.length,
      documentMatches: documentMatches.slice(0, 5),
      summary: {
        totalLines,
        matched,
        partial,
        unmatched,
        matchRate,
      },
      results,
    };
  }
}
