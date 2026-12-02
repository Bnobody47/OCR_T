import type { ConfigService } from '@nestjs/config';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import {
  OpenAiOcrProvider,
  type OpenAiLikeClient,
} from './openai-ocr.provider.js';

function makeConfig(overrides: Partial<EnvConfig> = {}) {
  const values: Record<string, unknown> = {
    OPENAI_API_KEY: 'sk-test-key',
    OPENAI_BASE_URL: 'https://api.openai.com/v1',
    OPENAI_MODEL: 'gpt-5.4',
    ...overrides,
  };
  return {
    get: vi.fn((key: keyof EnvConfig) => values[key]),
  } as unknown as ConfigService<EnvConfig, true>;
}

describe('OpenAiOcrProvider', () => {
  it('parses valid JSON (including fenced JSON) and maps token usage', async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [
        {
          message: {
            content:
              '```json\n{"text":"የእጅ ጽሑፍ ሰላም","kind":"handwritten","languages":["am"],"legibility":"clear"}\n```',
          },
        },
      ],
      usage: {
        prompt_tokens: 410,
        completion_tokens: 45,
        total_tokens: 455,
      },
    });
    const client: OpenAiLikeClient = { chat: { completions: { create } } };
    const provider = new OpenAiOcrProvider(makeConfig(), client);

    const result = await provider.transcribe({
      image: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
      mimeType: 'image/png',
      languageHints: ['am'],
      pageNumber: 1,
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('የእጅ ጽሑፍ ሰላም');
    expect(result.kind).toBe('handwritten');
    expect(result.languages).toEqual(['am']);
    expect(result.usage).toEqual({
      inputTokens: 410,
      outputTokens: 45,
      totalTokens: 455,
    });
  });

  it('retries once when first output fails schema validation', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [{ message: { content: 'not json at all' } }],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                text: 'Handwritten letter',
                kind: 'handwritten',
                languages: ['en'],
                legibility: 'uncertain',
              }),
            },
          },
        ],
      });

    const provider = new OpenAiOcrProvider(makeConfig(), {
      chat: { completions: { create } },
    });

    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['en'],
    });

    expect(create).toHaveBeenCalledTimes(2);
    expect(result.kind).toBe('handwritten');
    expect(result.legibility).toBe('uncertain');
  });

  it('falls back gracefully if proxy rejects response_format', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('400 unsupported response_format'))
      .mockResolvedValueOnce({
        choices: [
          {
            message: {
              content: JSON.stringify({
                text: 'Ok',
                kind: 'printed',
                languages: ['en'],
                legibility: 'clear',
              }),
            },
          },
        ],
      });

    const provider = new OpenAiOcrProvider(makeConfig(), {
      chat: { completions: { create } },
    });

    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['en'],
    });

    expect(create).toHaveBeenCalledTimes(2);
    expect(result.text).toBe('Ok');
  });

  it('uses max_completion_tokens and detail:high on gpt-5 models without sampling params', async () => {
    const create = vi.fn().mockResolvedValue({
      choices: [
        {
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              text: 'አማርኛ',
              kind: 'handwritten',
              languages: ['am'],
              legibility: 'clear',
            }),
          },
        },
      ],
    });

    const provider = new OpenAiOcrProvider(makeConfig(), {
      chat: { completions: { create } },
    });

    await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['am'],
    });

    const body = create.mock.calls[0]?.[0] as {
      model: string;
      max_completion_tokens?: number;
      max_tokens?: number;
      temperature?: number;
      frequency_penalty?: number;
      messages: Array<{
        role: string;
        content: Array<{ type: string; image_url?: { detail?: string } }>;
      }>;
    };
    expect(body.model).toBe('gpt-5.4');
    expect(body.max_completion_tokens).toBe(3000);
    expect(body.max_tokens).toBeUndefined();
    expect(body.temperature).toBeUndefined();
    expect(body.frequency_penalty).toBeUndefined();
    expect(body.messages[1]?.content[1]?.image_url?.detail).toBe('high');
  });

  it('retries legacy gpt-4 models with frequency_penalty when output is truncated at token limit', async () => {
    const create = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'length',
            message: { content: '{"text":"truncated string' },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                text: 'Clean transcription [?]',
                kind: 'handwritten',
                languages: ['am'],
                legibility: 'uncertain',
              }),
            },
          },
        ],
      });

    const provider = new OpenAiOcrProvider(
      makeConfig({ OPENAI_MODEL: 'gpt-4o' }),
      {
        chat: { completions: { create } },
      },
    );

    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['am'],
    });

    expect(create).toHaveBeenCalledTimes(2);
    const firstCall = create.mock.calls[0]?.[0] as {
      frequency_penalty?: number;
      temperature?: number;
      response_format: { type: string };
    };
    const secondCall = create.mock.calls[1]?.[0] as {
      frequency_penalty?: number;
      temperature?: number;
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(firstCall.response_format.type).toBe('json_schema');
    expect(firstCall.frequency_penalty).toBeUndefined();
    expect(firstCall.temperature).toBe(0);
    expect(secondCall.frequency_penalty).toBe(0.25);
    expect(secondCall.temperature).toBe(0.2);
    expect(JSON.stringify(secondCall.messages[1]?.content)).toContain(
      'without repeating lines or phrases',
    );
    expect(result.text).toBe('Clean transcription [?]');
  });

  it('falls back from json_schema -> json_object -> plain when rejected', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(new Error('400 unsupported json_schema'))
      .mockRejectedValueOnce(new Error('400 unsupported json_object'))
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                text: 'Plain fallback ok',
                kind: 'printed',
                languages: ['en'],
                legibility: 'clear',
              }),
            },
          },
        ],
      });

    const provider = new OpenAiOcrProvider(makeConfig(), {
      chat: { completions: { create } },
    });

    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['en'],
    });

    expect(create).toHaveBeenCalledTimes(3);
    const callFormat = (index: number) =>
      (
        create.mock.calls[index]?.[0] as
          { response_format?: { type: string } } | undefined
      )?.response_format;
    expect(callFormat(0)?.type).toBe('json_schema');
    expect(callFormat(1)?.type).toBe('json_object');
    expect(callFormat(2)).toBeUndefined();
    expect(result.text).toBe('Plain fallback ok');
  });

  it('throws when OPENAI_API_KEY is missing', async () => {
    const provider = new OpenAiOcrProvider(makeConfig({ OPENAI_API_KEY: '' }));
    await expect(
      provider.transcribe({
        image: Buffer.from([1, 2, 3]),
        mimeType: 'image/png',
        languageHints: ['am'],
      }),
    ).rejects.toThrow('OPENAI_API_KEY is not configured');
  });
});
