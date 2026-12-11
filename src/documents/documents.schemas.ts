import { z } from 'zod';

export const uploadDocumentQuerySchema = z.object({
  wait: z.stringbool().optional().default(false),
});

export const uploadDocumentBodySchema = z.object({
  profile: z.string().trim().min(1).max(64).optional().default('generic'),
  provider: z.string().trim().min(1).max(64).optional(),
  routing: z.enum(['vlm_only', 'cascade', 'compare']).optional(),
  languageHints: z
    .union([z.array(z.string().trim().min(1)), z.string()])
    .optional(),
  notebookClean: z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((v) => v === true || v === 'true' || v === '1'),
  maxPages: z.coerce.number().int().min(1).max(200).optional(),
});

export const listDocumentsQuerySchema = z.object({
  status: z.enum(['UPLOADED', 'PROCESSING', 'DONE', 'FAILED']).optional(),
  review: z.enum(['NOT_REQUIRED', 'REQUIRED', 'APPROVED']).optional(),
  profile: z.string().trim().min(1).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const pageNumberParamSchema = z.coerce.number().int().min(1);

export type UploadDocumentQuery = z.infer<typeof uploadDocumentQuerySchema>;
export type UploadDocumentBody = z.infer<typeof uploadDocumentBodySchema>;
export type ListDocumentsQuery = z.infer<typeof listDocumentsQuerySchema>;

export function parseLanguageHints(
  raw: string | string[] | undefined,
): string[] {
  if (!raw) {
    return ['am', 'en'];
  }
  if (Array.isArray(raw)) {
    const cleaned = raw.map((item) => item.trim()).filter(Boolean);
    return cleaned.length > 0 ? cleaned : ['am', 'en'];
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return ['am', 'en'];
  }
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const cleaned = parsed
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim())
          .filter(Boolean);
        if (cleaned.length > 0) {
          return cleaned;
        }
      }
    } catch {
      // Fall through to comma-separated parsing
    }
  }
  const split = trimmed
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  return split.length > 0 ? split : ['am', 'en'];
}
