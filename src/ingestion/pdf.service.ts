import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as mupdf from 'mupdf';
import type { EnvConfig } from '../config/env.schema.js';
import { hasEthiopicScript, hasLatinScript } from '../ocr/flags.js';

export interface ExtractedPdfPage {
  pageNumber: number;
  source: 'pdf_text_layer' | 'ocr';
  textLayer: string | null;
  languages: string[];
  pngBuffer: Buffer;
}

export function isUsablePdfTextLayer(rawText: string): boolean {
  const nonWs = rawText.replace(/\s+/g, '');
  if (nonWs.length < 15) {
    return false;
  }

  const lettersAndDigits = nonWs.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
  if (lettersAndDigits < 12) {
    return false;
  }

  let badChars = 0;
  for (const ch of nonWs) {
    const cp = ch.codePointAt(0) ?? 0;
    if (
      cp === 0xfffd ||
      (cp >= 0xe000 && cp <= 0xf8ff) ||
      (cp >= 0x0000 && cp <= 0x001f)
    ) {
      badChars++;
    }
  }
  if (badChars / nonWs.length >= 0.05) {
    return false;
  }

  return true;
}

function detectLanguages(text: string): string[] {
  const langs: string[] = [];
  if (hasEthiopicScript(text)) {
    langs.push('am');
  }
  if (hasLatinScript(text)) {
    langs.push('en');
  }
  return langs;
}

@Injectable()
export class PdfService {
  private readonly maxDim: number;

  constructor(config: ConfigService<EnvConfig, true>) {
    this.maxDim = config.get('IMAGE_MAX_DIM', { infer: true });
  }

  countPages(pdfBuffer: Buffer): number {
    const doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
    try {
      return doc.countPages();
    } finally {
      doc.destroy();
    }
  }

  async extractPages(
    pdfBuffer: Buffer,
    maxPages: number,
  ): Promise<ExtractedPdfPage[]> {
    const doc = mupdf.Document.openDocument(pdfBuffer, 'application/pdf');
    try {
      const pageCount = doc.countPages();
      if (pageCount <= 0) {
        throw new BadRequestException('Uploaded PDF has no pages');
      }
      if (pageCount > maxPages) {
        throw new BadRequestException(
          `PDF has ${pageCount} pages; maximum allowed is ${maxPages}`,
        );
      }

      const extracted: ExtractedPdfPage[] = [];

      for (let i = 0; i < pageCount; i++) {
        const page = doc.loadPage(i);
        try {
          const stext = page.toStructuredText('');
          const rawText = stext.asText().trim();
          const usable = isUsablePdfTextLayer(rawText);

          const [x0, y0, x1, y1] = page.getBounds();
          const widthPt = Math.max(1, x1 - x0);
          const heightPt = Math.max(1, y1 - y0);
          const longestPt = Math.max(widthPt, heightPt);
          const targetPx = Math.min(this.maxDim, Math.max(1200, longestPt * 2));
          const scale = Math.min(3, targetPx / longestPt);

          const pixmap = page.toPixmap(
            mupdf.Matrix.scale(scale, scale),
            mupdf.ColorSpace.DeviceRGB,
            false,
            true,
          );
          try {
            const pngBuffer = Buffer.from(pixmap.asPNG());
            extracted.push({
              pageNumber: i + 1,
              source: usable ? 'pdf_text_layer' : 'ocr',
              textLayer: usable ? rawText : null,
              languages: usable ? detectLanguages(rawText) : [],
              pngBuffer,
            });
          } finally {
            pixmap.destroy();
          }
        } finally {
          page.destroy();
        }
      }

      return extracted;
    } finally {
      doc.destroy();
    }
  }
}
