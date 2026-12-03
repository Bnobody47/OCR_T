import type { DocumentKind } from '../ocr/ocr-provider.interface.js';

export type LanguageBucket = 'am' | 'en' | 'mixed' | 'other';

export interface EvalPageRecord {
  documentId: string;
  pageNumber: number;
  provider: string;
  gtText: string;
  predText: string;
  gtKind: DocumentKind;
  predKind: DocumentKind;
  gtLanguages: string[];
  predLanguages: string[];
  flags: string[];
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  escalated?: boolean;
}

export interface EvalGroupMetrics {
  group: string;
  pageCount: number;
  cer: number;
  wer: number;
  kindAccuracy: number;
  languageAccuracy: number;
  flagRecall: number | null;
  wrongPages: number;
  flaggedWrongPages: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalTokens: number;
  escalationRate: number;
}

export interface EvalTargets {
  overall: {
    maxCer: number;
    maxWer: number;
    minKindAccuracy: number;
    minLanguageAccuracy: number;
    minFlagRecall: number;
  };
  byKind?: Partial<
    Record<
      DocumentKind,
      { maxCer?: number; maxWer?: number; minFlagRecall?: number }
    >
  >;
  byLanguage?: Partial<
    Record<LanguageBucket, { maxCer?: number; maxWer?: number }>
  >;
  profiles?: {
    inventory_letter?: {
      minQuantityAccuracy?: number;
      minItemNameMatchRate?: number;
      minUnitAccuracy?: number;
      minDateAccuracy?: number;
    };
  };
  masterMatching?: {
    minTop1Accuracy?: number;
    maxFalseMatchRate?: number;
    maxGarbageFalseMatchRate?: number;
    minAbstentionRateOnNegative?: number;
  };
}

export interface TargetCheckResult {
  provider: string;
  passed: boolean;
  failures: string[];
}

const ETHIOPIC_PUNCT_REGEX = /[\u1361-\u1368]/gu;

export function normalizeForEvalText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/\u1361/g, ' ')
    .replace(ETHIOPIC_PUNCT_REGEX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function toCodePoints(text: string): string[] {
  return Array.from(normalizeForEvalText(text));
}

export function levenshtein<T>(a: readonly T[], b: readonly T[]): number {
  const n = a.length;
  const m = b.length;
  if (n === 0) return m;
  if (m === 0) return n;

  let prev = Array.from({ length: m + 1 }, (_v, idx) => idx);
  let curr = Array.from({ length: m + 1 }, () => 0);

  for (let i = 1; i <= n; i++) {
    curr[0] = i;
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[m];
}

export function computeCer(reference: string, hypothesis: string): number {
  const refChars = toCodePoints(reference);
  const hypChars = toCodePoints(hypothesis);
  if (refChars.length === 0) {
    return hypChars.length === 0 ? 0 : 1;
  }
  return levenshtein(refChars, hypChars) / refChars.length;
}

export function computeWer(reference: string, hypothesis: string): number {
  const refNorm = normalizeForEvalText(reference);
  const hypNorm = normalizeForEvalText(hypothesis);
  const refWords = refNorm ? refNorm.split(' ') : [];
  const hypWords = hypNorm ? hypNorm.split(' ') : [];
  if (refWords.length === 0) {
    return hypWords.length === 0 ? 0 : 1;
  }
  return levenshtein(refWords, hypWords) / refWords.length;
}

export function computeLanguageBucket(languages: string[]): LanguageBucket {
  const set = new Set(languages.map((l) => l.toLowerCase()));
  const hasAm = set.has('am');
  const hasEn = set.has('en');
  if (hasAm && hasEn) return 'mixed';
  if (hasAm) return 'am';
  if (hasEn) return 'en';
  return 'other';
}

export function languagesMatch(gt: string[], pred: string[]): boolean {
  const gtSet = new Set(gt.map((l) => l.toLowerCase()));
  const predSet = new Set(pred.map((l) => l.toLowerCase()));
  if (gtSet.size !== predSet.size) return false;
  for (const item of gtSet) {
    if (!predSet.has(item)) return false;
  }
  return true;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx];
}

export function summarizeGroup(
  group: string,
  records: EvalPageRecord[],
): EvalGroupMetrics {
  const count = records.length;
  if (count === 0) {
    return {
      group,
      pageCount: 0,
      cer: 0,
      wer: 0,
      kindAccuracy: 0,
      languageAccuracy: 0,
      flagRecall: null,
      wrongPages: 0,
      flaggedWrongPages: 0,
      avgLatencyMs: 0,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      totalTokens: 0,
      escalationRate: 0,
    };
  }

  let totalCharDist = 0;
  let totalRefChars = 0;
  let totalWordDist = 0;
  let totalRefWords = 0;
  let kindMatches = 0;
  let langMatches = 0;
  let wrongPages = 0;
  let flaggedWrongPages = 0;
  let totalLatency = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  let escalatedCount = 0;
  const latencies: number[] = [];

  for (const r of records) {
    const refChars = toCodePoints(r.gtText);
    const hypChars = toCodePoints(r.predText);
    const charDist = levenshtein(refChars, hypChars);
    totalCharDist += charDist;
    totalRefChars += Math.max(1, refChars.length);

    const refNorm = normalizeForEvalText(r.gtText);
    const hypNorm = normalizeForEvalText(r.predText);
    const refWords = refNorm ? refNorm.split(' ') : [];
    const hypWords = hypNorm ? hypNorm.split(' ') : [];
    const wordDist = levenshtein(refWords, hypWords);
    totalWordDist += wordDist;
    totalRefWords += Math.max(1, refWords.length);

    const kindOk = r.gtKind === r.predKind;
    const langOk = languagesMatch(r.gtLanguages, r.predLanguages);
    if (kindOk) kindMatches++;
    if (langOk) langMatches++;

    const isWrong = charDist > 0 || !kindOk || !langOk;
    if (isWrong) {
      wrongPages++;
      if (r.flags.length > 0) {
        flaggedWrongPages++;
      }
    }

    latencies.push(r.latencyMs);
    totalLatency += r.latencyMs;
    totalInputTokens += r.inputTokens;
    totalOutputTokens += r.outputTokens;
    totalTokens += r.totalTokens;
    if (r.escalated) escalatedCount++;
  }

  latencies.sort((a, b) => a - b);

  return {
    group,
    pageCount: count,
    cer: totalRefChars > 0 ? totalCharDist / totalRefChars : 0,
    wer: totalRefWords > 0 ? totalWordDist / totalRefWords : 0,
    kindAccuracy: kindMatches / count,
    languageAccuracy: langMatches / count,
    flagRecall: wrongPages > 0 ? flaggedWrongPages / wrongPages : null,
    wrongPages,
    flaggedWrongPages,
    avgLatencyMs: totalLatency / count,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    totalInputTokens,
    totalOutputTokens,
    totalTokens,
    escalationRate: escalatedCount / count,
  };
}

export interface ProviderEvalSummary {
  provider: string;
  overall: EvalGroupMetrics;
  byKind: Record<string, EvalGroupMetrics>;
  byLanguage: Record<string, EvalGroupMetrics>;
}

export function aggregateByProvider(
  records: EvalPageRecord[],
): ProviderEvalSummary[] {
  const providers = [...new Set(records.map((r) => r.provider))];
  return providers.map((provider) => {
    const rows = records.filter((r) => r.provider === provider);
    const overall = summarizeGroup('overall', rows);

    const byKind: Record<string, EvalGroupMetrics> = {};
    for (const kind of [
      'printed',
      'handwritten',
      'mixed',
      'unknown',
    ] as const) {
      const subset = rows.filter((r) => r.gtKind === kind);
      if (subset.length > 0) {
        byKind[kind] = summarizeGroup(kind, subset);
      }
    }

    const byLanguage: Record<string, EvalGroupMetrics> = {};
    for (const bucket of ['am', 'en', 'mixed', 'other'] as const) {
      const subset = rows.filter(
        (r) => computeLanguageBucket(r.gtLanguages) === bucket,
      );
      if (subset.length > 0) {
        byLanguage[bucket] = summarizeGroup(bucket, subset);
      }
    }

    return { provider, overall, byKind, byLanguage };
  });
}

export function evaluateTargets(
  summaries: ProviderEvalSummary[],
  targets: EvalTargets,
): TargetCheckResult[] {
  return summaries.map((summary) => {
    const failures: string[] = [];
    const { overall } = summary;

    if (overall.cer > targets.overall.maxCer) {
      failures.push(
        `overall CER ${(overall.cer * 100).toFixed(2)}% > ${(targets.overall.maxCer * 100).toFixed(2)}%`,
      );
    }
    if (overall.wer > targets.overall.maxWer) {
      failures.push(
        `overall WER ${(overall.wer * 100).toFixed(2)}% > ${(targets.overall.maxWer * 100).toFixed(2)}%`,
      );
    }
    if (overall.kindAccuracy < targets.overall.minKindAccuracy) {
      failures.push(
        `overall kindAccuracy ${(overall.kindAccuracy * 100).toFixed(1)}% < ${(targets.overall.minKindAccuracy * 100).toFixed(1)}%`,
      );
    }
    if (overall.languageAccuracy < targets.overall.minLanguageAccuracy) {
      failures.push(
        `overall languageAccuracy ${(overall.languageAccuracy * 100).toFixed(1)}% < ${(targets.overall.minLanguageAccuracy * 100).toFixed(1)}%`,
      );
    }
    if (
      overall.flagRecall !== null &&
      overall.flagRecall < targets.overall.minFlagRecall
    ) {
      failures.push(
        `overall flagRecall ${(overall.flagRecall * 100).toFixed(1)}% < ${(targets.overall.minFlagRecall * 100).toFixed(1)}%`,
      );
    }

    if (targets.byKind) {
      for (const [kind, rule] of Object.entries(targets.byKind)) {
        const group = summary.byKind[kind];
        if (!group || !rule) continue;
        if (rule.maxCer !== undefined && group.cer > rule.maxCer) {
          failures.push(
            `${kind} CER ${(group.cer * 100).toFixed(2)}% > ${(rule.maxCer * 100).toFixed(2)}%`,
          );
        }
        if (rule.maxWer !== undefined && group.wer > rule.maxWer) {
          failures.push(
            `${kind} WER ${(group.wer * 100).toFixed(2)}% > ${(rule.maxWer * 100).toFixed(2)}%`,
          );
        }
        if (
          rule.minFlagRecall !== undefined &&
          group.flagRecall !== null &&
          group.flagRecall < rule.minFlagRecall
        ) {
          failures.push(
            `${kind} flagRecall ${(group.flagRecall * 100).toFixed(1)}% < ${(rule.minFlagRecall * 100).toFixed(1)}%`,
          );
        }
      }
    }

    if (targets.byLanguage) {
      for (const [lang, rule] of Object.entries(targets.byLanguage)) {
        const group = summary.byLanguage[lang];
        if (!group || !rule) continue;
        if (rule.maxCer !== undefined && group.cer > rule.maxCer) {
          failures.push(
            `${lang} CER ${(group.cer * 100).toFixed(2)}% > ${(rule.maxCer * 100).toFixed(2)}%`,
          );
        }
        if (rule.maxWer !== undefined && group.wer > rule.maxWer) {
          failures.push(
            `${lang} WER ${(group.wer * 100).toFixed(2)}% > ${(rule.maxWer * 100).toFixed(2)}%`,
          );
        }
      }
    }

    return {
      provider: summary.provider,
      passed: failures.length === 0,
      failures,
    };
  });
}

function pct(value: number | null): string {
  if (value === null) return 'N/A';
  return `${(value * 100).toFixed(1)}%`;
}

export function formatMarkdownReport(
  summaries: ProviderEvalSummary[],
  checks: TargetCheckResult[],
  datasetDir: string,
): string {
  const lines: string[] = [
    '# OCR Evaluation Report',
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Dataset:** \`${datasetDir}\``,
    '',
    '## Overall Summary',
    '',
    '| Provider | Pages | CER | WER | Kind Acc | Lang Acc | Flag Recall | p50 (ms) | p95 (ms) | Tokens | Escalation | Target |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|',
  ];

  for (const s of summaries) {
    const check = checks.find((c) => c.provider === s.provider);
    const o = s.overall;
    lines.push(
      `| ${s.provider} | ${o.pageCount} | ${pct(o.cer)} | ${pct(o.wer)} | ${pct(o.kindAccuracy)} | ${pct(o.languageAccuracy)} | ${pct(o.flagRecall)} | ${Math.round(o.p50LatencyMs)} | ${Math.round(o.p95LatencyMs)} | ${o.totalTokens} | ${pct(o.escalationRate)} | ${check?.passed ? 'PASS' : 'FAIL'} |`,
    );
  }

  for (const s of summaries) {
    lines.push('', `## Breakdown: \`${s.provider}\``, '');
    lines.push(
      '| Slice | Pages | CER | WER | Kind Acc | Lang Acc | Flag Recall | Avg Latency (ms) |',
      '|---|---:|---:|---:|---:|---:|---:|---:|',
    );
    for (const g of [
      ...Object.values(s.byKind),
      ...Object.values(s.byLanguage),
    ]) {
      lines.push(
        `| ${g.group} | ${g.pageCount} | ${pct(g.cer)} | ${pct(g.wer)} | ${pct(g.kindAccuracy)} | ${pct(g.languageAccuracy)} | ${pct(g.flagRecall)} | ${Math.round(g.avgLatencyMs)} |`,
      );
    }

    const check = checks.find((c) => c.provider === s.provider);
    if (check && check.failures.length > 0) {
      lines.push('', '**Target Failures:**');
      for (const f of check.failures) {
        lines.push(`- ${f}`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export function formatCsvReport(summaries: ProviderEvalSummary[]): string {
  const header = [
    'provider',
    'slice_type',
    'slice',
    'pages',
    'cer',
    'wer',
    'kind_accuracy',
    'language_accuracy',
    'flag_recall',
    'wrong_pages',
    'flagged_wrong_pages',
    'avg_latency_ms',
    'p50_latency_ms',
    'p95_latency_ms',
    'total_input_tokens',
    'total_output_tokens',
    'total_tokens',
    'escalation_rate',
  ].join(',');

  const rows: string[] = [header];
  const pushRow = (
    provider: string,
    sliceType: string,
    g: EvalGroupMetrics,
  ) => {
    rows.push(
      [
        provider,
        sliceType,
        g.group,
        g.pageCount,
        g.cer.toFixed(4),
        g.wer.toFixed(4),
        g.kindAccuracy.toFixed(4),
        g.languageAccuracy.toFixed(4),
        g.flagRecall === null ? '' : g.flagRecall.toFixed(4),
        g.wrongPages,
        g.flaggedWrongPages,
        Math.round(g.avgLatencyMs),
        Math.round(g.p50LatencyMs),
        Math.round(g.p95LatencyMs),
        g.totalInputTokens,
        g.totalOutputTokens,
        g.totalTokens,
        g.escalationRate.toFixed(4),
      ].join(','),
    );
  };

  for (const s of summaries) {
    pushRow(s.provider, 'overall', s.overall);
    for (const g of Object.values(s.byKind)) {
      pushRow(s.provider, 'kind', g);
    }
    for (const g of Object.values(s.byLanguage)) {
      pushRow(s.provider, 'language', g);
    }
  }

  return `${rows.join('\n')}\n`;
}
