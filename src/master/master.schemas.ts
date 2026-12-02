import { z } from 'zod';
import {
  MASTER_LANGUAGES,
  MASTER_RECORD_SOURCES,
  MASTER_RECORD_TYPES,
} from './master-library.types.js';

export const masterRecordTypeSchema = z.enum(MASTER_RECORD_TYPES);
export const masterLanguageSchema = z.enum(MASTER_LANGUAGES);
export const masterRecordSourceSchema = z.enum(MASTER_RECORD_SOURCES);

export const masterRecordItemSchema = z.object({
  name: z.string().trim().min(1),
  quantity: z.coerce.number().finite().optional(),
  unit: z.string().trim().optional(),
});

const jsonStringOrObject = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((val) => {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) return undefined;
      try {
        return JSON.parse(trimmed);
      } catch {
        return val;
      }
    }
    return val;
  }, schema);

const stringArrayOrDelimited = z.preprocess((val) => {
  if (Array.isArray(val)) {
    return val.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (Array.isArray(parsed)) {
          return parsed.map((v) => String(v).trim()).filter(Boolean);
        }
      } catch {
        // Fallback to delimiter splitting
      }
    }
    return trimmed
      .split(/[;|,]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}, z.array(z.string()));

export const createMasterRecordSchema = z.object({
  code: z.string().trim().optional(),
  type: masterRecordTypeSchema.optional().default('letter'),
  language: masterLanguageSchema.optional().default('mixed'),
  verifiedText: z
    .string()
    .trim()
    .min(
      1,
      'verifiedText is required and must be provided by a human or digital import',
    ),
  fields: jsonStringOrObject(z.record(z.string(), z.unknown()))
    .optional()
    .default({}),
  aliases: stringArrayOrDelimited.optional().default([]),
  tags: stringArrayOrDelimited.optional().default([]),
  source: masterRecordSourceSchema.optional().default('manual'),
});

export type CreateMasterRecordBody = z.infer<typeof createMasterRecordSchema>;

export const updateMasterRecordSchema = z
  .object({
    code: z.string().trim().min(1).optional(),
    type: masterRecordTypeSchema.optional(),
    language: masterLanguageSchema.optional(),
    verifiedText: z.string().trim().min(1).optional(),
    fields: jsonStringOrObject(z.record(z.string(), z.unknown())).optional(),
    aliases: stringArrayOrDelimited.optional(),
    tags: stringArrayOrDelimited.optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: 'At least one field must be provided to update',
  });

export type UpdateMasterRecordBody = z.infer<typeof updateMasterRecordSchema>;

export const listMasterRecordsQuerySchema = z.object({
  type: masterRecordTypeSchema.optional(),
  language: masterLanguageSchema.optional(),
  tag: z.string().trim().min(1).optional(),
  q: z.string().trim().optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(200).optional().default(50),
});

export type ListMasterRecordsQuery = z.infer<
  typeof listMasterRecordsQuerySchema
>;

export const importMappingSchema = z.object({
  codeColumn: z.string().trim().optional(),
  typeColumn: z.string().trim().optional(),
  languageColumn: z.string().trim().optional(),
  verifiedTextColumns: z
    .array(z.string().trim().min(1))
    .min(1, 'Select at least one column for verifiedText'),
  aliasesColumn: z.string().trim().optional(),
  tagsColumn: z.string().trim().optional(),
  fieldsMap: z.record(z.string(), z.string().trim()).optional().default({}),
  languageByColumn: z
    .record(z.string(), masterLanguageSchema)
    .optional()
    .default({}),
});

export const commitMasterImportSchema = z.object({
  importId: z.string().trim().min(1),
  defaultType: masterRecordTypeSchema.optional().default('letter'),
  defaultLanguage: masterLanguageSchema.optional().default('mixed'),
  tags: stringArrayOrDelimited.optional().default([]),
  mapping: importMappingSchema,
});

export type CommitMasterImportBody = z.infer<typeof commitMasterImportSchema>;

export const masterSearchQuerySchema = z.object({
  q: z.string().trim().min(1, 'Query q is required'),
  topK: z.coerce.number().int().min(1).max(20).optional().default(5),
  masterDocId: z.string().trim().min(1).optional(),
});

export type MasterSearchQuery = z.infer<typeof masterSearchQuerySchema>;

export const masterVerifyBodySchema = z
  .object({
    documentId: z.string().trim().min(1).optional(),
    text: z.string().optional(),
    masterDocId: z.string().trim().min(1).optional(),
    topK: z.coerce.number().int().min(1).max(10).optional().default(3),
    ocrConfidence: z.coerce.number().min(0).max(100).optional(),
    pageLegibility: z.string().trim().optional(),
    pageSource: z.enum(['OCR', 'PDF_TEXT_LAYER']).optional(),
  })
  .refine(
    (v) =>
      Boolean(v.documentId) ||
      (typeof v.text === 'string' && v.text.trim().length > 0),
    {
      message: 'Provide either documentId or non-empty text to verify',
    },
  );

export type MasterVerifyBody = z.infer<typeof masterVerifyBodySchema>;

export const addMasterEntryBodySchema = z
  .object({
    code: z.string().trim().optional(),
    type: masterRecordTypeSchema.optional(),
    category: z.string().trim().optional(),
    language: z.string().trim().optional(),
    titleEn: z.string().trim().optional(),
    titleAm: z.string().trim().optional(),
    contentEn: z.string().trim().optional(),
    contentAm: z.string().trim().optional(),
    referenceInfo: z.string().trim().optional(),
    aliases: z.union([z.array(z.string()), z.string()]).optional(),
    text: z.string().trim().optional(),
    fields: z.record(z.string(), z.unknown()).optional(),
  })
  .refine(
    (v) =>
      Boolean(
        v.text ||
        v.titleEn ||
        v.titleAm ||
        v.contentEn ||
        v.contentAm ||
        v.code ||
        (v.fields && Object.keys(v.fields).length > 0),
      ),
    {
      message:
        'Provide at least one text or field value for the new master entry',
    },
  );

export type AddMasterEntryBody = z.infer<typeof addMasterEntryBodySchema>;
