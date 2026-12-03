import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import { z } from 'zod';
import type { MasterRecord } from '../master/master-library.types.js';
import type { SafeMatchStatus } from '../master/safe-matcher.service.js';
import type { DocumentKind } from '../ocr/ocr-provider.interface.js';
import type { EvalTargets, LanguageBucket } from './eval.metrics.js';

export const MASTER_QUERY_CATEGORIES = [
  'positive',
  'negative_unrelated',
  'negative_garbage',
  'negative_shuffled',
] as const;

export type MasterQueryCategory = (typeof MASTER_QUERY_CATEGORIES)[number];

export const masterQueryGroundTruthSchema = z
  .object({
    expectedRecordCode: z.string().trim().min(1).nullable(),
    category: z.enum(MASTER_QUERY_CATEGORIES).default('positive'),
    kind: z
      .enum(['printed', 'handwritten', 'mixed', 'unknown'])
      .optional()
      .default('handwritten'),
    language: z
      .enum(['am', 'en', 'mixed', 'other'])
      .optional()
      .default('mixed'),
    languageHints: z
      .array(z.string().trim().min(1))
      .optional()
      .default(['am', 'en']),
    ocrTextOverride: z.string().optional(),
    ocrConfidence: z.number().min(0).max(100).optional(),
    notes: z.string().optional(),
  })
  .refine(
    (v) =>
      v.category === 'positive'
        ? v.expectedRecordCode !== null && v.expectedRecordCode.length > 0
        : true,
    {
      message:
        'Positive master queries must specify non-empty expectedRecordCode',
    },
  );

export type MasterQueryGroundTruth = z.infer<
  typeof masterQueryGroundTruthSchema
>;

export interface MasterEvalQueryResult {
  id: string;
  category: MasterQueryCategory;
  kind: DocumentKind;
  language: LanguageBucket;
  expectedRecordCode: string | null;
  predictedStatus: SafeMatchStatus;
  predictedCode: string | null;
  topCandidateCode: string | null;
  score: number | null;
  flags: string[];
  latencyMs: number;
  isFalseMatch: boolean;
  isGarbageFalseMatch: boolean;
  isTop1Matched: boolean;
  isTop1Candidate: boolean;
  isAbstainedCleanly: boolean;
}

export interface MasterEvalGroupMetrics {
  group: string;
  totalQueries: number;
  positiveQueries: number;
  negativeQueries: number;
  garbageQueries: number;
  top1MatchedCount: number;
  top1CandidateCount: number;
  top1Accuracy: number | null;
  top1CandidateRecall: number | null;
  falseMatchCount: number;
  falseMatchRate: number;
  garbageFalseMatchCount: number;
  garbageFalseMatchRate: number | null;
  negativeAbstainedCount: number;
  abstentionRateOnNegative: number | null;
  partialCount: number;
  unreliableCount: number;
  avgLatencyMs: number;
  p95LatencyMs: number;
}

export interface LeakageViolation {
  recordId: string;
  recordCode: string;
  sourceImageFilename: string;
  evalFile: string;
  sha256: string;
}

export interface MasterEvalSummary {
  overall: MasterEvalGroupMetrics;
  byKind: Record<string, MasterEvalGroupMetrics>;
  byLanguage: Record<string, MasterEvalGroupMetrics>;
  results: MasterEvalQueryResult[];
  leakageViolations: LeakageViolation[];
}

export interface MasterTargetCheckResult {
  passed: boolean;
  failures: string[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

export function buildMasterQueryResult(params: {
  id: string;
  gt: MasterQueryGroundTruth;
  predictedStatus: SafeMatchStatus;
  predictedCode: string | null;
  topCandidateCode: string | null;
  score: number | null;
  flags: string[];
  latencyMs: number;
}): MasterEvalQueryResult {
  const expected = params.gt.expectedRecordCode
    ? params.gt.expectedRecordCode.trim().toUpperCase()
    : null;
  const pred = params.predictedCode
    ? params.predictedCode.trim().toUpperCase()
    : null;
  const topCand = params.topCandidateCode
    ? params.topCandidateCode.trim().toUpperCase()
    : null;

  const isPositive = params.gt.category === 'positive';
  const isGarbage =
    params.gt.category === 'negative_garbage' ||
    params.gt.category === 'negative_shuffled';

  const isTop1Matched =
    isPositive &&
    expected !== null &&
    params.predictedStatus === 'MATCHED' &&
    pred === expected;
  const isTop1Candidate =
    isPositive &&
    expected !== null &&
    (pred === expected || topCand === expected);

  const isFalseMatch =
    params.predictedStatus === 'MATCHED' &&
    (expected === null || pred !== expected);

  const isGarbageFalseMatch = isGarbage && params.predictedStatus === 'MATCHED';
  const isAbstainedCleanly =
    !isPositive &&
    (params.predictedStatus === 'UNMATCHED' ||
      params.predictedStatus === 'OCR_UNRELIABLE');

  return {
    id: params.id,
    category: params.gt.category,
    kind: params.gt.kind,
    language: params.gt.language,
    expectedRecordCode: expected,
    predictedStatus: params.predictedStatus,
    predictedCode: pred,
    topCandidateCode: topCand,
    score: params.score,
    flags: params.flags,
    latencyMs: params.latencyMs,
    isFalseMatch,
    isGarbageFalseMatch,
    isTop1Matched,
    isTop1Candidate,
    isAbstainedCleanly,
  };
}

export function summarizeMasterGroup(
  group: string,
  results: MasterEvalQueryResult[],
): MasterEvalGroupMetrics {
  const totalQueries = results.length;
  if (totalQueries === 0) {
    return {
      group,
      totalQueries: 0,
      positiveQueries: 0,
      negativeQueries: 0,
      garbageQueries: 0,
      top1MatchedCount: 0,
      top1CandidateCount: 0,
      top1Accuracy: null,
      top1CandidateRecall: null,
      falseMatchCount: 0,
      falseMatchRate: 0,
      garbageFalseMatchCount: 0,
      garbageFalseMatchRate: null,
      negativeAbstainedCount: 0,
      abstentionRateOnNegative: null,
      partialCount: 0,
      unreliableCount: 0,
      avgLatencyMs: 0,
      p95LatencyMs: 0,
    };
  }

  let positiveQueries = 0;
  let negativeQueries = 0;
  let garbageQueries = 0;
  let top1MatchedCount = 0;
  let top1CandidateCount = 0;
  let falseMatchCount = 0;
  let garbageFalseMatchCount = 0;
  let negativeAbstainedCount = 0;
  let partialCount = 0;
  let unreliableCount = 0;

  const latencies: number[] = [];
  let latencySum = 0;

  for (const r of results) {
    if (r.category === 'positive') {
      positiveQueries++;
      if (r.isTop1Matched) top1MatchedCount++;
      if (r.isTop1Candidate) top1CandidateCount++;
    } else {
      negativeQueries++;
      if (r.isAbstainedCleanly) negativeAbstainedCount++;
      if (
        r.category === 'negative_garbage' ||
        r.category === 'negative_shuffled'
      ) {
        garbageQueries++;
        if (r.isGarbageFalseMatch) garbageFalseMatchCount++;
      }
    }

    if (r.isFalseMatch) falseMatchCount++;
    if (r.predictedStatus === 'PARTIAL') partialCount++;
    if (r.predictedStatus === 'OCR_UNRELIABLE') unreliableCount++;

    latencies.push(r.latencyMs);
    latencySum += r.latencyMs;
  }

  latencies.sort((a, b) => a - b);

  return {
    group,
    totalQueries,
    positiveQueries,
    negativeQueries,
    garbageQueries,
    top1MatchedCount,
    top1CandidateCount,
    top1Accuracy:
      positiveQueries > 0 ? top1MatchedCount / positiveQueries : null,
    top1CandidateRecall:
      positiveQueries > 0 ? top1CandidateCount / positiveQueries : null,
    falseMatchCount,
    falseMatchRate: falseMatchCount / totalQueries,
    garbageFalseMatchCount,
    garbageFalseMatchRate:
      garbageQueries > 0 ? garbageFalseMatchCount / garbageQueries : null,
    negativeAbstainedCount,
    abstentionRateOnNegative:
      negativeQueries > 0 ? negativeAbstainedCount / negativeQueries : null,
    partialCount,
    unreliableCount,
    avgLatencyMs: latencySum / totalQueries,
    p95LatencyMs: percentile(latencies, 95),
  };
}

export async function findMasterLeakageViolations(
  masterRecords: MasterRecord[],
  evalFilePaths: string[],
): Promise<LeakageViolation[]> {
  const byHash = new Map<
    string,
    Array<{ recordId: string; recordCode: string; filename: string }>
  >();

  for (const rec of masterRecords) {
    for (const img of rec.sourceImages) {
      const hash = img.sha256.trim().toLowerCase();
      if (!hash) continue;
      const list = byHash.get(hash) ?? [];
      list.push({
        recordId: rec.id,
        recordCode: rec.code,
        filename: img.filename,
      });
      byHash.set(hash, list);
    }
  }

  if (byHash.size === 0 || evalFilePaths.length === 0) {
    return [];
  }

  const violations: LeakageViolation[] = [];
  for (const filePath of evalFilePaths) {
    const buf = await fs.readFile(filePath);
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const hits = byHash.get(sha256);
    if (!hits) continue;
    for (const hit of hits) {
      violations.push({
        recordId: hit.recordId,
        recordCode: hit.recordCode,
        sourceImageFilename: hit.filename,
        evalFile: filePath,
        sha256,
      });
    }
  }
  return violations;
}

export function summarizeMasterEval(
  results: MasterEvalQueryResult[],
  leakageViolations: LeakageViolation[] = [],
): MasterEvalSummary {
  const byKindMap = new Map<string, MasterEvalQueryResult[]>();
  const byLangMap = new Map<string, MasterEvalQueryResult[]>();

  for (const r of results) {
    const kList = byKindMap.get(r.kind) ?? [];
    kList.push(r);
    byKindMap.set(r.kind, kList);

    const lList = byLangMap.get(r.language) ?? [];
    lList.push(r);
    byLangMap.set(r.language, lList);
  }

  const byKind: Record<string, MasterEvalGroupMetrics> = {};
  for (const [k, list] of [...byKindMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    byKind[k] = summarizeMasterGroup(`kind:${k}`, list);
  }

  const byLanguage: Record<string, MasterEvalGroupMetrics> = {};
  for (const [l, list] of [...byLangMap.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    byLanguage[l] = summarizeMasterGroup(`lang:${l}`, list);
  }

  return {
    overall: summarizeMasterGroup('overall', results),
    byKind,
    byLanguage,
    results,
    leakageViolations,
  };
}

export function evaluateMasterTargets(
  summary: MasterEvalSummary,
  targets: EvalTargets,
): MasterTargetCheckResult {
  const failures: string[] = [];

  for (const v of summary.leakageViolations) {
    failures.push(
      `TEST_LEAKAGE_DETECTED: eval file "${v.evalFile}" shares SHA-256 ${v.sha256} with Master record ${v.recordCode} image "${v.sourceImageFilename}"`,
    );
  }

  const tm = targets.masterMatching;
  if (!tm || summary.overall.totalQueries === 0) {
    return { passed: failures.length === 0, failures };
  }

  const o = summary.overall;
  if (
    tm.minTop1Accuracy !== undefined &&
    o.top1Accuracy !== null &&
    o.top1Accuracy < tm.minTop1Accuracy
  ) {
    failures.push(
      `master top1Accuracy ${(o.top1Accuracy * 100).toFixed(1)}% < ${(tm.minTop1Accuracy * 100).toFixed(1)}%`,
    );
  }
  if (
    tm.maxFalseMatchRate !== undefined &&
    o.falseMatchRate > tm.maxFalseMatchRate
  ) {
    failures.push(
      `master falseMatchRate ${(o.falseMatchRate * 100).toFixed(1)}% > ${(tm.maxFalseMatchRate * 100).toFixed(1)}%`,
    );
  }
  if (
    tm.maxGarbageFalseMatchRate !== undefined &&
    o.garbageFalseMatchRate !== null &&
    o.garbageFalseMatchRate > tm.maxGarbageFalseMatchRate
  ) {
    failures.push(
      `master garbageFalseMatchRate ${(o.garbageFalseMatchRate * 100).toFixed(1)}% > ${(tm.maxGarbageFalseMatchRate * 100).toFixed(1)}%`,
    );
  }
  if (
    tm.minAbstentionRateOnNegative !== undefined &&
    o.abstentionRateOnNegative !== null &&
    o.abstentionRateOnNegative < tm.minAbstentionRateOnNegative
  ) {
    failures.push(
      `master negative abstentionRate ${(o.abstentionRateOnNegative * 100).toFixed(1)}% < ${(tm.minAbstentionRateOnNegative * 100).toFixed(1)}%`,
    );
  }

  return { passed: failures.length === 0, failures };
}

function pct(val: number | null): string {
  if (val === null) return 'n/a';
  return `${(val * 100).toFixed(1)}%`;
}

export function formatMasterMarkdownReport(
  summary: MasterEvalSummary,
  check: MasterTargetCheckResult,
  queriesDir: string,
): string {
  const o = summary.overall;
  const lines: string[] = [
    '# Master Library Safe-Matching Evaluation Report',
    '',
    `- **Generated at:** ${new Date().toISOString()}`,
    `- **Queries directory:** \`${queriesDir}\``,
    `- **Leakage check (SHA-256):** ${summary.leakageViolations.length === 0 ? 'CLEAN (0 overlaps)' : `FAILED (${summary.leakageViolations.length} overlaps)`}`,
    `- **Target verdict:** **${check.passed ? 'PASS' : 'FAIL'}**`,
    '',
    '## Overall Summary',
    '',
    '| Queries | Positives | Negatives | Top-1 Acc | False Match Rate | Garbage False Match | Neg Abstention | Partial | Unreliable | P95 (ms) |',
    '|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    `| ${o.totalQueries} | ${o.positiveQueries} | ${o.negativeQueries} | ${pct(o.top1Accuracy)} | ${pct(o.falseMatchRate)} | ${pct(o.garbageFalseMatchRate)} | ${pct(o.abstentionRateOnNegative)} | ${o.partialCount} | ${o.unreliableCount} | ${Math.round(o.p95LatencyMs)} |`,
  ];

  const slices = [
    ...Object.values(summary.byKind),
    ...Object.values(summary.byLanguage),
  ];
  if (slices.length > 0) {
    lines.push('', '## Breakdown by Kind & Language', '');
    lines.push(
      '| Slice | Queries | Positives | Negatives | Top-1 Acc | False Match Rate | Neg Abstention |',
      '|---|---:|---:|---:|---:|---:|---:|',
    );
    for (const g of slices) {
      lines.push(
        `| ${g.group} | ${g.totalQueries} | ${g.positiveQueries} | ${g.negativeQueries} | ${pct(g.top1Accuracy)} | ${pct(g.falseMatchRate)} | ${pct(g.abstentionRateOnNegative)} |`,
      );
    }
  }

  if (check.failures.length > 0) {
    lines.push('', '## Target & Leakage Failures', '');
    for (const f of check.failures) {
      lines.push(`- ${f}`);
    }
  }

  lines.push('', '## Per-Query Results', '');
  lines.push(
    '| Query ID | Category | Kind | Lang | Expected | Status | Predicted | Score | Flags |',
    '|---|---|---|---|---|---|---|---:|---|',
  );
  for (const r of summary.results) {
    lines.push(
      `| ${r.id} | ${r.category} | ${r.kind} | ${r.language} | ${r.expectedRecordCode ?? '(none)'} | ${r.predictedStatus} | ${r.predictedCode ?? (r.topCandidateCode ? `cand:${r.topCandidateCode}` : '-')} | ${r.score ?? '-'} | ${r.flags.join(', ') || '-'} |`,
    );
  }

  return `${lines.join('\n')}\n`;
}

export function formatMasterCsvReport(summary: MasterEvalSummary): string {
  const header = [
    'slice',
    'total_queries',
    'positive_queries',
    'negative_queries',
    'top1_accuracy',
    'top1_candidate_recall',
    'false_match_rate',
    'garbage_false_match_rate',
    'abstention_rate_on_negative',
    'avg_latency_ms',
    'p95_latency_ms',
  ].join(',');

  const formatRow = (g: MasterEvalGroupMetrics) =>
    [
      g.group,
      g.totalQueries,
      g.positiveQueries,
      g.negativeQueries,
      g.top1Accuracy === null ? '' : g.top1Accuracy.toFixed(4),
      g.top1CandidateRecall === null ? '' : g.top1CandidateRecall.toFixed(4),
      g.falseMatchRate.toFixed(4),
      g.garbageFalseMatchRate === null
        ? ''
        : g.garbageFalseMatchRate.toFixed(4),
      g.abstentionRateOnNegative === null
        ? ''
        : g.abstentionRateOnNegative.toFixed(4),
      Math.round(g.avgLatencyMs),
      Math.round(g.p95LatencyMs),
    ].join(',');

  const rows = [
    header,
    formatRow(summary.overall),
    ...Object.values(summary.byKind).map(formatRow),
    ...Object.values(summary.byLanguage).map(formatRow),
  ];

  return `${rows.join('\n')}\n`;
}
