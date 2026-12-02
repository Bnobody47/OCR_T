export const MASTER_RECORD_TYPES = [
  'letter',
  'form',
  'item',
  'person',
  'site',
  'unit',
  'phrase',
] as const;

export type MasterRecordType = (typeof MASTER_RECORD_TYPES)[number];

export const MASTER_LANGUAGES = ['am', 'en', 'mixed'] as const;

export type MasterLanguage = (typeof MASTER_LANGUAGES)[number];

export const MASTER_RECORD_SOURCES = [
  'manual',
  'imported',
  'from_correction',
] as const;

export type MasterRecordSource = (typeof MASTER_RECORD_SOURCES)[number];

export interface MasterSourceImage {
  id: string;
  filename: string;
  mimeType: string;
  storagePath: string;
  sha256: string;
  addedAt: string;
}

export interface MasterRecordItem {
  name: string;
  quantity?: number;
  unit?: string;
}

export interface MasterRecordFields {
  refNo?: string;
  date?: string;
  sender?: string;
  receiver?: string;
  site?: string;
  items?: MasterRecordItem[];
  [key: string]: unknown;
}

export interface MasterRecord {
  id: string;
  code: string;
  type: MasterRecordType;
  language: MasterLanguage;
  verifiedText: string;
  fields: MasterRecordFields;
  sourceImages: MasterSourceImage[];
  aliases: string[];
  tags: string[];
  source: MasterRecordSource;
  importBatchId?: string;
  importFilename?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MasterLibraryStore {
  version: 2;
  nextCodeSeq: number;
  records: MasterRecord[];
}
