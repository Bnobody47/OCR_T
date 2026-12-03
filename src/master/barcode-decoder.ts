import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import sharp from 'sharp';
import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';

export interface DecodedBarcode {
  format: string;
  text: string;
  bytesLength: number;
}

const require = createRequire(import.meta.url);

let wasmInitPromise: Promise<void> | null = null;

async function ensureOfflineZXingReader(): Promise<void> {
  if (!wasmInitPromise) {
    wasmInitPromise = (async () => {
      const wasmPath = require.resolve('zxing-wasm/reader/zxing_reader.wasm');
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
      wasmInitPromise = null;
      throw err;
    });
  }
  return wasmInitPromise;
}

const READER_OPTIONS = {
  tryHarder: true,
  tryRotate: true,
  tryInvert: true,
  tryDownscale: true,
  maxNumberOfSymbols: 10,
} as const;

@Injectable()
export class BarcodeDecoderService {
  private readonly logger = new Logger(BarcodeDecoderService.name);

  private extractValidBarcodes(
    results: Awaited<ReturnType<typeof readBarcodes>>,
  ): DecodedBarcode[] {
    const seen = new Set<string>();
    const decoded: DecodedBarcode[] = [];
    for (const r of results) {
      if (!r.isValid) continue;
      const text = (r.text ?? '').trim();
      if (!text) continue;
      const dedupKey = `${r.format}::${text}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      decoded.push({
        format: String(r.format),
        text,
        bytesLength: r.bytes?.byteLength ?? text.length,
      });
    }
    return decoded;
  }

  /**
   * Decodes QR codes and 1D barcodes from an image buffer 100% offline using
   * the local zxing_reader.wasm bundled in node_modules (zero network calls).
   * Falls back to a contrast-normalized grayscale pass if the first pass finds nothing.
   * Non-image or corrupt buffers safely return an empty list.
   */
  async decodeBuffer(buffer: Buffer | Uint8Array): Promise<DecodedBarcode[]> {
    if (!buffer || buffer.byteLength === 0) return [];

    try {
      await ensureOfflineZXingReader();
      const pngBuffer = await sharp(buffer).rotate().png().toBuffer();
      const firstPass = this.extractValidBarcodes(
        await readBarcodes(new Uint8Array(pngBuffer), READER_OPTIONS),
      );
      if (firstPass.length > 0) {
        return firstPass;
      }

      // Pass 2: contrast-normalized sharpened grayscale recovers low-contrast phone photos
      const enhancedBuffer = await sharp(buffer)
        .rotate()
        .grayscale()
        .normalize({ lower: 2, upper: 98 })
        .sharpen({ sigma: 0.7 })
        .png()
        .toBuffer();
      return this.extractValidBarcodes(
        await readBarcodes(new Uint8Array(enhancedBuffer), READER_OPTIONS),
      );
    } catch (error) {
      this.logger.debug(
        `Offline barcode scan skipped/empty: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
  }
}
