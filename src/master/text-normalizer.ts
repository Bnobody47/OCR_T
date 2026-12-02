const ETHIOPIC_HOMOPHONE_BASES: ReadonlyArray<readonly [number, number]> = [
  [0x1210, 0x1200], // ሐ -> ሀ
  [0x1280, 0x1200], // ኀ -> ሀ
  [0x1220, 0x1230], // ሠ -> ሰ
  [0x12d0, 0x12a0], // ዐ -> አ
  [0x1340, 0x1338], // ፀ -> ጸ
];

const ETHIOPIC_PUNCTUATION_REGEX = /[\u1360-\u1368]/g;
const PUNCTUATION_REGEX = /[.,;:'"!?()[\]{}<>/\\|_*~`+=@#%^&$-]/g;

/**
 * Normalizes Ethiopic homophone series (ሐ/ኀ→ሀ, ሠ→ሰ, ዐ→አ, ፀ→ጸ) across all
 * 7 vowel orders using Unicode codepoint offsets.
 */
export function normalizeEthiopicHomophones(input: string): string {
  let out = '';
  for (const ch of input) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;

    let mapped = ch;
    for (const [srcBase, dstBase] of ETHIOPIC_HOMOPHONE_BASES) {
      if (cp >= srcBase && cp <= srcBase + 6) {
        mapped = String.fromCodePoint(dstBase + (cp - srcBase));
        break;
      }
    }
    out += mapped;
  }
  return out;
}

/**
 * Normalizes Amharic + English text for matching/retrieval only (never mutates raw text).
 */
export function normalizeForMatching(input: string): string {
  return normalizeEthiopicHomophones(input)
    .replace(ETHIOPIC_PUNCTUATION_REGEX, ' ')
    .replace(PUNCTUATION_REGEX, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeWords(normalized: string): string[] {
  if (!normalized) return [];
  return normalized.split(' ').filter((w) => w.length > 0);
}

export function charNgrams(normalized: string, n = 3): Set<string> {
  const compact = normalized.replace(/\s+/g, ' ');
  const grams = new Set<string>();
  const chars = Array.from(compact);
  if (chars.length === 0) return grams;
  if (chars.length <= n) {
    grams.add(compact);
    return grams;
  }
  for (let i = 0; i <= chars.length - n; i++) {
    grams.add(chars.slice(i, i + n).join(''));
  }
  return grams;
}

export function diceSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let overlap = 0;
  for (const item of a) {
    if (b.has(item)) overlap++;
  }
  return (2 * overlap) / (a.size + b.size);
}

function levenshtein(a: string, b: string): number {
  const ac = Array.from(a);
  const bc = Array.from(b);
  if (ac.length === 0) return bc.length;
  if (bc.length === 0) return ac.length;

  let prev = Array.from({ length: bc.length + 1 }, (_, j) => j);
  for (let i = 1; i <= ac.length; i++) {
    const curr = [i];
    for (let j = 1; j <= bc.length; j++) {
      const cost = ac[i - 1] === bc[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[bc.length];
}

export function isNumericToken(token: string): boolean {
  return /^\d+(?:[.,]\d+)?$/.test(token);
}

/**
 * Matches a single normalized query token against target tokens with
 * length-scaled edit tolerance:
 * - Numbers and short tokens (<= 3 chars): exact match only.
 * - Medium tokens (4-6 chars): max 1 edit (min similarity 0.75).
 * - Long tokens (>= 7 chars): max 2 edits (min similarity 0.72).
 */
export function fuzzyTokenMatch(
  queryToken: string,
  targetTokens: string[],
): number {
  if (targetTokens.includes(queryToken)) return 1;
  if (isNumericToken(queryToken)) return 0;

  const qLen = Array.from(queryToken).length;
  if (qLen <= 3) return 0;

  const maxEdits = qLen <= 6 ? 1 : 2;
  const minSim = qLen <= 6 ? 0.75 : 0.72;

  let best = 0;
  for (const t of targetTokens) {
    if (isNumericToken(t)) continue;
    const tLen = Array.from(t).length;
    if (tLen <= 3) continue;
    if (Math.abs(qLen - tLen) > maxEdits) {
      continue;
    }
    const dist = levenshtein(queryToken, t);
    if (dist > maxEdits) continue;
    const maxLen = Math.max(qLen, tLen);
    const sim = 1 - dist / maxLen;
    if (sim >= minSim && sim > best) {
      best = sim;
    }
  }
  return best;
}

/**
 * Computes a 0..100 hybrid lexical + fuzzy n-gram similarity score for local RAG retrieval.
 */
export function computeMatchScore(
  queryRaw: string,
  targetRaw: string,
  extraTargets: string[] = [],
): { score: number; matchedTokens: string[] } {
  const qNorm = normalizeForMatching(queryRaw);
  if (!qNorm) return { score: 0, matchedTokens: [] };

  const candidates = [targetRaw, ...extraTargets]
    .map(normalizeForMatching)
    .filter((s) => s.length > 0);
  if (candidates.length === 0) return { score: 0, matchedTokens: [] };

  const qTokens = tokenizeWords(qNorm);
  const qNgrams = charNgrams(qNorm, 3);

  let bestScore = 0;
  let bestMatched: string[] = [];

  for (const tNorm of candidates) {
    if (qNorm === tNorm) {
      return { score: 100, matchedTokens: qTokens };
    }

    const tTokens = tokenizeWords(tNorm);
    const matched: string[] = [];
    let fuzzyHits = 0;

    for (const qt of qTokens) {
      const sim = fuzzyTokenMatch(qt, tTokens);
      if (sim > 0) {
        fuzzyHits += sim;
        matched.push(qt);
      }
    }

    // Token coverage supports noisy handwritten OCR substitutions & extra columns
    const qCoverage = qTokens.length > 0 ? fuzzyHits / qTokens.length : 0;
    const tCoverage =
      tTokens.length > 0 ? Math.min(1, fuzzyHits / tTokens.length) : 0;
    const tokenScore =
      0.65 * Math.max(qCoverage, tCoverage) +
      0.35 * Math.min(qCoverage, tCoverage);

    // Character 3-gram Dice handles minor OCR typos in Ethiopic & English
    const ngramScore = diceSimilarity(qNgrams, charNgrams(tNorm, 3));

    // Exact substring containment boost
    let substringBoost = 0;
    if (qNorm.length >= 3 && tNorm.includes(qNorm)) {
      substringBoost = Math.min(
        0.25,
        (qNorm.length / Math.max(tNorm.length, 1)) * 0.3,
      );
    } else if (tNorm.length >= 3 && qNorm.includes(tNorm)) {
      substringBoost = Math.min(
        0.25,
        (tNorm.length / Math.max(qNorm.length, 1)) * 0.3,
      );
    }

    const combined = Math.min(
      1,
      0.5 * tokenScore + 0.45 * ngramScore + substringBoost,
    );
    const rounded = Math.round(combined * 100);
    if (rounded > bestScore) {
      bestScore = rounded;
      bestMatched = matched;
    }
  }

  return { score: bestScore, matchedTokens: bestMatched };
}

export function extractNumbers(text: string): string[] {
  return text.match(/\d+(?:[.,]\d+)?/g) ?? [];
}

export interface ExtractedAnchors {
  codes: string[];
  refs: string[];
  dates: string[];
  numbers: string[];
}

function uniqueOrdered(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * Extracts structured high-precision anchor tokens directly from raw text
 * (before punctuation stripping destroys codes, dates, and reference numbers).
 */
export function extractAnchors(text: string): ExtractedAnchors {
  const dateMatches =
    text.match(
      /\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b|\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b/g,
    ) ?? [];
  const dates = uniqueOrdered(dateMatches.map((d) => d.trim()));

  const codeMatches: string[] = [];
  const segmentedCodeRe = /\b[A-Za-z0-9]{2,}(?:[-_/][A-Za-z0-9]{1,})+\b/g;
  for (const m of text.matchAll(segmentedCodeRe)) {
    const candidate = m[0].toUpperCase();
    // Skip numeric dates like 12/05/2026 or 2026-12-01; codes must carry a letter
    if (!/[A-Z]/.test(candidate)) continue;
    codeMatches.push(candidate);
  }
  const compactCodeRe = /\b[A-Z]{2,5}\d{3,}\b/g;
  for (const m of text.matchAll(compactCodeRe)) {
    codeMatches.push(m[0]);
  }
  const codes = uniqueOrdered(codeMatches);

  const refsList: string[] = [];
  const refRe =
    /(?:^|[\s(,;])(?:ref(?:erence)?(?:\.?\s*no)?|no|ቁጥር|ቁ|መለያ)[.:\s#-]*([A-Za-z0-9][A-Za-z0-9/_-]{1,24})/gi;
  for (const m of text.matchAll(refRe)) {
    const val = (m[1] ?? '').trim().toUpperCase();
    if (!val || (!/\d/.test(val) && !/[-/_]/.test(val))) continue;
    refsList.push(val);
  }
  const refs = uniqueOrdered(refsList);

  const numbers = uniqueOrdered(extractNumbers(text));

  return { codes, refs, dates, numbers };
}
