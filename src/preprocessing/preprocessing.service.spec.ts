import type { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../config/env.schema.js';
import { PreprocessingService } from './preprocessing.service.js';

describe('PreprocessingService', () => {
  const config = {
    get: vi.fn().mockReturnValue(2000),
  } as unknown as ConfigService<EnvConfig, true>;

  const service = new PreprocessingService(config);

  it('applies mild preprocessing without modifying original buffer and respects max dim', async () => {
    const original = await sharp({
      create: {
        width: 3000,
        height: 1500,
        channels: 3,
        background: { r: 220, g: 210, b: 200 },
      },
    })
      .jpeg()
      .toBuffer();

    const snapshot = Buffer.from(original);
    const result = await service.preprocess(original, 'mild');

    expect(original.equals(snapshot)).toBe(true);
    expect(result.mimeType).toBe('image/png');
    expect(result.width).toBe(2000);
    expect(result.height).toBe(1000);
  });

  it('upscales small low-resolution images in mild profile without binarization', async () => {
    const small = await sharp({
      create: {
        width: 450,
        height: 500,
        channels: 3,
        background: { r: 235, g: 235, b: 235 },
      },
    })
      .jpeg()
      .toBuffer();

    const result = await service.preprocess(small, 'mild');
    expect(result.profile).toBe('mild');
    expect(result.mimeType).toBe('image/png');
    expect(result.height).toBe(1400);
    expect(result.width).toBe(1260);
  });

  it('applies strong preprocessing with upscaling, blue-ink preservation, and grayscale output', async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="300">
      <rect width="100%" height="100%" fill="#e2e2e2"/>
      <rect x="120" y="100" width="160" height="80" fill="#2555d8"/>
    </svg>`;
    const smallImg = await sharp(Buffer.from(svg)).png().toBuffer();

    const result = await service.preprocess(smallImg, 'strong');
    const meta = await sharp(result.buffer).metadata();
    const { data, info } = await sharp(result.buffer)
      .raw()
      .toBuffer({ resolveWithObject: true });

    expect(result.profile).toBe('strong');
    expect(result.width).toBe(1200);
    expect(result.sourceWidth).toBe(400);
    expect(result.sourceHeight).toBe(300);
    expect(meta.channels).toBeLessThanOrEqual(2);

    // Center of blue rectangle should stay dark (< 80), while background stays bright (> 200)
    const centerIdx =
      (Math.floor(info.height / 2) * info.width + Math.floor(info.width / 2)) *
      info.channels;
    const cornerIdx = 5 * info.width * info.channels + 5 * info.channels;
    expect(data[centerIdx]).toBeLessThan(80);
    expect(data[cornerIdx]).toBeGreaterThan(200);
  });
});
