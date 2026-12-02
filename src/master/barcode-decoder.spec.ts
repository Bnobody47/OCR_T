import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import {
  prepareZXingModule as prepareZXingWriter,
  writeBarcode,
} from 'zxing-wasm/writer';
import { BarcodeDecoderService } from './barcode-decoder.js';

const require = createRequire(import.meta.url);

async function makeBarcodePng(
  text: string,
  format: 'QRCode' | 'Code128',
): Promise<Buffer> {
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
    format,
    scale: 4,
    withQuietZones: true,
  });
  if (!written.image) {
    throw new Error(`Failed to generate ${format} image`);
  }
  const pngBytes = Buffer.from(await written.image.arrayBuffer());
  // Composite onto white paper background to simulate a document crop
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

describe('BarcodeDecoderService (offline zxing-wasm)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('decodes QR codes and Code128 barcodes with zero network calls', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Network fetch must not be called offline'));

    const decoder = new BarcodeDecoderService();

    const qrPng = await makeBarcodePng('HW-LTR-009', 'QRCode');
    const qrDecoded = await decoder.decodeBuffer(qrPng);
    expect(qrDecoded.some((b) => b.text === 'HW-LTR-009')).toBe(true);

    const code128Png = await makeBarcodePng('CEM-01-BATCH', 'Code128');
    const c128Decoded = await decoder.decodeBuffer(code128Png);
    expect(c128Decoded.some((b) => b.text === 'CEM-01-BATCH')).toBe(true);

    expect(fetchSpy).not.toHaveBeenCalled();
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
