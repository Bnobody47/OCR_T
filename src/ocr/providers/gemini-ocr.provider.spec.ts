import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import {
  GeminiOcrProvider,
  type GeminiLikeClient,
} from './gemini-ocr.provider.js';

function makeConfig(overrides: Partial<EnvConfig> = {}) {
  const values: Record<string, unknown> = {
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_MODEL: 'gemini-2.5-flash',
    ...overrides,
  };
  return {
    get: vi.fn((key: keyof EnvConfig) => values[key]),
  } as unknown as ConfigService<EnvConfig, true>;
}

describe('GeminiOcrProvider', () => {
  it('parses valid structured JSON and maps usage metadata', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: JSON.stringify({
        text: 'ሰላም | 10 pcs',
        kind: 'mixed',
        languages: ['am', 'en'],
        legibility: 'clear',
      }),
      usageMetadata: {
        promptTokenCount: 250,
        candidatesTokenCount: 40,
        totalTokenCount: 290,
      },
    });
    const client: GeminiLikeClient = { models: { generateContent } };
    const provider = new GeminiOcrProvider(makeConfig(), client);

    const result = await provider.transcribe({
      image: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
      languageHints: ['am', 'en'],
      pageNumber: 1,
    });

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('ሰላም | 10 pcs');
    expect(result.kind).toBe('mixed');
    expect(result.languages).toEqual(['am', 'en']);
    expect(result.legibility).toBe('clear');
    expect(result.usage).toEqual({
      inputTokens: 250,
      outputTokens: 40,
      totalTokens: 290,
    });
  });

  it('retries once with validation error appended when first output is invalid', async () => {
    const generateContent = vi
      .fn()
      .mockResolvedValueOnce({
        text: JSON.stringify({
          text: 'hello',
          kind: 'invalid_kind',
          languages: ['en'],
          legibility: 'clear',
        }),
      })
      .mockResolvedValueOnce({
        text: JSON.stringify({
          text: 'hello',
          kind: 'printed',
          languages: ['en'],
          legibility: 'clear',
        }),
      });

    const provider = new GeminiOcrProvider(makeConfig(), {
      models: { generateContent },
    });

    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['en'],
    });

    expect(generateContent).toHaveBeenCalledTimes(2);
    const secondCallArg = generateContent.mock.calls[1][0] as {
      contents: [unknown, string];
    };
    expect(secondCallArg.contents[1]).toContain('Zod validation failed');
    expect(result.kind).toBe('printed');
  });

  it('throws after second invalid response', async () => {
    const generateContent = vi.fn().mockResolvedValue({
      text: '{not valid json',
    });
    const provider = new GeminiOcrProvider(makeConfig(), {
      models: { generateContent },
    });

    await expect(
      provider.transcribe({
        image: Buffer.from([1, 2, 3]),
        mimeType: 'image/png',
        languageHints: ['am'],
      }),
    ).rejects.toThrow('Gemini transcription failed validation after retry');
    expect(generateContent).toHaveBeenCalledTimes(2);
  });

  it('throws when GEMINI_API_KEY is missing and no mock client is injected', async () => {
    const provider = new GeminiOcrProvider(makeConfig({ GEMINI_API_KEY: '' }));

    await expect(
      provider.transcribe({
        image: Buffer.from([1, 2, 3]),
        mimeType: 'image/png',
        languageHints: ['am'],
      }),
    ).rejects.toThrow('GEMINI_API_KEY is not configured');
  });
});
