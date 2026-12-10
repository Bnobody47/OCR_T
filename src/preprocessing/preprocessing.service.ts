import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { EnvConfig } from '../config/env.schema.js';
import { cleanNotebookPage } from './notebook-cleaner.js';

export type PreprocessingProfile = 'mild' | 'strong';
export type PreprocessingMode = 'standard' | 'notebook_clean';

export interface PreprocessedPageImage {
  buffer: Buffer;
  mimeType: 'image/png';
  width: number;
  height: number;
  sourceWidth?: number;
  sourceHeight?: number;
  profile: PreprocessingProfile;
}

function toMinChannelGrayscale(rawRgb: Buffer, pixelCount: number): Buffer {
  const minGray = Buffer.allocUnsafe(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const offset = i * 3;
    minGray[i] = Math.min(
      rawRgb[offset],
      rawRgb[offset + 1],
      rawRgb[offset + 2],
    );
  }
  return minGray;
}

function estimateBrightPaperLevel(minGray: Buffer, pixelCount: number): number {
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(pixelCount / 20000));
  let count = 0;
  for (let i = 0; i < pixelCount; i += step) {
    hist[minGray[i]]++;
    count++;
  }
  const target = Math.floor(count * 0.8);
  let seen = 0;
  for (let v = 0; v < 256; v++) {
    seen += hist[v];
    if (seen >= target) return v;
  }
  return 240;
}

function flattenIllumination(
  minGray: Buffer,
  background: Buffer,
  pixelCount: number,
  paperFloor: number,
): Buffer {
  const out = Buffer.allocUnsafe(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const fg = minGray[i];
    const bg = Math.max(40, paperFloor, background[i]);
    const ratio = fg / bg;
    if (ratio >= 0.9) {
      out[i] = 255;
    } else if (ratio <= 0.4) {
      out[i] = 0;
    } else {
      out[i] = Math.round(((ratio - 0.4) / 0.5) * 255);
    }
  }
  return out;
}

@Injectable()
export class PreprocessingService {
  private readonly maxDim: number;

  constructor(config: ConfigService<EnvConfig, true>) {
    this.maxDim = config.get('IMAGE_MAX_DIM', { infer: true });
  }

  async preprocess(
    sourceBuffer: Buffer,
    profile: PreprocessingProfile,
    mode: PreprocessingMode = 'standard',
  ): Promise<PreprocessedPageImage> {
    if (mode === 'notebook_clean') {
      const cleaned = await cleanNotebookPage(sourceBuffer);
      return {
        buffer: cleaned.buffer,
        mimeType: 'image/png',
        width: cleaned.width,
        height: cleaned.height,
        sourceWidth: cleaned.sourceWidth,
        sourceHeight: cleaned.sourceHeight,
        profile,
      };
    }
    if (profile === 'mild') {
      return this.runMild(sourceBuffer);
    }
    return this.runStrong(sourceBuffer);
  }

  private async runMild(sourceBuffer: Buffer): Promise<PreprocessedPageImage> {
    const oriented = sharp(sourceBuffer).rotate();
    const meta = await oriented.metadata();
    const longest = Math.max(meta.width ?? 0, meta.height ?? 0);
    const minReadableDim = Math.min(this.maxDim, 1400);

    let pipeline = oriented;
    if (longest > this.maxDim) {
      pipeline = pipeline.resize({
        width: this.maxDim,
        height: this.maxDim,
        fit: 'inside',
        withoutEnlargement: true,
      });
    } else if (longest > 0 && longest < minReadableDim) {
      const targetLongest = Math.min(minReadableDim, longest * 3);
      pipeline = pipeline.resize({
        width: targetLongest,
        height: targetLongest,
        fit: 'inside',
        kernel: sharp.kernel.lanczos3,
      });
    }

    const { data, info } = await pipeline
      .normalize({ lower: 1, upper: 99 })
      .sharpen({ sigma: 0.6 })
      .png()
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      mimeType: 'image/png',
      width: info.width,
      height: info.height,
      sourceWidth: meta.width ?? info.width,
      sourceHeight: meta.height ?? info.height,
      profile: 'mild',
    };
  }

  private async runStrong(
    sourceBuffer: Buffer,
  ): Promise<PreprocessedPageImage> {
    const oriented = sharp(sourceBuffer).rotate();
    const meta = await oriented.metadata();
    const width = meta.width ?? 0;
    const height = meta.height ?? 0;
    const longest = Math.max(width, height);
    const strongTargetDim = Math.max(this.maxDim, 2600);

    let resized = oriented;
    if (longest > 0 && longest < 2400) {
      const scale = Math.min(3, Math.ceil(2400 / longest));
      resized = oriented.resize({
        width: width * scale,
        height: height * scale,
        fit: 'inside',
        kernel: sharp.kernel.lanczos3,
      });
    } else if (longest > strongTargetDim) {
      resized = oriented.resize({
        width: strongTargetDim,
        height: strongTargetDim,
        fit: 'inside',
      });
    }

    const { data: rawRgb, info: rawInfo } = await resized
      .flatten({ background: { r: 255, g: 255, b: 255 } })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });

    const pixelCount = rawInfo.width * rawInfo.height;
    const minGray = toMinChannelGrayscale(rawRgb, pixelCount);
    const paperRef = estimateBrightPaperLevel(minGray, pixelCount);

    const dsW = Math.max(32, Math.round(rawInfo.width / 4));
    const dsH = Math.max(32, Math.round(rawInfo.height / 4));
    const background = await sharp(minGray, {
      raw: { width: rawInfo.width, height: rawInfo.height, channels: 1 },
    })
      .toColourspace('b-w')
      .resize(dsW, dsH, { fit: 'fill' })
      .blur(16)
      .resize(rawInfo.width, rawInfo.height, { fit: 'fill' })
      .raw()
      .toBuffer();

    const flattened = flattenIllumination(
      minGray,
      background,
      pixelCount,
      Math.round(paperRef * 0.65),
    );

    // Keep clean grayscale; only apply median denoising on small/upscaled inputs so
    // native high-res (>= 1400px) printed headers, punctuation, and QR corners stay sharp.
    let pipeline = sharp(flattened, {
      raw: { width: rawInfo.width, height: rawInfo.height, channels: 1 },
    }).toColourspace('b-w');
    if (longest > 0 && longest < 1400) {
      pipeline = pipeline.median(3);
    }

    const { data, info } = await pipeline
      .sharpen({ sigma: 0.6 })
      .toColourspace('b-w')
      .png()
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      mimeType: 'image/png',
      width: info.width,
      height: info.height,
      sourceWidth: width || info.width,
      sourceHeight: height || info.height,
      profile: 'strong',
    };
  }
}
