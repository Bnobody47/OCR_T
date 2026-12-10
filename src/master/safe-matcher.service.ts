import * as crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EnvConfig } from '../config/env.schema.js';
import { inspectTextQuality } from '../ocr/ocr-router.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../storage/storage.interface.js';
import {
  BarcodeDecoderService,
  type DecodedBarcode,
} from './barcode-decoder.js';
import {
  buildIdfIndex,
  buildRecordSearchText,
  type IdfIndex,
} from './idf-index.js';
import type { MasterRecord } from './master-library.types.js';
import { MasterService } from './master.service.js';
import {
  charNgrams,
  diceSimilarity,
  extractAnchors,
  fuzzyTokenMatch,
  normalizeForMatching,
  tokenizeWords,
} from './text-normalizer.js';

export type SafeMatchStatus =
  'MATCHED' | 'PARTIAL' | 'UNMATCHED' | 'OCR_UNRELIABLE';

export interface MatchEvidence {
  matchedTokens: string[];
  anchorTokens: string[];
  matchedCodes: string[];
  matchedRefs: string[];
  matchedDates: string[];
  barcodes: string[];
  idfPrecision: number;
  idfRecall: number;
  ngramDice: number;
  orderCoherence: number;
}

export interface NumberMismatchDetail {
  ocrOnly: string[];
  masterOnly: string[];
}

export interface SafeMatchCandidate {
  record: MasterRecord;
  score: number;
  evidence: MatchEvidence;
  numberMismatch?: NumberMismatchDetail;
}

export interface SuggestedFieldMatch {
  recordId: string;
  code: string;
  type: MasterRecord['type'];
  label: string;
  originalText: string;
  suggestedValue: string;
  fields: MasterRecord['fields'];
  score: number;
  source: 'barcode' | 'text';
  evidenceTokens: string[];
}

export interface PageMatchResult {
  pageNumber?: number;
  ocrText: string;
  status: SafeMatchStatus;
  match: SafeMatchCandidate | null;
  candidates: SafeMatchCandidate[];
  suggestedFields: SuggestedFieldMatch[];
  decodedBarcodes: DecodedBarcode[];
  flags: string[];
  numberMismatch?: NumberMismatchDetail;
  confirmedByUser?: boolean;
  confirmedAt?: string;
}

export interface MatchConfirmationEntry {
  id: string;
  documentId: string;
  pageNumber: number;
  masterRecordId: string;
  masterCode: string;
  decision: 'CONFIRMED' | 'REJECTED';
  ocrTextSnapshot: string;
  reviewerName: string | null;
  note: string | null;
  savedAt: string;
}

export interface MatchInputOptions {
  ocrText: string;
  ocrConfidence?: number;
  pageLegibility?: string | null;
  pageSource?: 'OCR' | 'PDF_TEXT_LAYER';
  imageBuffer?: Buffer | Uint8Array;
  decodedBarcodes?: DecodedBarcode[];
  recordsOverride?: MasterRecord[];
}

interface MatcherThresholds {
  matchThreshold: number;
  matchMargin: number;
  minAnchors: number;
  minConfidence: number;
  maxNoiseRatio: number;
  maxFragmentRatio: number;
}

const CONFIRMATIONS_KEY = 'confirmations/confirmations.jsonl';
const DOCUMENT_TYPES = new Set<MasterRecord['type']>(['letter', 'form']);
const VOCAB_TYPES = new Set<MasterRecord['type']>([
  'item',
  'unit',
  'person',
  'site',
  'phrase',
]);
const PARTIAL_FLOOR = 60;
const MIN_SUGGESTION_TOKENS = 1;

function longestIncreasingSubsequenceLength(seq: number[]): number {
  if (seq.length === 0) return 0;
  const tails: number[] = [];
  for (const num of seq) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < num) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = num;
  }
  return tails.length;
}

@Injectable()
export class SafeMatcherService {
  constructor(
    private readonly masterService: MasterService,
    private readonly barcodeDecoder: BarcodeDecoderService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly config?: ConfigService<EnvConfig, true>,
  ) {}

  private getThresholds(): MatcherThresholds {
    return {
      matchThreshold:
        this.config?.get('MATCH_THRESHOLD', { infer: true }) ?? 85,
      matchMargin: this.config?.get('MATCH_MARGIN', { infer: true }) ?? 10,
      minAnchors: this.config?.get('MIN_ANCHORS', { infer: true }) ?? 3,
      minConfidence:
        this.config?.get('MATCH_MIN_CONFIDENCE', { infer: true }) ?? 55,
      maxNoiseRatio:
        this.config?.get('MATCH_MAX_NOISE_RATIO', { infer: true }) ?? 0.18,
      maxFragmentRatio:
        this.config?.get('MATCH_MAX_FRAGMENT_RATIO', { infer: true }) ?? 0.45,
    };
  }

  /**
   * Matches OCR text (and optional page image for QR/barcode decoding) against
   * the Master Library. Never mutates raw `ocrText`.
   */
  async matchPageText(input: MatchInputOptions): Promise<PageMatchResult> {
    const thresholds = this.getThresholds();
    const rawText = input.ocrText ?? '';
    const allRecords =
      input.recordsOverride ?? (await this.masterService.getAllRecords());

    const decodedBarcodes =
      input.decodedBarcodes ??
      (input.imageBuffer
        ? await this.barcodeDecoder.decodeBuffer(input.imageBuffer)
        : []);

    const docRecords = allRecords.filter((r) => DOCUMENT_TYPES.has(r.type));
    const vocabRecords = allRecords.filter((r) => VOCAB_TYPES.has(r.type));

    // Check high-precision barcode exact code match on document pool first
    const barcodeDocCandidate = this.findBarcodeDocumentMatch(
      rawText,
      decodedBarcodes,
      docRecords,
    );

    if (barcodeDocCandidate) {
      const suggestedFields = this.extractSuggestedFields(
        rawText,
        decodedBarcodes,
        vocabRecords,
      );
      const flags: string[] = ['BARCODE_ANCHOR_MATCH'];
      if (barcodeDocCandidate.numberMismatch) {
        flags.push('NUMBER_MISMATCH');
      }
      return {
        ocrText: rawText,
        status: 'MATCHED',
        match: barcodeDocCandidate,
        candidates: [barcodeDocCandidate],
        suggestedFields,
        decodedBarcodes,
        flags,
        numberMismatch: barcodeDocCandidate.numberMismatch,
      };
    }

    // OCR garbage guard (digital PDF text layer counts as confidence 100%)
    const effectiveConfidence =
      input.pageSource === 'PDF_TEXT_LAYER'
        ? 100
        : (input.ocrConfidence ??
          (input.pageLegibility === 'illegible' ? 30 : undefined));

    const qNorm = normalizeForMatching(rawText);
    const qTokens = tokenizeWords(qNorm);
    const substantiveTokens = qTokens.filter((t) => Array.from(t).length >= 3);
    const quality = inspectTextQuality(rawText);

    const isUnreliable =
      (effectiveConfidence !== undefined &&
        effectiveConfidence < thresholds.minConfidence) ||
      quality.noiseRatio > thresholds.maxNoiseRatio ||
      quality.singleCharWordRatio > thresholds.maxFragmentRatio ||
      quality.mixedScriptWordRatio > 0.4 ||
      substantiveTokens.length < 2;

    if (isUnreliable) {
      const barcodeOrCodeSuggestions = this.extractSuggestedFields(
        rawText,
        decodedBarcodes,
        vocabRecords,
        true,
      );
      return {
        ocrText: rawText,
        status: 'OCR_UNRELIABLE',
        match: null,
        candidates: [],
        suggestedFields: barcodeOrCodeSuggestions,
        decodedBarcodes,
        flags: ['OCR_UNRELIABLE'],
      };
    }

    const idf = buildIdfIndex(allRecords);
    const suggestedFields = this.extractSuggestedFields(
      rawText,
      decodedBarcodes,
      vocabRecords,
    );

    if (docRecords.length === 0) {
      return {
        ocrText: rawText,
        status: 'UNMATCHED',
        match: null,
        candidates: [],
        suggestedFields,
        decodedBarcodes,
        flags: ['NO_MASTER_DOCUMENTS'],
      };
    }

    const scored = docRecords
      .map((rec) => this.scoreDocumentRecord(rawText, qNorm, qTokens, rec, idf))
      .sort((a, b) => b.score - a.score);

    const top = scored[0];
    const runnerUp = scored[1];
    const margin =
      top && runnerUp ? top.score - runnerUp.score : (top?.score ?? 0);

    const topAnchorsCount = top
      ? top.evidence.anchorTokens.length +
        top.evidence.matchedCodes.length +
        top.evidence.matchedRefs.length +
        top.evidence.matchedDates.length
      : 0;
    const uniqueAnchors = top
      ? new Set([
          ...top.evidence.anchorTokens,
          ...top.evidence.matchedCodes,
          ...top.evidence.matchedRefs,
          ...top.evidence.matchedDates,
        ]).size
      : 0;

    const topOrderOk =
      !top ||
      top.evidence.matchedTokens.length < 4 ||
      top.evidence.orderCoherence >= 0.45;

    const flags: string[] = [];

    if (
      top &&
      top.score >= thresholds.matchThreshold &&
      margin >= thresholds.matchMargin &&
      uniqueAnchors >= thresholds.minAnchors &&
      top.evidence.orderCoherence >= 0.55 &&
      topOrderOk
    ) {
      if (top.numberMismatch) {
        flags.push('NUMBER_MISMATCH');
      }
      const qualifiedCandidates = scored
        .filter(
          (c) => c.score >= PARTIAL_FLOOR && c.evidence.orderCoherence >= 0.45,
        )
        .slice(0, 3);
      return {
        ocrText: rawText,
        status: 'MATCHED',
        match: top,
        candidates:
          qualifiedCandidates.length > 0 ? qualifiedCandidates : [top],
        suggestedFields,
        decodedBarcodes,
        flags,
        numberMismatch: top.numberMismatch,
      };
    }

    const viablePartials = scored
      .filter((c) => {
        const anchorsCount = new Set([
          ...c.evidence.anchorTokens,
          ...c.evidence.matchedCodes,
          ...c.evidence.matchedRefs,
          ...c.evidence.matchedDates,
        ]).size;
        const orderOk =
          c.evidence.matchedTokens.length < 4 ||
          c.evidence.orderCoherence >= 0.45;
        return c.score >= PARTIAL_FLOOR && anchorsCount >= 2 && orderOk;
      })
      .slice(0, 3);

    if (viablePartials.length > 0) {
      if (top && top.score >= thresholds.matchThreshold) {
        if (margin < thresholds.matchMargin) {
          flags.push('AMBIGUOUS_MATCH_MARGIN');
        }
        if (uniqueAnchors < thresholds.minAnchors) {
          flags.push('INSUFFICIENT_ANCHORS');
        }
      }
      if (top && topAnchorsCount < thresholds.minAnchors) {
        if (!flags.includes('INSUFFICIENT_ANCHORS')) {
          flags.push('INSUFFICIENT_ANCHORS');
        }
      }
      if (viablePartials[0].numberMismatch) {
        flags.push('NUMBER_MISMATCH');
      }
      return {
        ocrText: rawText,
        status: 'PARTIAL',
        match: null,
        candidates: viablePartials,
        suggestedFields,
        decodedBarcodes,
        flags,
        numberMismatch: viablePartials[0].numberMismatch,
      };
    }

    if (top && top.evidence.matchedTokens.length >= 4 && !topOrderOk) {
      flags.push('ORDER_MISMATCH');
    }
    return {
      ocrText: rawText,
      status: 'UNMATCHED',
      match: null,
      candidates: [],
      suggestedFields,
      decodedBarcodes,
      flags,
    };
  }

  private findBarcodeDocumentMatch(
    rawText: string,
    barcodes: DecodedBarcode[],
    docRecords: MasterRecord[],
  ): SafeMatchCandidate | null {
    if (barcodes.length === 0) return null;

    const hits: Array<{ record: MasterRecord; barcodeText: string }> = [];
    for (const bc of barcodes) {
      const codeNorm = bc.text.trim().toUpperCase();
      if (!codeNorm) continue;
      for (const rec of docRecords) {
        if (rec.code.trim().toUpperCase() === codeNorm) {
          hits.push({ record: rec, barcodeText: bc.text });
        }
      }
    }

    // Require unique document code if multiple distinct doc records scanned
    const uniqueDocIds = new Set(hits.map((h) => h.record.id));
    if (uniqueDocIds.size !== 1) return null;

    const winning = hits[0];
    const numberMismatch = this.detectNumberMismatch(rawText, winning.record);

    return {
      record: winning.record,
      score: 100,
      evidence: {
        matchedTokens: [],
        anchorTokens: [winning.barcodeText.toLowerCase()],
        matchedCodes: [winning.record.code.toUpperCase()],
        matchedRefs: [],
        matchedDates: [],
        barcodes: hits.map((h) => h.barcodeText),
        idfPrecision: 1,
        idfRecall: 1,
        ngramDice: 1,
        orderCoherence: 1,
      },
      numberMismatch,
    };
  }

  private scoreDocumentRecord(
    rawText: string,
    qNorm: string,
    qTokens: string[],
    record: MasterRecord,
    idf: IdfIndex,
  ): SafeMatchCandidate {
    const tSearchRaw = buildRecordSearchText(record);
    const tCandidatesRaw = [record.verifiedText, ...record.aliases]
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (tCandidatesRaw.length === 0 && tSearchRaw) {
      tCandidatesRaw.push(tSearchRaw);
    }

    const qAnchors = extractAnchors(rawText);
    const tAnchors = extractAnchors(`${record.code} ${tSearchRaw}`);

    const matchedCodes = qAnchors.codes.filter(
      (c) => tAnchors.codes.includes(c) || record.code.toUpperCase() === c,
    );
    const matchedRefs = qAnchors.refs.filter((r) => tAnchors.refs.includes(r));
    const matchedDates = qAnchors.dates.filter((d) =>
      tAnchors.dates.includes(d),
    );
    const numberMismatch = this.detectNumberMismatch(rawText, record);

    const qNgrams = charNgrams(qNorm, 3);
    let bestScore = -1;
    let bestEvidence: MatchEvidence | null = null;

    for (const targetRaw of tCandidatesRaw) {
      const tNorm = normalizeForMatching(targetRaw);
      const tTokens = tokenizeWords(tNorm);

      // Build occurrence index for forward-disambiguated token ordering
      const tokenPositions = new Map<string, number[]>();
      tTokens.forEach((tok, idx) => {
        const list = tokenPositions.get(tok);
        if (list) list.push(idx);
        else tokenPositions.set(tok, [idx]);
      });

      let totalQWeight = 0;
      let matchedQWeight = 0;
      const totalTWeight = tTokens.reduce((sum, t) => sum + idf.weight(t), 0);
      const matchedTargetIndices = new Set<number>();
      const matchedTokens: string[] = [];
      const anchorTokens: string[] = [];
      const matchedTSequence: number[] = [];
      let lastMatchedTIdx = -1;

      for (const qt of qTokens) {
        const qw = idf.weight(qt);
        totalQWeight += qw;

        const sim = fuzzyTokenMatch(qt, tTokens);
        if (sim <= 0) continue;

        matchedQWeight += qw * sim;
        matchedTokens.push(qt);
        if (idf.isAnchorToken(qt) && !anchorTokens.includes(qt)) {
          anchorTokens.push(qt);
        }

        // Locate best index in tTokens (prefer nearest index > lastMatchedTIdx for exact ties)
        let chosenIdx = -1;
        const exactList = tokenPositions.get(qt);
        if (exactList && exactList.length > 0) {
          const forward = exactList.find((idx) => idx > lastMatchedTIdx);
          chosenIdx = forward ?? exactList[0];
        } else {
          for (let i = 0; i < tTokens.length; i++) {
            const candidateSim = fuzzyTokenMatch(qt, [tTokens[i]]);
            if (candidateSim === sim) {
              chosenIdx = i;
              if (i > lastMatchedTIdx) break;
            }
          }
        }
        if (chosenIdx >= 0) {
          matchedTSequence.push(chosenIdx);
          matchedTargetIndices.add(chosenIdx);
          lastMatchedTIdx = chosenIdx;
        }
      }

      let matchedTWeight = 0;
      for (const idx of matchedTargetIndices) {
        matchedTWeight += idf.weight(tTokens[idx]);
      }

      const idfPrecision = totalQWeight > 0 ? matchedQWeight / totalQWeight : 0;
      const idfRecall =
        totalTWeight > 0 ? Math.min(1, matchedTWeight / totalTWeight) : 0;
      const harmonic =
        idfPrecision + idfRecall > 0
          ? (2 * idfPrecision * idfRecall) / (idfPrecision + idfRecall)
          : 0;
      const idfTokenScore =
        0.55 * harmonic + 0.45 * (0.5 * idfRecall + 0.5 * idfPrecision);

      const ngramDice = diceSimilarity(qNgrams, charNgrams(tNorm, 3));

      let orderCoherence = 0;
      if (matchedTSequence.length >= 3) {
        let adjacentInOrder = 0;
        for (let i = 0; i < matchedTSequence.length - 1; i++) {
          const diff = matchedTSequence[i + 1] - matchedTSequence[i];
          if (diff >= 1 && diff <= 3) {
            adjacentInOrder++;
          }
        }
        const bigramOrderRatio =
          adjacentInOrder / (matchedTSequence.length - 1);
        const lisRatio =
          longestIncreasingSubsequenceLength(matchedTSequence) /
          matchedTSequence.length;
        orderCoherence = 0.65 * bigramOrderRatio + 0.35 * lisRatio;
      } else if (matchedTSequence.length > 0) {
        orderCoherence = (matchedTSequence.length / 3) * 0.5;
      }

      const rawCombined =
        0.6 * idfTokenScore + 0.25 * ngramDice + 0.15 * orderCoherence;

      const anchorHits =
        matchedCodes.length + matchedRefs.length + matchedDates.length;
      const anchorBonus = Math.min(0.06, anchorHits * 0.025);

      let score = Math.min(100, Math.round((rawCombined + anchorBonus) * 100));
      if (qNorm === tNorm && qNorm.length > 0) {
        score = 100;
        orderCoherence = 1;
      } else if (matchedTokens.length >= 4 && orderCoherence < 0.45) {
        // Explicit sequence safeguard against shuffled OCR token bags
        score = Math.min(42, Math.round(score * 0.45));
      }

      if (score > bestScore) {
        bestScore = score;
        bestEvidence = {
          matchedTokens: Array.from(new Set(matchedTokens)),
          anchorTokens,
          matchedCodes,
          matchedRefs,
          matchedDates,
          barcodes: [],
          idfPrecision: Number(idfPrecision.toFixed(3)),
          idfRecall: Number(idfRecall.toFixed(3)),
          ngramDice: Number(ngramDice.toFixed(3)),
          orderCoherence: Number(orderCoherence.toFixed(3)),
        };
      }
    }

    return {
      record,
      score: Math.max(0, bestScore),
      evidence: bestEvidence ?? {
        matchedTokens: [],
        anchorTokens: [],
        matchedCodes,
        matchedRefs,
        matchedDates,
        barcodes: [],
        idfPrecision: 0,
        idfRecall: 0,
        ngramDice: 0,
        orderCoherence: 0,
      },
      numberMismatch,
    };
  }

  private detectNumberMismatch(
    rawText: string,
    record: MasterRecord,
  ): NumberMismatchDetail | undefined {
    const qNums = extractAnchors(rawText).numbers;
    const tNums = extractAnchors(
      `${record.verifiedText} ${buildRecordSearchText(record)}`,
    ).numbers;
    if (qNums.length === 0 || tNums.length === 0) return undefined;

    const qSet = new Set(qNums);
    const tSet = new Set(tNums);
    const ocrOnly = qNums.filter((n) => !tSet.has(n));
    const masterOnly = tNums.filter((n) => !qSet.has(n));

    if (ocrOnly.length > 0 && masterOnly.length > 0) {
      return { ocrOnly, masterOnly };
    }
    return undefined;
  }

  private extractSuggestedFields(
    rawText: string,
    barcodes: DecodedBarcode[],
    vocabRecords: MasterRecord[],
    highPrecisionOnly = false,
  ): SuggestedFieldMatch[] {
    if (vocabRecords.length === 0) return [];

    const suggestions = new Map<string, SuggestedFieldMatch>();
    const qNorm = normalizeForMatching(rawText);
    const qTokens = tokenizeWords(qNorm);

    // 1. Exact barcode hits against vocab records
    for (const bc of barcodes) {
      const codeUpper = bc.text.trim().toUpperCase();
      if (!codeUpper) continue;
      for (const rec of vocabRecords) {
        if (rec.code.trim().toUpperCase() === codeUpper) {
          suggestions.set(rec.id, {
            recordId: rec.id,
            code: rec.code,
            type: rec.type,
            label: rec.verifiedText,
            originalText: bc.text,
            suggestedValue: rec.verifiedText,
            fields: rec.fields,
            score: 100,
            source: 'barcode',
            evidenceTokens: [rec.code],
          });
        }
      }
    }

    // 1b. Exact printed/written item & action codes (e.g. MAT-CMT-OPC, UNIT-BAG, ACT-OUT)
    const anchorCodes = extractAnchors(rawText).codes;
    for (const codeCandidate of anchorCodes) {
      for (const rec of vocabRecords) {
        if (rec.code.trim().toUpperCase() === codeCandidate) {
          const existing = suggestions.get(rec.id);
          if (!existing || existing.score < 100) {
            suggestions.set(rec.id, {
              recordId: rec.id,
              code: rec.code,
              type: rec.type,
              label: rec.verifiedText,
              originalText: codeCandidate,
              suggestedValue: rec.verifiedText,
              fields: rec.fields,
              score: 100,
              source: 'text',
              evidenceTokens: [rec.code],
            });
          }
        }
      }
    }

    if (qTokens.length < MIN_SUGGESTION_TOKENS) {
      return Array.from(suggestions.values()).sort((a, b) => b.score - a.score);
    }

    // 2. Bilingual phrase window matching against vocab entries & aliases
    for (const rec of vocabRecords) {
      const variants = [...rec.verifiedText.split(/[|/]/), ...rec.aliases]
        .map((v) => v.trim())
        .filter((v) => v.length > 0);

      let bestHit: SuggestedFieldMatch | null = null;
      for (const variant of variants) {
        const vNorm = normalizeForMatching(variant);
        const vTokens = tokenizeWords(vNorm);
        if (vTokens.length === 0 || vTokens.length > 5) continue;
        if (vTokens.length === 1 && Array.from(vTokens[0]).length <= 2) {
          continue;
        }
        if (highPrecisionOnly && vTokens.length === 1) {
          const singleLen = Array.from(vTokens[0]).length;
          const isEthiopic = /[\u1200-\u137F]/.test(vTokens[0]);
          if (singleLen < (isEthiopic ? 3 : 4)) continue;
        }

        const winSize = vTokens.length;
        for (let i = 0; i <= qTokens.length - winSize; i++) {
          const sliceTokens = qTokens.slice(i, i + winSize);
          let sumSim = 0;
          let matchedAll = true;

          for (let j = 0; j < winSize; j++) {
            const sim = fuzzyTokenMatch(vTokens[j], [sliceTokens[j]]);
            if (sim <= 0 || (highPrecisionOnly && sim < 1)) {
              matchedAll = false;
              break;
            }
            sumSim += sim;
          }
          if (!matchedAll) continue;

          const avgSim = sumSim / winSize;
          const vDice = diceSimilarity(
            charNgrams(sliceTokens.join(' '), 3),
            charNgrams(vNorm, 3),
          );
          const score = Math.round((0.65 * avgSim + 0.35 * vDice) * 100);
          const passes = highPrecisionOnly
            ? avgSim === 1 && vDice >= 0.9 && score >= 95
            : avgSim >= 0.8 && vDice >= 0.7 && score >= 75;
          if (passes) {
            if (!bestHit || score > bestHit.score) {
              bestHit = {
                recordId: rec.id,
                code: rec.code,
                type: rec.type,
                label: rec.verifiedText,
                originalText: sliceTokens.join(' '),
                suggestedValue: rec.verifiedText,
                fields: rec.fields,
                score,
                source: 'text',
                evidenceTokens: sliceTokens,
              };
            }
          }
        }
      }

      if (bestHit) {
        const existing = suggestions.get(rec.id);
        if (!existing || bestHit.score > existing.score) {
          suggestions.set(rec.id, bestHit);
        }
      }
    }

    return Array.from(suggestions.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
  }

  private async readConfirmations(): Promise<MatchConfirmationEntry[]> {
    if (!(await this.storage.exists(CONFIRMATIONS_KEY))) {
      return [];
    }
    const raw = (await this.storage.read(CONFIRMATIONS_KEY)).toString('utf8');
    const items: MatchConfirmationEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as MatchConfirmationEntry);
      } catch {
        // Skip malformed lines cleanly
      }
    }
    return items;
  }

  async confirmPageMatch(params: {
    documentId: string;
    pageNumber: number;
    masterRecordId: string;
    decision?: 'CONFIRMED' | 'REJECTED';
    reviewerName?: string;
    note?: string;
    prisma?: PrismaService;
  }): Promise<{ confirmation: MatchConfirmationEntry; record: MasterRecord }> {
    const prisma = params.prisma ?? this.prisma;
    if (!prisma) {
      throw new Error('PrismaService is required for document confirmation');
    }

    const doc = await prisma.document.findUnique({
      where: { id: params.documentId },
      include: {
        extractions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${params.documentId} not found`);
    }

    const page = await prisma.page.findUnique({
      where: {
        documentId_number: {
          documentId: params.documentId,
          number: params.pageNumber,
        },
      },
    });
    if (!page) {
      throw new NotFoundException(
        `Page ${params.pageNumber} for document ${params.documentId} not found`,
      );
    }

    const record = await this.masterService.getRecord(params.masterRecordId);

    const latestExt = doc.extractions?.[0]?.json as
      { pages?: Array<{ pageNumber?: number; text?: string }> } | undefined;
    const ocrPage = latestExt?.pages?.find(
      (p) => p.pageNumber === params.pageNumber,
    );
    const ocrTextSnapshot =
      typeof ocrPage?.text === 'string' ? ocrPage.text : '';

    const entry: MatchConfirmationEntry = {
      id: crypto.randomUUID(),
      documentId: params.documentId,
      pageNumber: params.pageNumber,
      masterRecordId: record.id,
      masterCode: record.code,
      decision: params.decision ?? 'CONFIRMED',
      ocrTextSnapshot,
      reviewerName: params.reviewerName?.trim() || null,
      note: params.note?.trim() || null,
      savedAt: new Date().toISOString(),
    };

    const existing = await this.readConfirmations();
    existing.push(entry);
    const serialized = existing.map((e) => JSON.stringify(e)).join('\n') + '\n';
    await this.storage.save(CONFIRMATIONS_KEY, Buffer.from(serialized, 'utf8'));

    return { confirmation: entry, record };
  }

  async matchDocument(
    documentId: string,
    prismaOverride?: PrismaService,
  ): Promise<{
    documentId: string;
    pages: PageMatchResult[];
  }> {
    const prisma = prismaOverride ?? this.prisma;
    if (!prisma) {
      throw new Error('PrismaService is required for document matching');
    }

    const doc = await prisma.document.findUnique({
      where: { id: documentId },
      include: {
        pages: { orderBy: { number: 'asc' } },
        extractions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${documentId} not found`);
    }

    const latestExt = doc.extractions?.[0]?.json as
      | {
          pages?: Array<{
            pageNumber?: number;
            text?: string;
            source?: string;
          }>;
        }
      | undefined;
    const routingPages =
      (
        doc.routingInfo as {
          pages?: Array<{
            pageNumber?: number;
            routing?: { primaryConfidence?: number };
          }>;
        } | null
      )?.pages ?? [];

    const allRecords = await this.masterService.getAllRecords();
    const recordById = new Map(allRecords.map((r) => [r.id, r]));
    const confirmations = await this.readConfirmations();
    const latestConfirmationByPage = new Map<number, MatchConfirmationEntry>();
    for (const c of confirmations) {
      if (c.documentId === documentId) {
        latestConfirmationByPage.set(c.pageNumber, c);
      }
    }

    const results: PageMatchResult[] = [];
    for (const page of doc.pages) {
      const extPage = latestExt?.pages?.find(
        (p) => p.pageNumber === page.number,
      );
      const ocrText = typeof extPage?.text === 'string' ? extPage.text : '';
      const routingConfidence = routingPages.find(
        (rp) => rp.pageNumber === page.number,
      )?.routing?.primaryConfidence;

      let imageBuffer: Buffer | undefined;
      let originalImageBuffer: Buffer | undefined;
      try {
        if (
          page.originalPath &&
          !page.originalPath.toLowerCase().endsWith('.pdf') &&
          (await this.storage.exists(page.originalPath))
        ) {
          originalImageBuffer = await this.storage.read(page.originalPath);
        }
        if (await this.storage.exists(page.imagePath)) {
          imageBuffer = await this.storage.read(page.imagePath);
        }
      } catch {
        // Optional image/barcode scan falls back cleanly
      }

      const activeImageBuffer = originalImageBuffer ?? imageBuffer;
      let preDecodedBarcodes: DecodedBarcode[] | undefined;
      if (activeImageBuffer) {
        preDecodedBarcodes =
          await this.barcodeDecoder.decodeBuffer(activeImageBuffer);
      }
      if (
        (!preDecodedBarcodes || preDecodedBarcodes.length === 0) &&
        imageBuffer &&
        activeImageBuffer !== imageBuffer
      ) {
        preDecodedBarcodes =
          await this.barcodeDecoder.decodeBuffer(imageBuffer);
      }

      const pageSource: 'OCR' | 'PDF_TEXT_LAYER' =
        page.source === 'PDF_TEXT_LAYER' ? 'PDF_TEXT_LAYER' : 'OCR';

      const result = await this.matchPageText({
        ocrText,
        ocrConfidence: routingConfidence,
        pageLegibility: page.legibility,
        pageSource,
        imageBuffer: activeImageBuffer,
        decodedBarcodes: preDecodedBarcodes,
        recordsOverride: allRecords,
      });

      const confirmation = latestConfirmationByPage.get(page.number);
      if (confirmation) {
        if (confirmation.decision === 'REJECTED') {
          result.status = 'UNMATCHED';
          result.match = null;
          result.flags = Array.from(
            new Set([...result.flags, 'MANUALLY_REJECTED']),
          );
        } else if (confirmation.decision === 'CONFIRMED') {
          const confirmedRecord = recordById.get(confirmation.masterRecordId);
          if (confirmedRecord) {
            const candidateFromScore = result.candidates.find(
              (c) => c.record.id === confirmedRecord.id,
            ) ?? {
              record: confirmedRecord,
              score:
                result.match?.record.id === confirmedRecord.id
                  ? result.match.score
                  : 100,
              evidence: result.match?.evidence ?? {
                matchedTokens: [],
                anchorTokens: [],
                matchedCodes: [confirmedRecord.code],
                matchedRefs: [],
                matchedDates: [],
                barcodes: [],
                idfPrecision: 1,
                idfRecall: 1,
                ngramDice: 1,
                orderCoherence: 1,
              },
              numberMismatch: this.detectNumberMismatch(
                ocrText,
                confirmedRecord,
              ),
            };
            result.status = 'MATCHED';
            result.match = candidateFromScore;
            result.confirmedByUser = true;
            result.confirmedAt = confirmation.savedAt;
            result.flags = Array.from(
              new Set([
                ...result.flags.filter(
                  (f) =>
                    f !== 'AMBIGUOUS_MATCH_MARGIN' &&
                    f !== 'INSUFFICIENT_ANCHORS',
                ),
                'MANUALLY_CONFIRMED',
              ]),
            );
          }
        }
      }

      results.push({
        ...result,
        pageNumber: page.number,
      });
    }

    return { documentId, pages: results };
  }
}
