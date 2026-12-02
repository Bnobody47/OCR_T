import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';
import sharp from 'sharp';
import type { EnvConfig } from '../../config/env.schema.js';
import type {
  OcrCapabilities,
  OcrProvider,
  TranscribeInput,
  TranscribeResult,
} from '../ocr-provider.interface.js';
import { loadPrompt } from '../prompts/prompt-loader.js';
import { parseVlmTranscribeJson } from '../vlm-output.schema.js';

export const OPENAI_CLIENT = Symbol('OPENAI_CLIENT');

const OCR_TRANSCRIPTION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    text: { type: 'string' },
    kind: {
      type: 'string',
      enum: ['printed', 'handwritten', 'mixed', 'unknown'],
    },
    languages: { type: 'array', items: { type: 'string' } },
    legibility: {
      type: 'string',
      enum: ['clear', 'uncertain', 'illegible'],
    },
  },
  required: ['text', 'kind', 'languages', 'legibility'],
} as const;

export interface OpenAiLikeClient {
  chat: {
    completions: {
      create(params: unknown): Promise<{
        choices: Array<{
          finish_reason?: string | null;
          message: {
            content?: string | null;
          };
        }>;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      }>;
    };
  };
}

const COMPACT_JSON_CONTRACT =
  'Respond ONLY with a valid JSON object matching: {"text":"<verbatim transcription>","kind":"printed|handwritten|mixed|unknown","languages":["am","en"],"legibility":"clear|uncertain|illegible"}.';

@Injectable()
export class OpenAiOcrProvider implements OcrProvider {
  readonly name = 'openai';
  readonly capabilities: OcrCapabilities = {
    handwriting: true,
    ethiopic: true,
    structuredOutput: true,
    boxes: false,
  };

  private readonly injectedClient?: OpenAiLikeClient;

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    @Optional()
    @Inject(OPENAI_CLIENT)
    client?: OpenAiLikeClient,
  ) {
    this.injectedClient = client;
  }

  private getClient(): OpenAiLikeClient {
    if (this.injectedClient) {
      return this.injectedClient;
    }
    const apiKey = this.config.get('OPENAI_API_KEY', { infer: true });
    if (!apiKey) {
      throw new Error(
        'OPENAI_API_KEY is not configured; set it in .env to use OpenAiOcrProvider',
      );
    }
    const baseURL = this.config.get('OPENAI_BASE_URL', { infer: true });
    return new OpenAI({
      apiKey,
      baseURL,
    }) as unknown as OpenAiLikeClient;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const started = Date.now();
    const client = this.getClient();
    const model = this.config.get('OPENAI_MODEL', { infer: true });
    const baseURL = this.config.get('OPENAI_BASE_URL', { infer: true });
    const systemPrompt = `${await loadPrompt('transcribe.v1.md')}\n\n${COMPACT_JSON_CONTRACT}`;

    const hints =
      input.languageHints.length > 0 ? input.languageHints.join(',') : 'am,en';
    const baseUserPrompt = `Transcribe page ${input.pageNumber ?? 1}. Language hints: ${hints}. Return JSON only.`;

    const { payloadBuffer, mimeType } = await this.compactImageForTokens(
      input.image,
      input.mimeType,
    );
    const dataUrl = `data:${mimeType};base64,${payloadBuffer.toString('base64')}`;

    let promptText = baseUserPrompt;
    let lastErrorMessage = 'Unknown validation error';

    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await this.createCompletionWithFallback(
        client,
        model,
        systemPrompt,
        promptText,
        dataUrl,
        attempt,
      );

      const firstChoice = response.choices?.[0];
      const rawText = firstChoice?.message?.content ?? '';
      const validation = parseVlmTranscribeJson(rawText);
      if (validation.success) {
        const latencyMs = Math.max(1, Date.now() - started);
        return {
          text: validation.data.text,
          kind: validation.data.kind,
          languages: validation.data.languages,
          legibility: validation.data.legibility,
          raw: {
            provider: 'openai',
            model,
            baseURL,
            attempt,
          },
          usage: response.usage
            ? {
                inputTokens: response.usage.prompt_tokens,
                outputTokens: response.usage.completion_tokens,
                totalTokens: response.usage.total_tokens,
              }
            : undefined,
          latencyMs,
        };
      }

      const truncated = firstChoice?.finish_reason === 'length';
      lastErrorMessage = truncated
        ? `Response truncated at max_tokens (${validation.error})`
        : validation.error;

      if (attempt === 1) {
        promptText = truncated
          ? `${baseUserPrompt}\nPrevious output was truncated at the token limit (${validation.error}). Transcribe each line once from top to bottom without repeating lines or phrases, mark unreadable spans once with [?], and return complete valid JSON.`
          : `${baseUserPrompt}\nPrevious output failed validation (${lastErrorMessage}). Return ONLY valid JSON.`;
      }
    }

    throw new Error(
      `OpenAI-compatible transcription failed validation after retry: ${lastErrorMessage}`,
    );
  }

  private async compactImageForTokens(
    image: Buffer,
    mimeType: string,
  ): Promise<{ payloadBuffer: Buffer; mimeType: string }> {
    // Keep lossless PNGs up to 1.5 MB so fine Ethiopic pen/pencil strokes stay crisp.
    if (image.length <= 1500 * 1024) {
      return { payloadBuffer: image, mimeType };
    }
    try {
      const jpeg = await sharp(image)
        .jpeg({ quality: 90, mozjpeg: true })
        .toBuffer();
      if (jpeg.length < image.length) {
        return { payloadBuffer: jpeg, mimeType: 'image/jpeg' };
      }
    } catch {
      // Keep original buffer if input is synthetic/non-image in unit tests
    }
    return { payloadBuffer: image, mimeType };
  }

  private isReasoningOrGpt5Model(model: string): boolean {
    return /^(o1|o3|o4|gpt-5)/i.test(model.trim());
  }

  private async createCompletionWithFallback(
    client: OpenAiLikeClient,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    imageUrl: string,
    attempt: number,
  ) {
    type ResponseFormatMode = 'json_schema' | 'json_object' | 'none';
    const isModernGpt5 = this.isReasoningOrGpt5Model(model);

    const buildBody = (mode: ResponseFormatMode) => {
      const responseFormat =
        mode === 'json_schema'
          ? {
              response_format: {
                type: 'json_schema',
                json_schema: {
                  name: 'ocr_transcription',
                  strict: true,
                  schema: OCR_TRANSCRIPTION_JSON_SCHEMA,
                },
              },
            }
          : mode === 'json_object'
            ? { response_format: { type: 'json_object' } }
            : {};

      // Only apply frequency_penalty on retry for legacy GPT-4 models so
      // attempt 1 never distorts Ethiopic subwords unless a loop happened.
      const samplingAndLimit = isModernGpt5
        ? { max_completion_tokens: 3000 }
        : {
            temperature: attempt === 1 ? 0 : 0.2,
            max_tokens: 2500,
            ...(attempt > 1 ? { frequency_penalty: 0.25 } : {}),
          };

      return {
        model,
        ...samplingAndLimit,
        ...responseFormat,
        messages: [
          { role: 'system', content: systemPrompt },
          {
            role: 'user',
            content: [
              { type: 'text', text: userPrompt },
              {
                type: 'image_url',
                image_url: { url: imageUrl, detail: 'high' },
              },
            ],
          },
        ],
      };
    };

    const isResponseFormatRejection = (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      return (
        msg.includes('response_format') ||
        msg.includes('json_schema') ||
        msg.includes('json_object') ||
        msg.includes('400')
      );
    };

    try {
      return await this.callWithTransientRetry(
        client,
        buildBody('json_schema'),
      );
    } catch (err) {
      if (!isResponseFormatRejection(err)) {
        throw err;
      }
      try {
        return await this.callWithTransientRetry(
          client,
          buildBody('json_object'),
        );
      } catch (err2) {
        if (!isResponseFormatRejection(err2)) {
          throw err2;
        }
        return this.callWithTransientRetry(client, buildBody('none'));
      }
    }
  }

  private async callWithTransientRetry(
    client: OpenAiLikeClient,
    params: unknown,
  ) {
    const delaysMs = [1000, 2500];
    for (let i = 0; ; i++) {
      try {
        return await client.chat.completions.create(params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransient =
          msg.includes('429') ||
          msg.includes('503') ||
          msg.includes('502') ||
          msg.includes('rate limit') ||
          msg.includes('UNAVAILABLE');
        if (!isTransient || i >= delaysMs.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delaysMs[i]));
      }
    }
  }
}
