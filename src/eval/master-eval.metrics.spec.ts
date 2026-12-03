import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EvalTargets } from './eval.metrics.js';
import {
  buildMasterQueryResult,
  evaluateMasterTargets,
  findMasterLeakageViolations,
  formatMasterCsvReport,
  formatMasterMarkdownReport,
  summarizeMasterEval,
} from './master-eval.metrics.js';
import type { MasterRecord } from '../master/master-library.types.js';

describe('master-eval.metrics', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('detects SHA-256 test leakage when an eval image matches a master sourceImage', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'master-leak-'));
    tempDirs.push(tmpDir);

    const leakedBytes = Buffer.from('same-letter-photo-bytes');
    const cleanBytes = Buffer.from('held-out-different-photo');
    const leakedSha = crypto
      .createHash('sha256')
      .update(leakedBytes)
      .digest('hex');

    const leakedFile = path.join(tmpDir, 'eval-copy.jpg');
    const cleanFile = path.join(tmpDir, 'eval-clean.jpg');
    await fs.writeFile(leakedFile, leakedBytes);
    await fs.writeFile(cleanFile, cleanBytes);

    const masterRecords: MasterRecord[] = [
      {
        id: 'rec-1',
        code: 'LTR-001',
        type: 'letter',
        language: 'am',
        verifiedText: 'Sample letter',
        fields: {},
        sourceImages: [
          {
            id: 'img-1',
            filename: 'original.jpg',
            mimeType: 'image/jpeg',
            storagePath: 'master/images/rec-1/img-1.jpg',
            sha256: leakedSha,
            addedAt: '2026-12-01T00:00:00.000Z',
          },
        ],
        aliases: [],
        tags: [],
        source: 'manual',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];

    const cleanOnly = await findMasterLeakageViolations(masterRecords, [
      cleanFile,
    ]);
    expect(cleanOnly).toEqual([]);

    const violations = await findMasterLeakageViolations(masterRecords, [
      cleanFile,
      leakedFile,
    ]);
    expect(violations).toHaveLength(1);
    expect(violations[0].recordCode).toBe('LTR-001');
    expect(violations[0].sha256).toBe(leakedSha);
  });

  it('computes master matching metrics, enforces targets, and rejects garbage false matches', () => {
    const pos = buildMasterQueryResult({
      id: 'q-pos-1',
      gt: {
        expectedRecordCode: 'LTR-001',
        category: 'positive',
        kind: 'handwritten',
        language: 'am',
        languageHints: ['am'],
      },
      predictedStatus: 'MATCHED',
      predictedCode: 'LTR-001',
      topCandidateCode: 'LTR-001',
      score: 91,
      flags: [],
      latencyMs: 120,
    });

    const negClean = buildMasterQueryResult({
      id: 'q-neg-1',
      gt: {
        expectedRecordCode: null,
        category: 'negative_garbage',
        kind: 'handwritten',
        language: 'am',
        languageHints: ['am'],
      },
      predictedStatus: 'UNMATCHED',
      predictedCode: null,
      topCandidateCode: null,
      score: null,
      flags: [],
      latencyMs: 40,
    });

    const targets: EvalTargets = {
      overall: {
        maxCer: 0.15,
        maxWer: 0.3,
        minKindAccuracy: 0.85,
        minLanguageAccuracy: 0.85,
        minFlagRecall: 0.9,
      },
      masterMatching: {
        minTop1Accuracy: 0.9,
        maxFalseMatchRate: 0.02,
        maxGarbageFalseMatchRate: 0,
        minAbstentionRateOnNegative: 0.95,
      },
    };

    const passingSummary = summarizeMasterEval([pos, negClean], []);
    expect(passingSummary.overall.top1Accuracy).toBe(1);
    expect(passingSummary.overall.falseMatchRate).toBe(0);
    expect(passingSummary.overall.garbageFalseMatchRate).toBe(0);
    expect(passingSummary.overall.abstentionRateOnNegative).toBe(1);
    expect(passingSummary.byKind.handwritten.totalQueries).toBe(2);
    expect(passingSummary.byLanguage.am.totalQueries).toBe(2);

    const passCheck = evaluateMasterTargets(passingSummary, targets);
    expect(passCheck.passed).toBe(true);

    const md = formatMasterMarkdownReport(
      passingSummary,
      passCheck,
      './eval/master-queries',
    );
    expect(md).toContain('Target verdict:** **PASS**');
    expect(formatMasterCsvReport(passingSummary)).toContain('overall,2,1,1');

    // Garbage false match must fail target evaluation immediately
    const negFail = buildMasterQueryResult({
      id: 'q-neg-bad',
      gt: {
        expectedRecordCode: null,
        category: 'negative_garbage',
        kind: 'handwritten',
        language: 'en',
        languageHints: ['en'],
      },
      predictedStatus: 'MATCHED',
      predictedCode: 'LTR-001',
      topCandidateCode: 'LTR-001',
      score: 88,
      flags: [],
      latencyMs: 30,
    });
    const failingSummary = summarizeMasterEval([pos, negFail], []);
    const failCheck = evaluateMasterTargets(failingSummary, targets);
    expect(failCheck.passed).toBe(false);
    expect(failCheck.failures.join('\n')).toContain(
      'master garbageFalseMatchRate',
    );
  });
});
