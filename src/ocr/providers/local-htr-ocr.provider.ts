import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  Inject,
  Injectable,
  Optional,
  type OnModuleDestroy,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as ort from 'onnxruntime-node';
import sharp from 'sharp';
import { z } from 'zod';
import type { EnvConfig } from '../../config/env.schema.js';
import { extractCleanInkLines } from '../../preprocessing/notebook-cleaner.js';
import { hasEthiopicScript, hasLatinScript } from '../flags.js';
import type {
  Legibility,
  OcrCapabilities,
  OcrProvider,
  TranscribeInput,
  TranscribeLine,
  TranscribeResult,
} from '../ocr-provider.interface.js';

export const HTR_SESSION_FACTORY = Symbol('HTR_SESSION_FACTORY');

export const htrVocabSchema = z.object({
  blankIndex: z.number().int().min(0).default(0),
  imgHeight: z.number().int().min(16).max(256).default(64),
  maxWidth: z.number().int().min(64).max(4096).default(1024),
  padMultiple: z.number().int().min(1).max(64).default(16),
  normalizeMean: z.number().default(0.5),
  normalizeStd: z.number().positive().default(0.5),
  charset: z.array(z.string()).min(2),
});

export type HtrVocabSpec = z.infer<typeof htrVocabSchema>;

export interface HtrOnnxTensorLike {
  dims: readonly number[];
  data: ort.Tensor['data'] | ArrayLike<number>;
}

export interface HtrOnnxSessionLike {
  readonly inputNames: readonly string[];
  readonly outputNames: readonly string[];
  run(
    feeds: Record<string, ort.Tensor>,
  ): Promise<Record<string, HtrOnnxTensorLike>>;
  release?(): Promise<void>;
}

export type HtrSessionFactory = (
  modelPath: string,
) => Promise<HtrOnnxSessionLike>;

function defaultSessionFactory(modelPath: string): Promise<HtrOnnxSessionLike> {
  return ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    graphOptimizationLevel: 'all',
  });
}

function softmaxMaxAtStep(
  logits: ArrayLike<number | bigint>,
  offset: number,
  classes: number,
): { bestIdx: number; bestProb: number } {
  let maxVal = -Infinity;
  let bestIdx = 0;
  for (let c = 0; c < classes; c++) {
    const v = Number(logits[offset + c]);
    if (v > maxVal) {
      maxVal = v;
      bestIdx = c;
    }
  }
  let sumExp = 0;
  for (let c = 0; c < classes; c++) {
    sumExp += Math.exp(Number(logits[offset + c]) - maxVal);
  }
  const bestProb = sumExp > 0 ? 1 / sumExp : 0;
  return { bestIdx, bestProb };
}

function resolveCtcShape(dims: readonly number[]): {
  timeSteps: number;
  numClasses: number;
} {
  if (dims.length === 2) {
    return { timeSteps: dims[0], numClasses: dims[1] };
  }
  if (dims.length === 3 && dims[0] === 1) {
    return { timeSteps: dims[1], numClasses: dims[2] };
  }
  if (dims.length === 3 && dims[1] === 1) {
    return { timeSteps: dims[0], numClasses: dims[2] };
  }
  throw new Error(
    `Unsupported CTC logit tensor shape [${dims.join(', ')}]; expected [1, T, C], [T, 1, C], or [T, C].`,
  );
}

function logAddExp(a: number, b: number): number {
  if (a === -Infinity) return b;
  if (b === -Infinity) return a;
  return a > b
    ? a + Math.log1p(Math.exp(b - a))
    : b + Math.log1p(Math.exp(a - b));
}

function computeLexiconBonus(
  candidateText: string,
  lexicon?: ReadonlySet<string>,
): number {
  if (!lexicon || lexicon.size === 0 || !candidateText) return 0;
  const tokens = candidateText
    .normalize('NFC')
    .split(/[\s,;:()[\]{}"'፡።፣፤፥፦/\\-]+/)
    .filter(Boolean);
  let bonus = 0;
  for (const tok of tokens) {
    const codeLen = Array.from(tok).length;
    if (codeLen < 2) continue;
    const hit =
      lexicon.has(tok) ||
      (/^[A-Za-z0-9]+$/.test(tok) && lexicon.has(tok.toLowerCase()));
    if (hit) {
      bonus += 1.6 + Math.min(1.6, codeLen * 0.25);
    }
  }
  return bonus;
}

export interface CtcBeamDecodeOptions {
  beamWidth?: number;
  topKPerFrame?: number;
  lexicon?: ReadonlySet<string>;
}

interface BeamState {
  pBlank: number;
  pNonBlank: number;
  lastChar: string;
}

/**
 * Decodes CTC logits shaped [1, T, C], [T, 1, C], or [T, C] greedily
 * by collapsing repeated non-blank labels and removing blanks.
 */
export function ctcGreedyDecode(
  logits: ArrayLike<number | bigint>,
  dims: readonly number[],
  vocab: Pick<HtrVocabSpec, 'blankIndex' | 'charset'>,
): { text: string; confidence: number } {
  const { timeSteps, numClasses } = resolveCtcShape(dims);

  let prevIdx = vocab.blankIndex;
  let out = '';
  let probSum = 0;
  let probCount = 0;

  for (let t = 0; t < timeSteps; t++) {
    const { bestIdx, bestProb } = softmaxMaxAtStep(
      logits,
      t * numClasses,
      numClasses,
    );
    if (bestIdx !== vocab.blankIndex) {
      probSum += bestProb;
      probCount++;
      if (bestIdx !== prevIdx) {
        const token = vocab.charset[bestIdx];
        if (token !== undefined && token !== '<blank>') {
          out += token;
        }
      }
    }
    prevIdx = bestIdx;
  }

  const trimmed = out.replace(/\s+/g, ' ').trim();
  const confidence =
    probCount > 0 ? Math.round((probSum / probCount) * 100) : 0;
  return { text: trimmed, confidence };
}

/**
 * Decodes CTC logits via CTC Prefix Beam Search (`beamWidth` paths across top-K frame classes),
 * rescoring completed beams with an optional deterministic domain lexicon.
 * Any chosen output must exist inside the neural CTC beam lattice (zero hallucination).
 */
export function ctcBeamSearchDecode(
  logits: ArrayLike<number | bigint>,
  dims: readonly number[],
  vocab: Pick<HtrVocabSpec, 'blankIndex' | 'charset'>,
  options: CtcBeamDecodeOptions = {},
): { text: string; confidence: number } {
  const { timeSteps, numClasses } = resolveCtcShape(dims);
  const beamWidth = Math.max(2, options.beamWidth ?? 16);
  const topKPerFrame = Math.max(4, options.topKPerFrame ?? 8);

  if (timeSteps === 0 || numClasses === 0) {
    return { text: '', confidence: 0 };
  }

  let beam = new Map<string, BeamState>([
    ['', { pBlank: 0, pNonBlank: -Infinity, lastChar: '' }],
  ]);

  let nonBlankPeakSum = 0;
  let nonBlankPeakCount = 0;
  const logProbs = new Float32Array(numClasses);
  const stepIndices = Array.from({ length: numClasses }, (_, idx) => idx);

  for (let t = 0; t < timeSteps; t++) {
    const off = t * numClasses;
    let maxVal = -Infinity;
    let bestIdx = 0;
    for (let c = 0; c < numClasses; c++) {
      const v = Number(logits[off + c]);
      if (v > maxVal) {
        maxVal = v;
        bestIdx = c;
      }
    }
    let sumExp = 0;
    for (let c = 0; c < numClasses; c++) {
      sumExp += Math.exp(Number(logits[off + c]) - maxVal);
    }
    const logZ = maxVal + (sumExp > 0 ? Math.log(sumExp) : 0);
    for (let c = 0; c < numClasses; c++) {
      logProbs[c] = Number(logits[off + c]) - logZ;
    }

    if (bestIdx !== vocab.blankIndex) {
      nonBlankPeakSum += Math.exp(logProbs[bestIdx]);
      nonBlankPeakCount++;
    }

    // Select blank plus top-K non-tail classes for this frame
    stepIndices.sort((a, b) => logProbs[b] - logProbs[a]);
    const activeClasses: number[] = [];
    let hasBlank = false;
    const minKeepLogP = logProbs[stepIndices[0]] - 6.0;
    for (let k = 0; k < Math.min(topKPerFrame, numClasses); k++) {
      const cls = stepIndices[k];
      if (k >= 4 && logProbs[cls] < minKeepLogP) break;
      activeClasses.push(cls);
      if (cls === vocab.blankIndex) hasBlank = true;
    }
    if (!hasBlank && vocab.blankIndex < numClasses) {
      activeClasses.push(vocab.blankIndex);
    }

    const nextBeam = new Map<string, BeamState>();
    const ensureState = (prefix: string, lastChar: string): BeamState => {
      let s = nextBeam.get(prefix);
      if (!s) {
        s = { pBlank: -Infinity, pNonBlank: -Infinity, lastChar };
        nextBeam.set(prefix, s);
      }
      return s;
    };

    for (const [prefix, state] of beam.entries()) {
      const totalPrefixP = logAddExp(state.pBlank, state.pNonBlank);

      for (const cls of activeClasses) {
        const lp = logProbs[cls];
        if (cls === vocab.blankIndex) {
          const target = ensureState(prefix, state.lastChar);
          target.pBlank = logAddExp(target.pBlank, totalPrefixP + lp);
          continue;
        }

        const tok = vocab.charset[cls];
        if (tok === undefined || tok === '<blank>') continue;

        if (tok === state.lastChar) {
          // Staying on the same character collapses repeated frames
          const sameState = ensureState(prefix, state.lastChar);
          sameState.pNonBlank = logAddExp(
            sameState.pNonBlank,
            state.pNonBlank + lp,
          );

          // Transitioning through a previous blank emits a duplicate character
          if (state.pBlank > -Infinity) {
            const extPrefix = prefix + tok;
            const extState = ensureState(extPrefix, tok);
            extState.pNonBlank = logAddExp(
              extState.pNonBlank,
              state.pBlank + lp,
            );
          }
        } else {
          const extPrefix = prefix + tok;
          const extState = ensureState(extPrefix, tok);
          extState.pNonBlank = logAddExp(extState.pNonBlank, totalPrefixP + lp);
        }
      }
    }

    const ranked = Array.from(nextBeam.entries()).sort(([, a], [, b]) => {
      const sa = logAddExp(a.pBlank, a.pNonBlank);
      const sb = logAddExp(b.pBlank, b.pNonBlank);
      return sb - sa;
    });
    beam = new Map(ranked.slice(0, beamWidth));
  }

  let bestText = '';
  let bestCombinedScore = -Infinity;
  for (const [rawPrefix, state] of beam.entries()) {
    const clean = rawPrefix.replace(/\s+/g, ' ').trim();
    const rawScore = logAddExp(state.pBlank, state.pNonBlank);
    const combined = rawScore + computeLexiconBonus(clean, options.lexicon);
    if (combined > bestCombinedScore) {
      bestCombinedScore = combined;
      bestText = clean;
    }
  }

  const greedy = ctcGreedyDecode(logits, dims, vocab);
  if (!bestText && greedy.text) {
    return greedy;
  }
  const confidence =
    nonBlankPeakCount > 0
      ? Math.round((nonBlankPeakSum / nonBlankPeakCount) * 100)
      : greedy.confidence;
  return { text: bestText, confidence };
}

/**
 * Converts a cropped single-line grayscale PNG buffer into an aspect-preserving
 * [1, 1, imgHeight, paddedW] float32 ONNX tensor padded on the right with white.
 */
export async function prepareLineTensor(
  linePng: Buffer,
  vocab: HtrVocabSpec,
): Promise<ort.Tensor> {
  const { data: grayData, info } = await sharp(linePng)
    .flatten({ background: { r: 255, g: 255, b: 255 } })
    .toColourspace('b-w')
    .resize({
      height: vocab.imgHeight,
      withoutEnlargement: false,
      kernel: sharp.kernel.lanczos3,
    })
    .raw()
    .toBuffer({ resolveWithObject: true });

  let lineW = info.width;
  let lineBuf = grayData;
  if (lineW > vocab.maxWidth) {
    const clamped = await sharp(grayData, {
      raw: { width: lineW, height: vocab.imgHeight, channels: 1 },
    })
      .toColourspace('b-w')
      .resize({
        width: vocab.maxWidth,
        height: vocab.imgHeight,
        fit: 'fill',
      })
      .raw()
      .toBuffer();
    lineW = vocab.maxWidth;
    lineBuf = clamped;
  }

  const mult = Math.max(1, vocab.padMultiple);
  const paddedW = Math.min(vocab.maxWidth, Math.ceil(lineW / mult) * mult);
  const effW = Math.max(paddedW, lineW);
  const out = new Float32Array(vocab.imgHeight * effW);

  const whiteNorm = (1 - vocab.normalizeMean) / vocab.normalizeStd;
  out.fill(whiteNorm);

  for (let y = 0; y < vocab.imgHeight; y++) {
    const srcRow = y * lineW;
    const dstRow = y * effW;
    for (let x = 0; x < lineW; x++) {
      const px = lineBuf[srcRow + x] / 255;
      out[dstRow + x] = (px - vocab.normalizeMean) / vocab.normalizeStd;
    }
  }

  return new ort.Tensor('float32', out, [1, 1, vocab.imgHeight, effW]);
}

function detectLanguages(text: string, hints: string[]): string[] {
  const langs: string[] = [];
  if (hasEthiopicScript(text)) langs.push('am');
  if (hasLatinScript(text)) langs.push('en');
  if (langs.length > 0) return langs;
  return hints.length > 0 ? hints : ['am', 'en'];
}

function mapLegibility(confidence: number, text: string): Legibility {
  if (!text.trim()) return 'illegible';
  if (confidence >= 70) return 'clear';
  if (confidence >= 40) return 'uncertain';
  return 'illegible';
}

/**
 * Add-on #1: Pure-Node ONNX Runtime bilingual (Amharic + English + Digits)
 * line-level Handwriting Text Recognition provider (`local_htr`).
 * Runs 100% locally and offline on Windows/Linux/macOS with zero Python runtime or cloud calls.
 */
@Injectable()
export class LocalHtrOcrProvider implements OcrProvider, OnModuleDestroy {
  readonly name = 'local_htr';
  readonly capabilities: OcrCapabilities = {
    handwriting: true,
    ethiopic: true,
    structuredOutput: false,
    boxes: true,
  };

  private readonly sessionFactory: HtrSessionFactory;
  private cachedLexicon: Set<string> | null = null;
  private cached: {
    modelPath: string;
    vocabPath: string;
    mtimeMs: number;
    session: HtrOnnxSessionLike;
    vocab: HtrVocabSpec;
  } | null = null;

  constructor(
    private readonly config: ConfigService<EnvConfig, true>,
    @Optional()
    @Inject(HTR_SESSION_FACTORY)
    sessionFactory?: HtrSessionFactory,
  ) {
    this.sessionFactory = sessionFactory ?? defaultSessionFactory;
  }

  private resolvePaths(): { modelPath: string; vocabPath: string } {
    const rawModel =
      this.config.get('HTR_MODEL_PATH', { infer: true }) ??
      './assets/htr/bilingual_htr.onnx';
    const rawVocab =
      this.config.get('HTR_VOCAB_PATH', { infer: true }) ??
      './assets/htr/vocab.json';
    return {
      modelPath: path.resolve(rawModel),
      vocabPath: path.resolve(rawVocab),
    };
  }

  async isAvailable(): Promise<boolean> {
    const { modelPath, vocabPath } = this.resolvePaths();
    try {
      await fs.access(modelPath);
      await fs.access(vocabPath);
      return true;
    } catch {
      return false;
    }
  }

  private async getLoadedModel(): Promise<{
    session: HtrOnnxSessionLike;
    vocab: HtrVocabSpec;
  }> {
    const { modelPath, vocabPath } = this.resolvePaths();
    let stat;
    try {
      stat = await fs.stat(modelPath);
      await fs.access(vocabPath);
    } catch {
      throw new Error(
        `Missing local ONNX HTR weights (${modelPath} / ${vocabPath}). Run training/colab/01_train_bilingual_htr_onnx.ipynb on Colab and place the exported files in assets/htr/.`,
      );
    }

    if (
      this.cached &&
      this.cached.modelPath === modelPath &&
      this.cached.vocabPath === vocabPath &&
      this.cached.mtimeMs === stat.mtimeMs
    ) {
      return { session: this.cached.session, vocab: this.cached.vocab };
    }

    if (this.cached) {
      await this.cached.session.release?.();
      this.cached = null;
    }

    const vocabJson = JSON.parse(
      await fs.readFile(vocabPath, 'utf8'),
    ) as unknown;
    const vocab = htrVocabSchema.parse(vocabJson);
    const session = await this.sessionFactory(modelPath);

    this.cached = {
      modelPath,
      vocabPath,
      mtimeMs: stat.mtimeMs,
      session,
      vocab,
    };
    return { session, vocab };
  }

  async onModuleDestroy(): Promise<void> {
    if (this.cached) {
      await this.cached.session.release?.();
      this.cached = null;
    }
  }

  private async getDomainLexicon(): Promise<ReadonlySet<string>> {
    if (this.cachedLexicon) return this.cachedLexicon;

    const words = new Set<string>();
    const addTokensFromText = (rawText: string) => {
      for (const tok of rawText
        .normalize('NFC')
        .split(/[\s,;:"'()[\]{}|/\\፡።፣፤፥፦]+/)) {
        const clean = tok.trim();
        if (Array.from(clean).length < 2) continue;
        words.add(clean);
        if (/^[A-Za-z0-9]+$/.test(clean)) {
          words.add(clean.toLowerCase());
        }
      }
    };

    try {
      const libRaw = await fs.readFile(
        path.resolve('./storage/master/library.json'),
        'utf8',
      );
      const parsed = JSON.parse(libRaw) as {
        records?: Array<{
          canonicalName?: string;
          amharicName?: string;
          englishName?: string;
          aliases?: string[];
          keywords?: string[];
          phrases?: string[];
        }>;
      };
      for (const rec of parsed.records ?? []) {
        addTokensFromText(rec.canonicalName ?? '');
        addTokensFromText(rec.amharicName ?? '');
        addTokensFromText(rec.englishName ?? '');
        for (const a of rec.aliases ?? []) addTokensFromText(a);
        for (const k of rec.keywords ?? []) addTokensFromText(k);
        for (const p of rec.phrases ?? []) addTokensFromText(p);
      }
    } catch {
      // Optional storage library may not exist yet
    }

    try {
      const masterDir = path.resolve('./assets/master');
      const files = await fs.readdir(masterDir);
      for (const f of files) {
        if (!f.endsWith('.csv') && !f.endsWith('.txt')) continue;
        const content = await fs.readFile(path.join(masterDir, f), 'utf8');
        addTokensFromText(content);
      }
    } catch {
      // Optional master CSV folder
    }

    this.cachedLexicon = words;
    return words;
  }

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const started = Date.now();
    const [{ session, vocab }, lexicon, extracted] = await Promise.all([
      this.getLoadedModel(),
      this.getDomainLexicon(),
      extractCleanInkLines(input.image),
    ]);

    const inputName = session.inputNames[0];
    const outputName = session.outputNames[0];
    if (!inputName || !outputName) {
      throw new Error('Invalid ONNX HTR model: missing input/output tensors');
    }

    const lines: TranscribeLine[] = [];
    let weightedConfSum = 0;
    let totalWeight = 0;

    for (const crop of extracted.lines) {
      const tensor = await prepareLineTensor(crop.buffer, vocab);
      const outputs = await session.run({ [inputName]: tensor });
      const outTensor = outputs[outputName];
      if (!outTensor) {
        throw new Error(`ONNX HTR model did not return output '${outputName}'`);
      }

      const rawData = outTensor.data;
      if (
        Array.isArray(rawData) &&
        rawData.length > 0 &&
        typeof rawData[0] === 'string'
      ) {
        throw new Error(
          'ONNX HTR model returned string tensor instead of numeric logits',
        );
      }

      const decoded = ctcBeamSearchDecode(
        rawData as ArrayLike<number | bigint>,
        outTensor.dims,
        vocab,
        { lexicon },
      );
      if (!decoded.text) continue;

      lines.push({
        text: decoded.text,
        box: crop.box,
        confidence: decoded.confidence / 100,
      });

      const w = Math.max(1, Array.from(decoded.text).length);
      weightedConfSum += decoded.confidence * w;
      totalWeight += w;
    }

    const text = lines.map((l) => l.text).join('\n');
    const confidence =
      totalWeight > 0 ? Math.round(weightedConfSum / totalWeight) : 0;
    const latencyMs = Math.max(1, Date.now() - started);

    return {
      text,
      kind: 'handwritten',
      languages: detectLanguages(text, input.languageHints),
      legibility: mapLegibility(confidence, text),
      lines,
      raw: {
        provider: this.name,
        confidence,
        lineCount: extracted.lines.length,
      },
      latencyMs,
    };
  }
}
