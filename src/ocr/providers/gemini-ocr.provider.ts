import { GoogleGenAI, Type } from '@google/genai';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../../config/env.schema.js';
import type {
  OcrCapabilities,
  OcrProvider,
  TranscribeInput,
  TranscribeResult,
} from '../ocr-provider.interface.js';
import { loadPrompt } from '../prompts/prompt-loader.js';
import { parseVlmTranscribeJson } from '../vlm-output.schema.js';

export const GEMINI_AI_CLIENT = Symbol('GEMINI_AI_CLIENT');

export interface GeminiLikeClient {
  models: {
    generateContent(params: unknown): Promise<{
      text?: string;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    }>;
  };
}

const transcribeResponseSchema = {
  type: Type.OBJECT,
  properties: {
    text: {
      type: Type.STRING,
      description: 'Verbatim transcription in reading order preserving lines.',
    },
    kind: {
      type: Type.STRING,
      enum: ['printed', 'handwritten', 'mixed', 'unknown'],
      description: 'Predominant text production style on this page.',
    },
    languages: {
      type: Type.ARRAY,
      items: { type: Type.STRING },
      description: 'Detected ISO-639-1 language codes, e.g. am, en.',
    },
    legibility: {
      type: Type.STRING,
      enum: ['clear', 'uncertain', 'illegible'],
      description: 'Overall legibility assessment for the page.',
    },
  },
  required: ['text', 'kind', 'languages', 'legibility'],
};

@Injectable()
export class GeminiOcrProvider implements OcrProvider {
  readonly name = 'gemini';
  readonly capabilities: OcrCapabilities = {
    handwriting: true,
    ethiopic: true,
    structuredOutput: true,
    boxes: false,
  };

  private readonly injectedClient?: GeminiLikeClient;

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    @Optional()
    @Inject(GEMINI_AI_CLIENT)
    client?: GeminiLikeClient,
  ) {
    this.injectedClient = client;
  }

  private getClient(): GeminiLikeClient {
    if (this.injectedClient) {
      return this.injectedClient;
    }
    const apiKey = this.config.get('GEMINI_API_KEY', { infer: true });
    if (!apiKey) {
      throw new Error(
        'GEMINI_API_KEY is not configured; set it in .env to use GeminiProvider',
      );
    }
    return new GoogleGenAI({ apiKey }) as unknown as GeminiLikeClient;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const started = Date.now();
    const client = this.getClient();
    const model = this.config.get('GEMINI_MODEL', { infer: true });
    const systemInstruction = await loadPrompt('transcribe.v1.md');
    const hintsText =
      input.languageHints.length > 0
        ? input.languageHints.join(', ')
        : 'am, en';
    const basePrompt = `Transcribe this page (page ${input.pageNumber ?? 1}). Expected language hints: ${hintsText}.`;

    const base64Image = input.image.toString('base64');
    let lastErrorMessage = 'Unknown validation error';
    let promptText = basePrompt;

    for (let attempt = 1; attempt <= 2; attempt++) {
      const response = await this.callWithTransientRetry(client, {
        model,
        contents: [
          {
            inlineData: {
              mimeType: input.mimeType,
              data: base64Image,
            },
          },
          promptText,
        ],
        config: {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: transcribeResponseSchema,
          temperature: 0,
        },
      });

      const rawText = response.text ?? '';
      const validation = parseVlmTranscribeJson(rawText);
      if (validation.success) {
        const latencyMs = Math.max(1, Date.now() - started);
        const usageMeta = response.usageMetadata;
        return {
          text: validation.data.text,
          kind: validation.data.kind,
          languages: validation.data.languages,
          legibility: validation.data.legibility,
          raw: {
            model,
            attempt,
            usageMetadata: usageMeta ?? null,
          },
          usage: usageMeta
            ? {
                inputTokens: usageMeta.promptTokenCount,
                outputTokens: usageMeta.candidatesTokenCount,
                totalTokens: usageMeta.totalTokenCount,
              }
            : undefined,
          latencyMs,
        };
      }

      lastErrorMessage = validation.error;
      if (attempt === 1) {
        promptText = `${basePrompt}\n\nYour previous response failed validation with error: ${lastErrorMessage}\nReturn valid JSON strictly matching the schema.`;
      }
    }

    throw new Error(
      `Gemini transcription failed validation after retry: ${lastErrorMessage}`,
    );
  }

  private async callWithTransientRetry(
    client: GeminiLikeClient,
    params: unknown,
  ) {
    const delaysMs = [1000, 2500];
    for (let i = 0; ; i++) {
      try {
        return await client.models.generateContent(params);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransient =
          msg.includes('"code":503') ||
          msg.includes('"code":429') ||
          msg.includes('UNAVAILABLE') ||
          msg.includes('RESOURCE_EXHAUSTED');
        if (!isTransient || i >= delaysMs.length) {
          throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, delaysMs[i]));
      }
    }
  }
}
