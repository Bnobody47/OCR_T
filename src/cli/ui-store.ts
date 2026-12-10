import * as crypto from 'node:crypto';
import * as fsSync from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export interface PersistentDoc {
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

export interface PersistentPage {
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

export interface PersistentExtraction {
  id: string;
  documentId: string;
  version: number;
  source: string;
  reviewerName: string | null;
  json: unknown;
  flags: string[];
  createdAt: Date;
}

interface SerializedStore {
  version: number;
  documents: PersistentDoc[];
  pages: PersistentPage[];
  extractions: PersistentExtraction[];
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function toDate(value: unknown): Date {
  if (value instanceof Date) return value;
  if (typeof value === 'string' || typeof value === 'number') {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function toNullableDate(value: unknown): Date | null {
  if (value === null || value === undefined) return null;
  return toDate(value);
}

function matchesDocWhere(
  d: PersistentDoc,
  where?: Record<string, unknown>,
): boolean {
  if (!where) return true;
  if (where.status && d.status !== where.status) return false;
  if (where.review && d.review !== where.review) return false;
  if (where.profile && d.profile !== where.profile) return false;
  return true;
}

/**
 * File-backed Prisma-compatible store for standalone Workbench (`npm run ui`)
 * so uploaded documents, pages, reviews, and extractions persist across restarts
 * without requiring PostgreSQL or Redis.
 */
export function createPersistentUiPrisma(storeFilePath: string) {
  const resolvedPath = path.resolve(storeFilePath);
  const docs = new Map<string, PersistentDoc>();
  const pages: PersistentPage[] = [];
  const extractions: PersistentExtraction[] = [];

  if (fsSync.existsSync(resolvedPath)) {
    try {
      const raw = fsSync.readFileSync(resolvedPath, 'utf8');
      if (raw.trim().length > 0) {
        const parsed = JSON.parse(raw) as Partial<SerializedStore>;
        for (const d of parsed.documents ?? []) {
          docs.set(d.id, {
            ...d,
            createdAt: toDate(d.createdAt),
            updatedAt: toDate(d.updatedAt),
            processingStartedAt: toNullableDate(d.processingStartedAt),
            processingFinishedAt: toNullableDate(d.processingFinishedAt),
          });
        }
        for (const p of parsed.pages ?? []) {
          pages.push({
            ...p,
            createdAt: toDate(p.createdAt),
          });
        }
        for (const e of parsed.extractions ?? []) {
          extractions.push({
            ...e,
            createdAt: toDate(e.createdAt),
          });
        }
      }
    } catch {
      // Corrupt or unreadable state file starts cleanly without blocking startup
    }
  }

  let writeChain: Promise<void> = Promise.resolve();
  let writeSeq = 0;

  const flush = (): Promise<void> => {
    const payload: SerializedStore = {
      version: 1,
      documents: [...docs.values()],
      pages: [...pages],
      extractions: [...extractions],
    };
    const jsonText = JSON.stringify(payload);
    const seq = ++writeSeq;
    writeChain = writeChain.then(async () => {
      await fs.mkdir(path.dirname(resolvedPath), { recursive: true });
      const tmpPath = `${resolvedPath}.${process.pid}.${seq}.tmp`;
      await fs.writeFile(tmpPath, jsonText, 'utf8');
      await fs.rename(tmpPath, resolvedPath);
    });
    return writeChain;
  };

  const prisma = {
    document: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const doc: PersistentDoc = {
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
        await flush();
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
        if (!doc) throw new Error(`Document ${where.id} not found`);
        Object.assign(doc, data, { updatedAt: new Date() });
        await flush();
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
      findMany: async ({
        where,
        skip = 0,
        take = 20,
      }: {
        where?: Record<string, unknown>;
        skip?: number;
        take?: number;
      }) => {
        const all = [...docs.values()]
          .filter((d) => matchesDocWhere(d, where))
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

        return all.slice(skip, skip + take).map((d) => ({
          ...d,
          _count: {
            pages: pages.filter((p) => p.documentId === d.id).length,
            extractions: extractions.filter((e) => e.documentId === d.id)
              .length,
          },
        }));
      },
      count: async ({ where }: { where?: Record<string, unknown> } = {}) => {
        if (!where) return docs.size;
        let total = 0;
        for (const d of docs.values()) {
          if (matchesDocWhere(d, where)) total++;
        }
        return total;
      },
    },
    page: {
      deleteMany: async ({ where }: { where: { documentId: string } }) => {
        for (let i = pages.length - 1; i >= 0; i--) {
          if (pages[i].documentId === where.documentId) {
            pages.splice(i, 1);
          }
        }
        await flush();
      },
      createMany: async ({
        data,
      }: {
        data: Array<Record<string, unknown>>;
      }) => {
        for (const item of data) {
          pages.push({
            id: crypto.randomUUID(),
            documentId: asStr(item.documentId),
            number: Number(item.number),
            imagePath: asStr(item.imagePath),
            originalPath: (item.originalPath as string | null) ?? null,
            kind: asStr(item.kind),
            languages: (item.languages as string[]) ?? [],
            legibility: (item.legibility as string | null) ?? null,
            source: asStr(item.source),
            flags: (item.flags as string[]) ?? [],
            provider: (item.provider as string | null) ?? null,
            latencyMs: (item.latencyMs as number | null) ?? null,
            usage: item.usage,
            createdAt: new Date(),
          });
        }
        await flush();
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
      findMany: async ({
        where,
      }: {
        where?: { documentId?: string };
      } = {}) => {
        return pages
          .filter((p) =>
            where?.documentId ? p.documentId === where.documentId : true,
          )
          .sort((a, b) => a.number - b.number);
      },
    },
    extraction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const ext: PersistentExtraction = {
          id: crypto.randomUUID(),
          documentId: asStr(data.documentId),
          version: Number(data.version),
          source: asStr(data.source),
          reviewerName: (data.reviewerName as string | null) ?? null,
          json: data.json,
          flags: (data.flags as string[]) ?? [],
          createdAt: new Date(),
        };
        extractions.push(ext);
        await flush();
        return ext;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      const res = await fn(prisma);
      await flush();
      return res;
    },
    flush,
  };

  return prisma;
}
