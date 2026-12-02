import type { ConfigService } from '@nestjs/config';
import * as mupdf from 'mupdf';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../config/env.schema.js';
import { isUsablePdfTextLayer, PdfService } from './pdf.service.js';

function createTextPdfBuffer(text: string): Buffer {
  const writer = new mupdf.PDFDocument();
  const pageObj = writer.addPage(
    [0, 0, 595, 842],
    0,
    writer.newDictionary(),
    `BT /F1 14 Tf 50 750 Td (${text}) Tj ET`,
  );
  writer.insertPage(-1, pageObj);
  const font = writer.addSimpleFont(new mupdf.Font('Helvetica'), 'Latin');
  const resources = writer.newDictionary();
  const fonts = writer.newDictionary();
  fonts.put('F1', font);
  resources.put('Font', fonts);
  pageObj.put('Resources', resources);
  return Buffer.from(writer.saveToBuffer('').asUint8Array());
}

function createBlankPdfBuffer(): Buffer {
  const writer = new mupdf.PDFDocument();
  const pageObj = writer.addPage(
    [0, 0, 595, 842],
    0,
    writer.newDictionary(),
    '',
  );
  writer.insertPage(-1, pageObj);
  return Buffer.from(writer.saveToBuffer('').asUint8Array());
}

describe('isUsablePdfTextLayer', () => {
  it('accepts clean text with sufficient characters', () => {
    expect(
      isUsablePdfTextLayer('Inventory Letter Ref #104 - Addis Ababa Warehouse'),
    ).toBe(true);
    expect(isUsablePdfTextLayer('የእቃ ማውጫ ደብዳቤ ቁጥር 104 አዲስ አበባ')).toBe(true);
  });

  it('rejects empty, too-short, or garbled text', () => {
    expect(isUsablePdfTextLayer('')).toBe(false);
    expect(isUsablePdfTextLayer('Page 1')).toBe(false);
    expect(
      isUsablePdfTextLayer(
        '\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD\uFFFD',
      ),
    ).toBe(false);
  });
});

describe('PdfService', () => {
  const config = {
    get: vi.fn().mockReturnValue(2000),
  } as unknown as ConfigService<EnvConfig, true>;
  const service = new PdfService(config);

  it('extracts usable text layer and renders PNG preview', async () => {
    const pdfBuf = createTextPdfBuffer(
      'Official Inventory Transfer Letter Ref 2026-01',
    );
    const pages = await service.extractPages(pdfBuf, 20);

    expect(pages).toHaveLength(1);
    expect(pages[0].source).toBe('pdf_text_layer');
    expect(pages[0].textLayer).toContain('Official Inventory Transfer Letter');
    expect(pages[0].languages).toEqual(['en']);
    expect(pages[0].pngBuffer.subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  it('marks blank/scanned PDF pages for OCR and rasterizes to PNG', async () => {
    const pdfBuf = createBlankPdfBuffer();
    const pages = await service.extractPages(pdfBuf, 20);

    expect(pages).toHaveLength(1);
    expect(pages[0].source).toBe('ocr');
    expect(pages[0].textLayer).toBeNull();
    expect(pages[0].pngBuffer.subarray(0, 4)).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47]),
    );
  });

  it('rejects PDFs exceeding MAX_PAGES', async () => {
    const pdfBuf = createBlankPdfBuffer();
    await expect(service.extractPages(pdfBuf, 0)).rejects.toThrow(
      'maximum allowed is 0',
    );
  });
});
