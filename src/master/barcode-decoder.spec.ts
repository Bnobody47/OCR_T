import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import {
  prepareZXingModule as prepareZXingWriter,
  writeBarcode,
} from 'zxing-wasm/writer';
import { BarcodeDecoderService } from './barcode-decoder.js';
import { BarcodeWriterService } from './barcode-writer.js';

const require = createRequire(import.meta.url);

async function makeCode128Png(text: string): Promise<Buffer> {
  const writerWasmPath = require.resolve(
    'zxing-wasm/writer/zxing_writer.wasm',
  );
  const wasmBuf = await fs.readFile(writerWasmPath);
  await prepareZXingWriter({
    overrides: {
      wasmBinary: wasmBuf.buffer.slice(
        wasmBuf.byteOffset,
        wasmBuf.byteOffset + wasmBuf.byteLength,
      ),
      locateFile: (file: string) =>
        file.endsWith('.wasm') ? writerWasmPath : file,
    },
    fireImmediately: true,
  });

  const written = await writeBarcode(text, {
    format: 'Code128',
    scale: 4,
    addQuietZones: true,
  });
  if (!written.image) {
    throw new Error('Failed to generate Code128 image');
  }
  const pngBytes = Buffer.from(await written.image.arrayBuffer());
  return sharp(pngBytes)
    .flatten({ background: '#ffffff' })
    .extend({
      top: 24,
      bottom: 24,
      left: 24,
      right: 24,
      background: '#ffffff',
    })
    .png()
    .toBuffer();
}

describe('BarcodeDecoderService & BarcodeWriterService (offline zxing-wasm)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('generates and decodes QR PNG/SVG and Code128 barcodes with zero network calls', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network fetch must not be called offline'));

    const writer = new BarcodeWriterService();
    const decoder = new BarcodeDecoderService();

    const qrPng = await writer.generateQrPng('HW-LTR-009');
    const qrDecoded = await decoder.decodeBuffer(qrPng);
    expect(qrDecoded.some((b) => b.text === 'HW-LTR-009')).toBe(true);

    const svg = await writer.generateQrSvg('FRM-INV-01');
    expect(svg).toContain('<svg');
    const svgRaster = await sharp(Buffer.from(svg)).png().toBuffer();
    const svgDecoded = await decoder.decodeBuffer(svgRaster);
    expect(svgDecoded.some((b) => b.text === 'FRM-INV-01')).toBe(true);

    const code128Png = await makeCode128Png('CEM-01-BATCH');
    const c128Decoded = await decoder.decodeBuffer(code128Png);
    expect(c128Decoded.some((b) => b.text === 'CEM-01-BATCH')).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('decodes small corner QR code inside a high-res 1600x2200 document sheet photo', async () => {
    const writer = new BarcodeWriterService();
    const decoder = new BarcodeDecoderService();

    const qrPng = await writer.generateQrPng('FRM-INV-01', 6);
    const fullPage = await sharp({
      create: {
        width: 1600,
        height: 2200,
        channels: 3,
        background: { r: 228, g: 224, b: 215 },
      },
    })
      .composite([{ input: qrPng, top: 80, left: 1220 }])
      .jpeg({ quality: 85 })
      .toBuffer();

    const decoded = await decoder.decodeBuffer(fullPage);
    expect(decoded.some((b) => b.text === 'FRM-INV-01')).toBe(true);
  });

  it('safely returns empty array for blank images and corrupt buffers', async () => {
    const decoder = new BarcodeDecoderService();
    const blank = await sharp({
      create: {
        width: 120,
        height: 80,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    expect(await decoder.decodeBuffer(blank)).toEqual([]);
    expect(await decoder.decodeBuffer(Buffer.from('not-an-image'))).toEqual([]);
    expect(await decoder.decodeBuffer(Buffer.alloc(0))).toEqual([]);
  });
});
