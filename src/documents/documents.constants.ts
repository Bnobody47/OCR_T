export const OCR_QUEUE = 'ocr-processing';

export interface ProcessDocumentJobData {
  documentId: string;
  force?: boolean;
  providerOverride?: string;
  routingOverride?: 'vlm_only' | 'cascade' | 'compare';
  profileOverride?: string;
  notebookClean?: boolean;
  maxPages?: number;
}
