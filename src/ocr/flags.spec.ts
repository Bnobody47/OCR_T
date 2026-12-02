import { describe, expect, it } from 'vitest';
import { computeGenericPageFlags, GENERIC_FLAGS } from './flags.js';
import type { TranscribeResult } from './ocr-provider.interface.js';

function makeResult(overrides: Partial<TranscribeResult>): TranscribeResult {
  return {
    text: 'Sample English text',
    kind: 'printed',
    languages: ['en'],
    legibility: 'clear',
    raw: {},
    latencyMs: 10,
    ...overrides,
  };
}

describe('computeGenericPageFlags', () => {
  it('returns no flags for clear printed text matching declared script', () => {
    expect(computeGenericPageFlags(makeResult({}))).toEqual([]);
  });

  it('flags EMPTY_TEXT when text is blank', () => {
    const flags = computeGenericPageFlags(makeResult({ text: '   \n  ' }));
    expect(flags).toContain(GENERIC_FLAGS.EMPTY_TEXT);
    expect(flags).not.toContain(GENERIC_FLAGS.SCRIPT_MISMATCH);
  });

  it('flags LOW_LEGIBILITY for uncertain or illegible pages', () => {
    expect(
      computeGenericPageFlags(makeResult({ legibility: 'uncertain' })),
    ).toContain(GENERIC_FLAGS.LOW_LEGIBILITY);
    expect(
      computeGenericPageFlags(makeResult({ legibility: 'illegible' })),
    ).toContain(GENERIC_FLAGS.LOW_LEGIBILITY);
  });

  it('flags HANDWRITING_DETECTED for handwritten and mixed pages', () => {
    expect(
      computeGenericPageFlags(makeResult({ kind: 'handwritten' })),
    ).toContain(GENERIC_FLAGS.HANDWRITING_DETECTED);
    expect(computeGenericPageFlags(makeResult({ kind: 'mixed' }))).toContain(
      GENERIC_FLAGS.HANDWRITING_DETECTED,
    );
  });

  it('flags SCRIPT_MISMATCH when declared language script is absent', () => {
    const amMismatch = computeGenericPageFlags(
      makeResult({ text: 'Only English words here', languages: ['am'] }),
    );
    expect(amMismatch).toContain(GENERIC_FLAGS.SCRIPT_MISMATCH);

    const enMismatch = computeGenericPageFlags(
      makeResult({ text: 'አማርኛ ብቻ ነው', languages: ['en'] }),
    );
    expect(enMismatch).toContain(GENERIC_FLAGS.SCRIPT_MISMATCH);

    const bilingualOk = computeGenericPageFlags(
      makeResult({ text: 'አማርኛ and English', languages: ['am', 'en'] }),
    );
    expect(bilingualOk).toEqual([]);
  });
});
