import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import type { EnvConfig } from '../config/env.schema.js';

export type PreprocessingProfile = 'mild' | 'strong';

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

function flattenIllumination(
  minGray: Buffer,
  background: Buffer,
  pixelCount: number,
): Buffer {
  const out = Buffer.allocUnsafe(pixelCount);
  for (let i = 0; i < pixelCount; i++) {
    const fg = minGray[i];
    const bg = Math.max(30, background[i]);
    out[i] = Math.min(255, Math.round((fg / bg) * 245));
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
  ): Promise<PreprocessedPageImage> {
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

    const background = await sharp(minGray, {
      raw: { width: rawInfo.width, height: rawInfo.height, channels: 1 },
    })
      .blur(25)
      .raw()
      .toBuffer();

    const flattened = flattenIllumination(minGray, background, pixelCount);

    // Keep clean grayscale; only apply median denoising on small/upscaled inputs so
    // native high-res (>= 1400px) printed headers, punctuation, and QR corners stay sharp.
    let pipeline = sharp(flattened, {
      raw: { width: rawInfo.width, height: rawInfo.height, channels: 1 },
    });
    if (longest > 0 && longest < 1400) {
      pipeline = pipeline.median(3);
    }

    const { data, info } = await pipeline
      .normalize({ lower: 2, upper: 98 })
      .sharpen({ sigma: 0.8 })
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
