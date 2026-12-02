import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createWorker, OEM, type RecognizeResult } from 'tesseract.js';
import type { EnvConfig } from '../../config/env.schema.js';
import { hasEthiopicScript, hasLatinScript } from '../flags.js';
import type {
  Legibility,
  OcrCapabilities,
  OcrProvider,
  TranscribeInput,
  TranscribeLine,
  TranscribeResult,
} from '../ocr-provider.interface.js';

export const TESSERACT_WORKER_FACTORY = Symbol('TESSERACT_WORKER_FACTORY');

export interface TesseractLikeWorker {
  setParameters?(params: Record<string, string>): Promise<unknown>;
  recognize(
    image: Buffer,
    options?: Record<string, unknown>,
    output?: { text?: boolean; blocks?: boolean },
  ): Promise<RecognizeResult>;
  terminate(): Promise<unknown>;
}

export type TesseractWorkerFactory = (
  langs: string[],
  langPath: string,
) => Promise<TesseractLikeWorker>;

function mapLanguageHintsToTess(hints: string[]): string[] {
  const mapped = new Set<string>();
  for (const hint of hints) {
    const lower = hint.toLowerCase();
    if (lower === 'am' || lower === 'amh') {
      mapped.add('amh');
    } else if (lower === 'en' || lower === 'eng') {
      mapped.add('eng');
    }
  }
  if (mapped.size === 0) {
    mapped.add('amh');
    mapped.add('eng');
  }
  return [...mapped];
}

function detectLanguagesFromText(text: string, hints: string[]): string[] {
  const detected: string[] = [];
  if (hasEthiopicScript(text)) {
    detected.push('am');
  }
  if (hasLatinScript(text)) {
    detected.push('en');
  }
  if (detected.length > 0) {
    return detected;
  }
  return hints.length > 0 ? hints : ['am', 'en'];
}

function mapConfidenceToLegibility(
  confidence: number,
  text: string,
): Legibility {
  if (!text.trim()) {
    return 'illegible';
  }
  if (confidence >= 70) {
    return 'clear';
  }
  if (confidence >= 40) {
    return 'uncertain';
  }
  return 'illegible';
}

@Injectable()
export class TesseractOcrProvider implements OcrProvider {
  readonly name = 'tesseract';
  readonly capabilities: OcrCapabilities = {
    handwriting: false,
    ethiopic: true,
    structuredOutput: false,
    boxes: true,
  };

  private readonly workerFactory: TesseractWorkerFactory;

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    @Optional()
    @Inject(TESSERACT_WORKER_FACTORY)
    workerFactory?: TesseractWorkerFactory,
  ) {
    this.workerFactory =
      workerFactory ??
      (async (langs, langPath) =>
        createWorker(langs, OEM.LSTM_ONLY, {
          langPath,
          gzip: true,
          cacheMethod: 'none',
        }));
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const started = Date.now();
    const langPath = path
      .resolve(this.config.get('TESSDATA_DIR', { infer: true }))
      .replace(/[/\\]+$/, '');
    const tessLangs = mapLanguageHintsToTess(input.languageHints);

    await this.ensureLocalLangData(langPath, tessLangs);

    const worker = await this.workerFactory(tessLangs, langPath);
    try {
      if (worker.setParameters) {
        await worker.setParameters({
          user_defined_dpi: '300',
          preserve_interword_spaces: '1',
        });
      }
      const result = await worker.recognize(
        input.image,
        {},
        { text: true, blocks: true },
      );

      const text = (result.data.text ?? '').trimEnd();
      const confidence =
        typeof result.data.confidence === 'number' ? result.data.confidence : 0;
      const lines: TranscribeLine[] = [];

      for (const block of result.data.blocks ?? []) {
        for (const para of block.paragraphs ?? []) {
          for (const line of para.lines ?? []) {
            const trimmedLine = line.text.trim();
            if (!trimmedLine) continue;
            lines.push({
              text: trimmedLine,
              box: [
                line.bbox.x0,
                line.bbox.y0,
                Math.max(0, line.bbox.x1 - line.bbox.x0),
                Math.max(0, line.bbox.y1 - line.bbox.y0),
              ],
              confidence: line.confidence / 100,
            });
          }
        }
      }

      const latencyMs = Math.max(1, Date.now() - started);
      return {
        text,
        kind: 'printed',
        languages: detectLanguagesFromText(text, input.languageHints),
        legibility: mapConfidenceToLegibility(confidence, text),
        lines,
        raw: {
          provider: 'tesseract',
          langs: tessLangs,
          confidence,
        },
        latencyMs,
      };
    } finally {
      await worker.terminate();
    }
  }

  private async ensureLocalLangData(
    langPath: string,
    tessLangs: string[],
  ): Promise<void> {
    for (const lang of tessLangs) {
      const gzFile = path.join(langPath, `${lang}.traineddata.gz`);
      try {
        await fs.access(gzFile);
      } catch {
        throw new Error(
          `Missing local Tesseract language data file: ${gzFile}. Runtime CDN downloads are disabled.`,
        );
      }
    }
  }
}
