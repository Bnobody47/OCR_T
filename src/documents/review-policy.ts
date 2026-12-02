import { PageKind, ReviewState } from '../generated/prisma/client.js';

export type ReviewPolicy = 'strict' | 'balanced';

export function computeReviewState(
  policy: ReviewPolicy,
  profile: string,
  pages: Array<{ kind: PageKind; flags: string[] }>,
): ReviewState {
  if (policy === 'strict') {
    return ReviewState.REQUIRED;
  }

  if (profile !== 'generic' || pages.length === 0) {
    return ReviewState.REQUIRED;
  }

  const allPrintedAndClean = pages.every(
    (page) => page.kind === PageKind.PRINTED && page.flags.length === 0,
  );

  return allPrintedAndClean ? ReviewState.NOT_REQUIRED : ReviewState.REQUIRED;
}
