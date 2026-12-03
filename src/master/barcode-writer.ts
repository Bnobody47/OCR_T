import { Injectable } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { prepareZXingModule, writeBarcode } from 'zxing-wasm/writer';

const require = createRequire(import.meta.url);

let writerWasmInitPromise: Promise<void> | null = null;

async function ensureOfflineZXingWriter(): Promise<void> {
  if (!writerWasmInitPromise) {
    writerWasmInitPromise = (async () => {
      const wasmPath = require.resolve('zxing-wasm/writer/zxing_writer.wasm');
      const wasmBuffer = await fs.readFile(wasmPath);
      const wasmBinary = wasmBuffer.buffer.slice(
        wasmBuffer.byteOffset,
        wasmBuffer.byteOffset + wasmBuffer.byteLength,
      );
      await prepareZXingModule({
        overrides: {
          wasmBinary,
          locateFile: (file: string) =>
            file.endsWith('.wasm') ? wasmPath : file,
        },
        fireImmediately: true,
      });
    })().catch((err: unknown) => {
      writerWasmInitPromise = null;
      throw err;
    });
  }
  return writerWasmInitPromise;
}

@Injectable()
export class BarcodeWriterService {
  /**
   * Generates a crisp white-backed QR code PNG buffer 100% offline using local zxing_writer.wasm.
   */
  async generateQrPng(payload: string, scale = 8): Promise<Buffer> {
    await ensureOfflineZXingWriter();
    const res = await writeBarcode(payload, {
      format: 'QRCode',
      scale,
      addQuietZones: true,
    });
    if (!res.image) {
      throw new Error(`Failed to generate QR PNG for "${payload}"`);
    }
    const pngBytes = Buffer.from(await res.image.arrayBuffer());
    return sharp(pngBytes)
      .flatten({ background: '#ffffff' })
      .extend({
        top: 16,
        bottom: 16,
        left: 16,
        right: 16,
        background: '#ffffff',
      })
      .png()
      .toBuffer();
  }

  /**
   * Generates a crisp vector QR SVG string 100% offline for HTML print templates.
   */
  async generateQrSvg(payload: string): Promise<string> {
    await ensureOfflineZXingWriter();
    const res = await writeBarcode(payload, {
      format: 'QRCode',
      scale: 6,
      addQuietZones: true,
    });
    if (!res.svg) {
      throw new Error(`Failed to generate QR SVG for "${payload}"`);
    }
    return res.svg;
  }
}
