import type { TranscribeResult } from './ocr-provider.interface.js';

export const GENERIC_FLAGS = {
  LOW_LEGIBILITY: 'LOW_LEGIBILITY',
  LOW_RESOLUTION: 'LOW_RESOLUTION',
  HANDWRITING_DETECTED: 'HANDWRITING_DETECTED',
  SCRIPT_MISMATCH: 'SCRIPT_MISMATCH',
  EMPTY_TEXT: 'EMPTY_TEXT',
  PROVIDER_DISAGREEMENT: 'PROVIDER_DISAGREEMENT',
} as const;

export type GenericFlag = (typeof GENERIC_FLAGS)[keyof typeof GENERIC_FLAGS];

const ETHIOPIC_REGEX = /[\u1200-\u137F\u1380-\u139F\u2D80-\u2DDF\uAB00-\uAB2F]/;
const LATIN_LETTER_REGEX = /[A-Za-z]/;

export function hasEthiopicScript(text: string): boolean {
  return ETHIOPIC_REGEX.test(text);
}

export function hasLatinScript(text: string): boolean {
  return LATIN_LETTER_REGEX.test(text);
}

export function computeGenericPageFlags(result: TranscribeResult): string[] {
  const flags = new Set<string>();
  const trimmed = result.text.trim();

  if (trimmed.length === 0) {
    flags.add(GENERIC_FLAGS.EMPTY_TEXT);
  }

  if (result.legibility === 'uncertain' || result.legibility === 'illegible') {
    flags.add(GENERIC_FLAGS.LOW_LEGIBILITY);
  }

  if (result.kind === 'handwritten' || result.kind === 'mixed') {
    flags.add(GENERIC_FLAGS.HANDWRITING_DETECTED);
  }

  if (trimmed.length > 0) {
    const normalizedLangs = result.languages.map((l) => l.toLowerCase());
    if (normalizedLangs.includes('am') && !hasEthiopicScript(trimmed)) {
      flags.add(GENERIC_FLAGS.SCRIPT_MISMATCH);
    }
    if (normalizedLangs.includes('en') && !hasLatinScript(trimmed)) {
      flags.add(GENERIC_FLAGS.SCRIPT_MISMATCH);
    }
  }

  return [...flags];
}
