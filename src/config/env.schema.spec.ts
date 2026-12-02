import { describe, expect, it } from 'vitest';
import { envSchema } from './env.schema.js';

describe('envSchema', () => {
  it('parses required fields and applies expected defaults', () => {
    const parsed = envSchema.parse({
      API_KEY: 'secret-key',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/ocr',
    });

    expect(parsed.PORT).toBe(3000);
    expect(parsed.MAX_FILE_SIZE_MB).toBe(20);
    expect(parsed.MAX_PAGES).toBe(20);
    expect(parsed.IMAGE_MAX_DIM).toBe(2000);
    expect(parsed.OCR_PROVIDER).toBe('fake');
    expect(parsed.OCR_ROUTING).toBe('vlm_only');
    expect(parsed.REVIEW_POLICY).toBe('strict');
    expect(parsed.CASCADE_FALLBACK_PROVIDER).toBe('tesseract');
    expect(parsed.CASCADE_MIN_CONFIDENCE).toBe(72);
    expect(parsed.MATCH_THRESHOLD).toBe(85);
    expect(parsed.MATCH_MARGIN).toBe(10);
    expect(parsed.MIN_ANCHORS).toBe(3);
  });

  it('rejects missing API_KEY or invalid REVIEW_POLICY', () => {
    expect(() =>
      envSchema.parse({
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/ocr',
      }),
    ).toThrow();

    expect(() =>
      envSchema.parse({
        API_KEY: 'secret',
        DATABASE_URL: 'postgresql://user:pass@localhost:5432/ocr',
        REVIEW_POLICY: 'unsafe',
      }),
    ).toThrow();
  });
});
