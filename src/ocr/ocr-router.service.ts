import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../config/env.schema.js';
import {
  PreprocessingService,
  type PreprocessedPageImage,
  type PreprocessingMode,
  type PreprocessingProfile,
} from '../preprocessing/preprocessing.service.js';
import {
  computeGenericPageFlags,
  GENERIC_FLAGS,
  hasEthiopicScript,
  hasLatinScript,
} from './flags.js';
import type {
  OcrProvider,
  TranscribeResult,
} from './ocr-provider.interface.js';
import { OcrProviderRegistry } from './ocr-provider.registry.js';

export type RoutingMode = 'vlm_only' | 'cascade' | 'compare';

export interface RoutePageInput {
  originalImageBuffer: Buffer;
  languageHints: string[];
  pageNumber: number;
  requestedProvider?: string | null;
  routingModeOverride?: RoutingMode;
  notebookClean?: boolean;
}

export interface RoutePageResult {
  result: TranscribeResult;
  providerName: string;
  preprocessProfile: PreprocessingProfile;
  preprocessedImage: PreprocessedPageImage;
  flags: string[];
  routingDetail: {
    mode: RoutingMode;
    primaryProvider: string;
    finalProvider: string;
    escalated: boolean;
    escalationReason?: string;
    fallbackUnavailable?: boolean;
    fallbackError?: string;
    primaryConfidence?: number;
  };
}

const NOISE_SYMBOL_REGEX = /[#~|^`*=+<>\\]/g;

export interface TextQualityStats {
  noiseRatio: number;
  mixedScriptWordRatio: number;
  singleCharWordRatio: number;
  wordCount: number;
}

export function inspectTextQuality(text: string): TextQualityStats {
  const nonWs = text.replace(/\s+/g, '');
  const noiseMatches = nonWs.match(NOISE_SYMBOL_REGEX)?.length ?? 0;
  const noiseRatio = nonWs.length > 0 ? noiseMatches / nonWs.length : 1;

  const tokens = text.trim().split(/\s+/).filter(Boolean);
  let mixedScriptWords = 0;
  let singleCharWords = 0;

  for (const token of tokens) {
    if (hasEthiopicScript(token) && hasLatinScript(token)) {
      mixedScriptWords++;
    }
    if (Array.from(token).length === 1 && !/^\d$/.test(token)) {
      singleCharWords++;
    }
  }

  return {
    noiseRatio,
    mixedScriptWordRatio:
      tokens.length > 0 ? mixedScriptWords / tokens.length : 0,
    singleCharWordRatio:
      tokens.length > 0 ? singleCharWords / tokens.length : 0,
    wordCount: tokens.length,
  };
}

export function evaluateCascadeAcceptance(
  result: TranscribeResult,
  languageHints: string[],
  minConfidence: number,
): { accepted: boolean; reason?: string; confidence?: number } {
  const flags = computeGenericPageFlags(result);
  if (flags.includes(GENERIC_FLAGS.EMPTY_TEXT)) {
    return { accepted: false, reason: 'EMPTY_TEXT' };
  }
  if (flags.includes(GENERIC_FLAGS.HANDWRITING_DETECTED)) {
    return { accepted: false, reason: 'HANDWRITING_DETECTED' };
  }
  if (flags.includes(GENERIC_FLAGS.SCRIPT_MISMATCH)) {
    return { accepted: false, reason: 'SCRIPT_MISMATCH' };
  }

  const rawConfidence = (result.raw as { confidence?: unknown } | undefined)
    ?.confidence;
  const confidence =
    typeof rawConfidence === 'number' ? rawConfidence : undefined;

  if (confidence !== undefined && confidence < minConfidence) {
    return {
      accepted: false,
      reason: `LOW_CONFIDENCE (${confidence.toFixed(1)} < ${minConfidence})`,
      confidence,
    };
  }

  if (flags.includes(GENERIC_FLAGS.LOW_LEGIBILITY)) {
    return { accepted: false, reason: 'LOW_LEGIBILITY', confidence };
  }

  const quality = inspectTextQuality(result.text);
  if (quality.noiseRatio > 0.12) {
    return {
      accepted: false,
      reason: `NOISY_OCR (${(quality.noiseRatio * 100).toFixed(0)}% symbols)`,
      confidence,
    };
  }
  if (quality.wordCount >= 4 && quality.mixedScriptWordRatio > 0.1) {
    return {
      accepted: false,
      reason: `MIXED_SCRIPT_CORRUPTION (${(quality.mixedScriptWordRatio * 100).toFixed(0)}%)`,
      confidence,
    };
  }
  if (quality.wordCount >= 6 && quality.singleCharWordRatio > 0.35) {
    return {
      accepted: false,
      reason: `FRAGMENTED_TOKENS (${(quality.singleCharWordRatio * 100).toFixed(0)}%)`,
      confidence,
    };
  }

  const normalizedHints = languageHints.map((h) => h.toLowerCase());
  const wantsAm = normalizedHints.includes('am');
  const wantsEn = normalizedHints.includes('en');
  const hasAm = hasEthiopicScript(result.text);
  const hasEn = hasLatinScript(result.text);

  if (wantsAm && !wantsEn && !hasAm) {
    return {
      accepted: false,
      reason: 'HINT_SCRIPT_MISMATCH (expected Ethiopic)',
      confidence,
    };
  }
  if (wantsEn && !wantsAm && !hasEn) {
    return {
      accepted: false,
      reason: 'HINT_SCRIPT_MISMATCH (expected Latin)',
      confidence,
    };
  }
  if ((wantsAm || wantsEn) && !hasAm && !hasEn) {
    return {
      accepted: false,
      reason: 'NO_EXPECTED_SCRIPT_DETECTED',
      confidence,
    };
  }

  return { accepted: true, confidence };
}

@Injectable()
export class OcrRouterService {
  private readonly logger = new Logger(OcrRouterService.name);

  constructor(
    private readonly registry: OcrProviderRegistry,
    private readonly preprocessing: PreprocessingService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async routePage(input: RoutePageInput): Promise<RoutePageResult> {
    if (input.requestedProvider) {
      return this.runSingleProvider(
        this.registry.get(input.requestedProvider),
        input,
        'vlm_only',
      );
    }

    const mode =
      input.routingModeOverride ??
      this.config.get('OCR_ROUTING', { infer: true });

    if (mode === 'cascade') {
      return this.runCascade(input);
    }

    const defaultProviderName = this.config.get('OCR_PROVIDER', {
      infer: true,
    });
    return this.runSingleProvider(
      this.registry.get(defaultProviderName),
      input,
      mode,
    );
  }

  private async runSingleProvider(
    provider: OcrProvider,
    input: RoutePageInput,
    mode: RoutingMode,
  ): Promise<RoutePageResult> {
    const preprocessProfile: PreprocessingProfile = provider.capabilities
      .handwriting
      ? 'mild'
      : 'strong';
    const preprocessMode: PreprocessingMode = input.notebookClean
      ? 'notebook_clean'
      : 'standard';
    const preprocessedImage = await this.preprocessing.preprocess(
      input.originalImageBuffer,
      preprocessProfile,
      preprocessMode,
    );
    const result = await provider.transcribe({
      image: preprocessedImage.buffer,
      mimeType: preprocessedImage.mimeType,
      languageHints: input.languageHints,
      pageNumber: input.pageNumber,
    });
    const flags = this.withResolutionFlag(
      computeGenericPageFlags(result),
      preprocessedImage,
    );

    return {
      result,
      providerName: provider.name,
      preprocessProfile,
      preprocessedImage,
      flags,
      routingDetail: {
        mode,
        primaryProvider: provider.name,
        finalProvider: provider.name,
        escalated: false,
      },
    };
  }

  private async runCascade(input: RoutePageInput): Promise<RoutePageResult> {
    const primaryName = this.config.get('CASCADE_PRIMARY_PROVIDER', {
      infer: true,
    });
    const fallbackName = this.config.get('CASCADE_FALLBACK_PROVIDER', {
      infer: true,
    });
    const minConfidence = this.config.get('CASCADE_MIN_CONFIDENCE', {
      infer: true,
    });

    const primary = this.registry.get(primaryName);
    const primaryProfile: PreprocessingProfile = primary.capabilities
      .handwriting
      ? 'mild'
      : 'strong';
    const primaryMode: PreprocessingMode = input.notebookClean
      ? 'notebook_clean'
      : 'standard';
    const primaryPreprocessed = await this.preprocessing.preprocess(
      input.originalImageBuffer,
      primaryProfile,
      primaryMode,
    );

    const primaryResult = await primary.transcribe({
      image: primaryPreprocessed.buffer,
      mimeType: primaryPreprocessed.mimeType,
      languageHints: input.languageHints,
      pageNumber: input.pageNumber,
    });

    const gate = evaluateCascadeAcceptance(
      primaryResult,
      input.languageHints,
      minConfidence,
    );

    if (gate.accepted) {
      const flags = this.withResolutionFlag(
        computeGenericPageFlags(primaryResult),
        primaryPreprocessed,
      );
      return {
        result: primaryResult,
        providerName: primary.name,
        preprocessProfile: primaryProfile,
        preprocessedImage: primaryPreprocessed,
        flags,
        routingDetail: {
          mode: 'cascade',
          primaryProvider: primary.name,
          finalProvider: primary.name,
          escalated: false,
          primaryConfidence: gate.confidence,
        },
      };
    }

    if (!(await this.isFallbackAvailable(fallbackName))) {
      this.logger.warn(
        'Cascade escalation needed but fallback is unconfigured',
        {
          pageNumber: input.pageNumber,
          fallbackName,
          reason: gate.reason,
        },
      );
      const flags = this.withResolutionFlag(
        [
          ...computeGenericPageFlags(primaryResult),
          GENERIC_FLAGS.LOW_LEGIBILITY,
        ],
        primaryPreprocessed,
      );
      return {
        result: primaryResult,
        providerName: primary.name,
        preprocessProfile: primaryProfile,
        preprocessedImage: primaryPreprocessed,
        flags,
        routingDetail: {
          mode: 'cascade',
          primaryProvider: primary.name,
          finalProvider: primary.name,
          escalated: false,
          escalationReason: gate.reason,
          fallbackUnavailable: true,
          primaryConfidence: gate.confidence,
        },
      };
    }

    const fallback = this.registry.get(fallbackName);
    const fallbackProfile: PreprocessingProfile = fallback.capabilities
      .handwriting
      ? 'mild'
      : 'strong';
    const fallbackPreprocessed = await this.preprocessing.preprocess(
      input.originalImageBuffer,
      fallbackProfile,
    );

    const fallbackResult = await this.tryRunFallback(
      fallback,
      fallbackPreprocessed.buffer,
      fallbackPreprocessed.mimeType,
      input.languageHints,
      input.pageNumber,
    );

    if (!fallbackResult.ok) {
      this.logger.warn(
        'Cascade fallback failed; returning local primary result',
        {
          pageNumber: input.pageNumber,
          fallbackName: fallback.name,
          reason: gate.reason,
          error: fallbackResult.error,
        },
      );
      const flags = this.withResolutionFlag(
        [
          ...computeGenericPageFlags(primaryResult),
          GENERIC_FLAGS.LOW_LEGIBILITY,
          'AI_FALLBACK_FAILED',
        ],
        primaryPreprocessed,
      );
      return {
        result: primaryResult,
        providerName: primary.name,
        preprocessProfile: primaryProfile,
        preprocessedImage: primaryPreprocessed,
        flags,
        routingDetail: {
          mode: 'cascade',
          primaryProvider: primary.name,
          finalProvider: primary.name,
          escalated: false,
          escalationReason: gate.reason,
          fallbackError: fallbackResult.error,
          primaryConfidence: gate.confidence,
        },
      };
    }

    const fallbackFlags = this.withResolutionFlag(
      computeGenericPageFlags(fallbackResult.data),
      fallbackPreprocessed,
    );

    return {
      result: fallbackResult.data,
      providerName: fallback.name,
      preprocessProfile: fallbackProfile,
      preprocessedImage: fallbackPreprocessed,
      flags: fallbackFlags,
      routingDetail: {
        mode: 'cascade',
        primaryProvider: primary.name,
        finalProvider: fallback.name,
        escalated: true,
        escalationReason: gate.reason,
        primaryConfidence: gate.confidence,
      },
    };
  }

  private async tryRunFallback(
    fallback: OcrProvider,
    image: Buffer,
    mimeType: string,
    languageHints: string[],
    pageNumber: number,
  ): Promise<
    { ok: true; data: TranscribeResult } | { ok: false; error: string }
  > {
    try {
      const data = await fallback.transcribe({
        image,
        mimeType,
        languageHints,
        pageNumber,
      });
      return { ok: true, data };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private async isFallbackAvailable(fallbackName: string): Promise<boolean> {
    if (!this.registry.listNames().includes(fallbackName)) {
      return false;
    }
    const fallback = this.registry.get(fallbackName);
    if (typeof fallback.isAvailable === 'function') {
      return Boolean(await fallback.isAvailable());
    }
    return true;
  }

  private withResolutionFlag(
    flags: string[],
    preprocessed: PreprocessedPageImage,
  ): string[] {
    const out = new Set(flags);
    if (
      preprocessed.sourceWidth !== undefined &&
      preprocessed.sourceHeight !== undefined
    ) {
      const longest = Math.max(
        preprocessed.sourceWidth,
        preprocessed.sourceHeight,
      );
      if (longest > 0 && longest < 1200) {
        out.add(GENERIC_FLAGS.LOW_RESOLUTION);
      }
    }
    return [...out];
  }
}
