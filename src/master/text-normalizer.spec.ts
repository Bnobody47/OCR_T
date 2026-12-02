import { describe, expect, it } from 'vitest';
import {
  computeMatchScore,
  extractAnchors,
  fuzzyTokenMatch,
  normalizeEthiopicHomophones,
  normalizeForMatching,
} from './text-normalizer.js';

describe('text-normalizer', () => {
  it('normalizes Ethiopic homophones across all 7 orders', () => {
    expect(normalizeEthiopicHomophones('ሐሑሒሓሔሕሖ')).toBe('ሀሁሂሃሄህሆ');
    expect(normalizeEthiopicHomophones('ኀኁኂኃኄኅኆ')).toBe('ሀሁሂሃሄህሆ');
    expect(normalizeEthiopicHomophones('ሠሡሢሣሤሥሦ')).toBe('ሰሱሲሳሴስሶ');
    expect(normalizeEthiopicHomophones('ዐዑዒዓዔዕዖ')).toBe('አኡኢኣኤእኦ');
    expect(normalizeEthiopicHomophones('ፀፁፂፃፄፅፆ')).toBe('ጸጹጺጻጼጽጾ');
  });

  it('strips Ethiopic & ASCII punctuation and lowercases English', () => {
    expect(normalizeForMatching('ሐዲስ፡ ሲሚንቶ (Bag)።')).toBe('ሀዲስ ሲሚንቶ bag');
  });

  it('scores homophone-equivalent Amharic and minor OCR typos highly', () => {
    const exactHomophone = computeMatchScore('ሐዲስ ሲሚንቶ', 'ሀዲስ ሲሚንቶ');
    expect(exactHomophone.score).toBe(100);

    const fuzzy = computeMatchScore(
      'Cement 50kg bag',
      'CEM-01 | Cement 50kg | bag',
      ['siiminto'],
    );
    expect(fuzzy.score).toBeGreaterThanOrEqual(70);
  });

  it('requires exact match for numbers and short tokens (<= 3 chars)', () => {
    expect(fuzzyTokenMatch('100', ['101', '1000', '200'])).toBe(0);
    expect(fuzzyTokenMatch('100', ['100'])).toBe(1);
    expect(fuzzyTokenMatch('bag', ['bad', 'bat', 'big'])).toBe(0);
    expect(fuzzyTokenMatch('bag', ['bag'])).toBe(1);
    // Medium (4-6 chars): 1 edit allowed
    expect(fuzzyTokenMatch('cemeet', ['cement'])).toBeGreaterThan(0.75);
    expect(fuzzyTokenMatch('cexxxt', ['cement'])).toBe(0);
    // Long (>= 7 chars): up to 2 edits allowed
    expect(fuzzyTokenMatch('reinforsment', ['reinforcement'])).toBeGreaterThan(
      0.72,
    );
    expect(fuzzyTokenMatch('xxxxxxxxxxxx', ['reinforcement'])).toBe(0);
  });

  it('extracts codes, reference numbers, dates, and numbers from raw text', () => {
    const anchors = extractAnchors(
      'Ref No: LET-2026-04 | ቁጥር 45/2018 | Date: 2026-12-01 | Qty: 150 kg & 12.5 m3',
    );
    expect(anchors.codes).toContain('LET-2026-04');
    expect(anchors.refs).toEqual(
      expect.arrayContaining(['LET-2026-04', '45/2018']),
    );
    expect(anchors.dates).toContain('2026-12-01');
    expect(anchors.numbers).toEqual(
      expect.arrayContaining(['2026', '04', '45', '2018', '150', '12.5', '3']),
    );
  });
});
