import type { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../config/env.schema.js';
import { PreprocessingService } from '../preprocessing/preprocessing.service.js';
import type { OcrProvider } from './ocr-provider.interface.js';
import { OcrProviderRegistry } from './ocr-provider.registry.js';
import {
  evaluateCascadeAcceptance,
  OcrRouterService,
} from './ocr-router.service.js';

function makeConfig(overrides: Partial<EnvConfig> = {}) {
  const values: Record<string, unknown> = {
    IMAGE_MAX_DIM: 2000,
    OCR_PROVIDER: 'tesseract',
    OCR_ROUTING: 'cascade',
    CASCADE_PRIMARY_PROVIDER: 'tesseract',
    CASCADE_FALLBACK_PROVIDER: 'gemini',
    CASCADE_MIN_CONFIDENCE: 70,
    ...overrides,
  };
  return {
    get: vi.fn((key: keyof EnvConfig) => values[key]),
  } as unknown as ConfigService<EnvConfig, true>;
}

describe('evaluateCascadeAcceptance', () => {
  it('accepts high-confidence printed output matching hints', () => {
    const check = evaluateCascadeAcceptance(
      {
        text: 'Inventory Ref 123',
        kind: 'printed',
        languages: ['en'],
        legibility: 'clear',
        raw: { confidence: 88 },
        latencyMs: 50,
      },
      ['am', 'en'],
      70,
    );
    expect(check.accepted).toBe(true);
    expect(check.confidence).toBe(88);
  });

  it('rejects low confidence or missing Ethiopic script when am hint is requested', () => {
    expect(
      evaluateCascadeAcceptance(
        {
          text: 'garbled text',
          kind: 'printed',
          languages: ['en'],
          legibility: 'uncertain',
          raw: { confidence: 45 },
          latencyMs: 50,
        },
        ['am', 'en'],
        70,
      ).accepted,
    ).toBe(false);

    expect(
      evaluateCascadeAcceptance(
        {
          text: 'Only Latin garbage',
          kind: 'printed',
          languages: ['en'],
          legibility: 'clear',
          raw: { confidence: 85 },
          latencyMs: 50,
        },
        ['am'],
        70,
      ).accepted,
    ).toBe(false);
  });

  it('rejects noisy symbol clutter or mixed-script word corruption even if confidence looks high', () => {
    const noisy = evaluateCascadeAcceptance(
      {
        text: 'Ref ### ||| ~~ == ++ ** << >> 123',
        kind: 'printed',
        languages: ['en'],
        legibility: 'clear',
        raw: { confidence: 82 },
        latencyMs: 30,
      },
      ['en'],
      72,
    );
    expect(noisy.accepted).toBe(false);
    expect(noisy.reason).toContain('NOISY_OCR');

    const mixedWord = evaluateCascadeAcceptance(
      {
        text: 'ኣይaጁም መደbሬ 12mm test',
        kind: 'printed',
        languages: ['am', 'en'],
        legibility: 'clear',
        raw: { confidence: 80 },
        latencyMs: 30,
      },
      ['am', 'en'],
      72,
    );
    expect(mixedWord.accepted).toBe(false);
    expect(mixedWord.reason).toContain('MIXED_SCRIPT_CORRUPTION');
  });
});

describe('OcrRouterService cascade mode', () => {
  it('accepts local primary without calling Gemini fallback when confidence & script pass', async () => {
    const img = await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: { r: 255, g: 255, b: 255 },
      },
    })
      .png()
      .toBuffer();

    const primary: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'ሰላም Invoice 100',
        kind: 'printed',
        languages: ['am', 'en'],
        legibility: 'clear',
        raw: { confidence: 85 },
        latencyMs: 20,
      }),
    };

    const fallbackTranscribe = vi.fn();
    const fallback: OcrProvider = {
      name: 'gemini',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: true,
        boxes: false,
      },
      transcribe: fallbackTranscribe,
    };

    const cfg = makeConfig();
    const registry = new OcrProviderRegistry(
      {
        name: 'fake',
        capabilities: {
          handwriting: true,
          ethiopic: true,
          structuredOutput: false,
          boxes: true,
        },
        transcribe: vi.fn(),
      },
      primary as never,
    );
    registry.register(fallback);
    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );

    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['am', 'en'],
      pageNumber: 1,
    });

    expect(routed.providerName).toBe('tesseract');
    expect(routed.routingDetail.escalated).toBe(false);
    expect(fallbackTranscribe).not.toHaveBeenCalled();
  });

  it('escalates to Gemini fallback with mild preprocessing when primary fails confidence gate', async () => {
    const img = await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const primary: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: '???',
        kind: 'printed',
        languages: ['en'],
        legibility: 'illegible',
        raw: { confidence: 22 },
        latencyMs: 20,
      }),
    };

    const fallback: OcrProvider = {
      name: 'gemini',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: true,
        boxes: false,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'የእጅ ጽሑፍ ሰነድ',
        kind: 'handwritten',
        languages: ['am'],
        legibility: 'clear',
        raw: {},
        latencyMs: 400,
      }),
    };

    const cfg = makeConfig();
    const registry = new OcrProviderRegistry(
      {
        name: 'fake',
        capabilities: {
          handwriting: true,
          ethiopic: true,
          structuredOutput: false,
          boxes: true,
        },
        transcribe: vi.fn(),
      },
      primary as never,
    );
    registry.register(fallback);
    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );

    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['am'],
      pageNumber: 1,
    });

    expect(routed.providerName).toBe('gemini');
    expect(routed.preprocessProfile).toBe('mild');
    expect(routed.routingDetail.escalated).toBe(true);
    expect(routed.flags).toContain('HANDWRITING_DETECTED');
  });

  it('degrades gracefully offline when fallback GEMINI_API_KEY is unset', async () => {
    const img = await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const primary: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'unclear',
        kind: 'printed',
        languages: ['en'],
        legibility: 'uncertain',
        raw: { confidence: 35 },
        latencyMs: 20,
      }),
    };

    const cfg = makeConfig({ CASCADE_FALLBACK_PROVIDER: 'unregistered' });
    const registry = new OcrProviderRegistry(
      {
        name: 'fake',
        capabilities: {
          handwriting: true,
          ethiopic: true,
          structuredOutput: false,
          boxes: true,
        },
        transcribe: vi.fn(),
      },
      primary as never,
    );
    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );

    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['en'],
      pageNumber: 1,
    });

    expect(routed.providerName).toBe('tesseract');
    expect(routed.routingDetail.fallbackUnavailable).toBe(true);
    expect(routed.flags).toContain('LOW_LEGIBILITY');
  });

  it('escalates to OpenAI-compatible fallback when CASCADE_FALLBACK_PROVIDER is openai', async () => {
    const img = await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const primary: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'Ref ### ||| ~~ == **',
        kind: 'printed',
        languages: ['en'],
        legibility: 'clear',
        raw: { confidence: 78 },
        latencyMs: 25,
      }),
    };

    const openaiFallback: OcrProvider = {
      name: 'openai',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: true,
        boxes: false,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'የእጅ ጽሑፍ ደብዳቤ',
        kind: 'handwritten',
        languages: ['am'],
        legibility: 'clear',
        raw: {},
        usage: { inputTokens: 300, outputTokens: 25, totalTokens: 325 },
        latencyMs: 500,
      }),
    };

    const cfg = makeConfig({
      CASCADE_FALLBACK_PROVIDER: 'openai',
    });
    const registry = new OcrProviderRegistry(
      {
        name: 'fake',
        capabilities: {
          handwriting: true,
          ethiopic: true,
          structuredOutput: false,
          boxes: true,
        },
        transcribe: vi.fn(),
      },
      primary as never,
    );
    registry.register(openaiFallback);
    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );

    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['am', 'en'],
      pageNumber: 1,
    });

    expect(routed.providerName).toBe('openai');
    expect(routed.routingDetail.escalated).toBe(true);
    expect(routed.routingDetail.escalationReason).toContain('NOISY_OCR');
    expect(routed.result.usage?.totalTokens).toBe(325);
  });

  it('gracefully falls back to local primary result with AI_FALLBACK_FAILED when fallback errors (e.g. 402 billing)', async () => {
    const img = await sharp({
      create: {
        width: 100,
        height: 60,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();

    const primary: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'partial text',
        kind: 'printed',
        languages: ['en'],
        legibility: 'uncertain',
        raw: { confidence: 40 },
        latencyMs: 20,
      }),
    };

    const openaiFallback: OcrProvider = {
      name: 'openai',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: true,
        boxes: false,
      },
      transcribe: vi
        .fn()
        .mockRejectedValue(
          new Error(
            '402 Billing verification failed. Please check your payment method.',
          ),
        ),
    };

    const cfg = makeConfig({
      CASCADE_FALLBACK_PROVIDER: 'openai',
    });
    const registry = new OcrProviderRegistry(
      {
        name: 'fake',
        capabilities: {
          handwriting: true,
          ethiopic: true,
          structuredOutput: false,
          boxes: true,
        },
        transcribe: vi.fn(),
      },
      primary as never,
    );
    registry.register(openaiFallback);
    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );

    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['en'],
      pageNumber: 1,
    });

    expect(routed.providerName).toBe('tesseract');
    expect(routed.result.text).toBe('partial text');
    expect(routed.routingDetail.escalated).toBe(false);
    expect(routed.routingDetail.fallbackError).toContain(
      '402 Billing verification failed',
    );
    expect(routed.flags).toContain('AI_FALLBACK_FAILED');
    expect(routed.flags).toContain('LOW_LEGIBILITY');
  });

  it('skips cascade escalation cleanly when fallback provider reports isAvailable=false', async () => {
    const tesseract: OcrProvider = {
      name: 'tesseract',
      capabilities: {
        handwriting: false,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'partial text',
        kind: 'printed',
        languages: ['en'],
        legibility: 'uncertain',
        raw: { confidence: 40 },
        latencyMs: 50,
      }),
    };
    const transcribeHtr = vi.fn();
    const unavailableHtr: OcrProvider = {
      name: 'local_htr',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      isAvailable: async () => false,
      transcribe: transcribeHtr,
    };

    const cfg = makeConfig({
      OCR_ROUTING: 'cascade',
      CASCADE_PRIMARY_PROVIDER: 'tesseract',
      CASCADE_FALLBACK_PROVIDER: 'local_htr',
      CASCADE_MIN_CONFIDENCE: 70,
    });

    const fakePrimary: OcrProvider = {
      name: 'fake',
      capabilities: {
        handwriting: true,
        ethiopic: true,
        structuredOutput: false,
        boxes: true,
      },
      transcribe: vi.fn().mockResolvedValue({
        text: 'fake',
        kind: 'printed',
        languages: ['en'],
        legibility: 'clear',
        raw: {},
        latencyMs: 1,
      }),
    };

    const registry = new OcrProviderRegistry(
      fakePrimary as never,
      tesseract as never,
    );
    registry.register(unavailableHtr);

    const router = new OcrRouterService(
      registry,
      new PreprocessingService(cfg),
      cfg,
    );
    const img = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 3,
        background: { r: 220, g: 220, b: 220 },
      },
    })
      .png()
      .toBuffer();
    const routed = await router.routePage({
      originalImageBuffer: img,
      languageHints: ['en'],
      pageNumber: 1,
    });

    expect(transcribeHtr).not.toHaveBeenCalled();
    expect(routed.providerName).toBe('tesseract');
    expect(routed.routingDetail.fallbackUnavailable).toBe(true);
    expect(routed.flags).toContain('LOW_LEGIBILITY');
  });
});
