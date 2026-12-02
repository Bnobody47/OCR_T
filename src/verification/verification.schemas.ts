import { z } from 'zod';
import {
  masterLanguageSchema,
  masterRecordTypeSchema,
} from '../master/master.schemas.js';

export const pageNumberParamSchema = z.coerce.number().int().min(1);

export const savePageCorrectionSchema = z.object({
  verifiedText: z.string().trim().min(1, 'verifiedText cannot be empty'),
  fields: z.record(z.string(), z.unknown()).optional(),
  reviewerName: z.string().trim().optional(),
  kind: z.enum(['printed', 'handwritten', 'mixed', 'unknown']).optional(),
  languages: z.array(z.string().trim().min(1)).optional(),
});

export type SavePageCorrectionBody = z.infer<typeof savePageCorrectionSchema>;

export const promotePageToMasterSchema = z.object({
  code: z.string().trim().optional(),
  type: masterRecordTypeSchema.optional().default('letter'),
  language: masterLanguageSchema.optional().default('mixed'),
  verifiedText: z.string().trim().min(1, 'verifiedText is required'),
  fields: z.record(z.string(), z.unknown()).optional().default({}),
  aliases: z.array(z.string().trim()).optional().default([]),
  tags: z.array(z.string().trim()).optional().default([]),
});

export type PromotePageToMasterBody = z.infer<typeof promotePageToMasterSchema>;

export const exportTrainingQuerySchema = z.object({
  format: z.enum(['jsonl', 'json']).optional().default('jsonl'),
});

export type ExportTrainingQuery = z.infer<typeof exportTrainingQuerySchema>;

export const confirmPageMatchSchema = z.object({
  masterRecordId: z.string().trim().min(1, 'masterRecordId is required'),
  decision: z.enum(['CONFIRMED', 'REJECTED']).optional().default('CONFIRMED'),
  reviewerName: z.string().trim().optional(),
  note: z.string().trim().optional(),
});

export type ConfirmPageMatchBody = z.infer<typeof confirmPageMatchSchema>;
