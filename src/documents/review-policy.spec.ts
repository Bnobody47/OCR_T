import { describe, expect, it } from 'vitest';
import { PageKind, ReviewState } from '../generated/prisma/client.js';
import { computeReviewState } from './review-policy.js';

describe('computeReviewState', () => {
  it('always returns REQUIRED under strict policy', () => {
    expect(
      computeReviewState('strict', 'generic', [
        { kind: PageKind.PRINTED, flags: [] },
      ]),
    ).toBe(ReviewState.REQUIRED);
  });

  it('returns NOT_REQUIRED under balanced policy only when generic, all printed, and unflagged', () => {
    expect(
      computeReviewState('balanced', 'generic', [
        { kind: PageKind.PRINTED, flags: [] },
        { kind: PageKind.PRINTED, flags: [] },
      ]),
    ).toBe(ReviewState.NOT_REQUIRED);

    expect(
      computeReviewState('balanced', 'generic', [
        { kind: PageKind.PRINTED, flags: [] },
        { kind: PageKind.HANDWRITTEN, flags: ['HANDWRITING_DETECTED'] },
      ]),
    ).toBe(ReviewState.REQUIRED);

    expect(
      computeReviewState('balanced', 'generic', [
        { kind: PageKind.PRINTED, flags: ['LOW_LEGIBILITY'] },
      ]),
    ).toBe(ReviewState.REQUIRED);

    expect(
      computeReviewState('balanced', 'inventory_letter', [
        { kind: PageKind.PRINTED, flags: [] },
      ]),
    ).toBe(ReviewState.REQUIRED);
  });
});
