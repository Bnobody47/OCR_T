import { describe, expect, it } from 'vitest';
import {
  aggregateByProvider,
  computeCer,
  computeLanguageBucket,
  computeWer,
  evaluateTargets,
  formatCsvReport,
  formatMarkdownReport,
  normalizeForEvalText,
  type EvalPageRecord,
  type EvalTargets,
} from './eval.metrics.js';

describe('eval.metrics', () => {
  it('normalizes Ethiopic punctuation and whitespace cleanly', () => {
    expect(normalizeForEvalText('ሰላም፡ዓለም።   Ref  101 ')).toBe(
      'ሰላም ዓለም Ref 101',
    );
  });

  it('computes CER over Unicode code points (not UTF-16 length)', () => {
    expect(computeCer('ሰላም', 'ሰላም')).toBe(0);
    // 1 substitution out of 3 Ethiopic code points = 1/3
    expect(computeCer('ሰላም', 'ሰለም')).toBeCloseTo(1 / 3, 4);
  });

  it('computes WER after normalizing Ethiopic wordspace and whitespace', () => {
    expect(computeWer('የእቃ፡ማውጫ።', 'የእቃ ማውጫ')).toBe(0);
    expect(computeWer('50 bags cement', '50 boxes cement')).toBeCloseTo(
      1 / 3,
      4,
    );
  });

  it('classifies language buckets and aggregates slices + flag recall', () => {
    expect(computeLanguageBucket(['am'])).toBe('am');
    expect(computeLanguageBucket(['en'])).toBe('en');
    expect(computeLanguageBucket(['am', 'en'])).toBe('mixed');

    const records: EvalPageRecord[] = [
      {
        documentId: 'doc-1',
        pageNumber: 1,
        provider: 'cascade',
        gtText: 'Ref 100',
        predText: 'Ref 100',
        gtKind: 'printed',
        predKind: 'printed',
        gtLanguages: ['en'],
        predLanguages: ['en'],
        flags: [],
        latencyMs: 120,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        escalated: false,
      },
      {
        documentId: 'doc-2',
        pageNumber: 1,
        provider: 'cascade',
        gtText: 'የእጅ ጽሑፍ',
        predText: 'የእጅ ጽሁፍ',
        gtKind: 'handwritten',
        predKind: 'handwritten',
        gtLanguages: ['am'],
        predLanguages: ['am'],
        flags: ['HANDWRITING_DETECTED'],
        latencyMs: 950,
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
        escalated: true,
      },
    ];

    const summaries = aggregateByProvider(records);
    expect(summaries).toHaveLength(1);
    const s = summaries[0];
    expect(s.overall.pageCount).toBe(2);
    expect(s.overall.wrongPages).toBe(1);
    expect(s.overall.flaggedWrongPages).toBe(1);
    expect(s.overall.flagRecall).toBe(1);
    expect(s.overall.escalationRate).toBe(0.5);
    expect(s.overall.totalTokens).toBe(1050);
    expect(s.byKind.printed.cer).toBe(0);
    expect(s.byKind.handwritten.flagRecall).toBe(1);
    expect(s.byLanguage.am.pageCount).toBe(1);
    expect(s.byLanguage.en.pageCount).toBe(1);

    const targets: EvalTargets = {
      overall: {
        maxCer: 0.25,
        maxWer: 0.5,
        minKindAccuracy: 0.9,
        minLanguageAccuracy: 0.9,
        minFlagRecall: 0.9,
      },
    };
    const checks = evaluateTargets(summaries, targets);
    expect(checks[0].passed).toBe(true);

    const md = formatMarkdownReport(summaries, checks, './eval/dataset');
    expect(md).toContain('| cascade | 2 |');
    const csv = formatCsvReport(summaries);
    expect(csv).toContain('cascade,overall,overall,2');
  });
});
