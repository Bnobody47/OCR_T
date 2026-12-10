import { describe, expect, it } from 'vitest';
import type { MasterRecord } from '../master/master-library.types.js';
import {
  ethiopianToGregorianIso,
  normalizeUnit,
  parseInventoryDate,
  parseInventoryLetter,
} from './inventory-letter.parser.js';

function makeItem(overrides: Partial<MasterRecord>): MasterRecord {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    id: overrides.id ?? 'item-1',
    code: overrides.code ?? 'MAT-CMT-OPC',
    type: 'item',
    language: 'mixed',
    verifiedText: overrides.verifiedText ?? 'ሲሚንቶ ኦፒሲ | OPC Cement',
    fields: overrides.fields ?? { unit: 'bag' },
    sourceImages: [],
    aliases: overrides.aliases ?? ['Portland Cement', 'OPC Cement', 'ሲሚንቶ'],
    tags: [],
    source: 'manual',
    createdAt: now,
    updatedAt: now,
  };
}

describe('inventory-letter parser & Ethiopian date conversion', () => {
  it('converts Ethiopian calendar dates accurately across leap years and Pagume', () => {
    expect(ethiopianToGregorianIso(2000, 1, 1)).toBe('2007-09-12');
    expect(ethiopianToGregorianIso(2015, 13, 6)).toBe('2023-09-11');
    expect(ethiopianToGregorianIso(2016, 1, 1)).toBe('2023-09-12');
    expect(ethiopianToGregorianIso(2017, 1, 1)).toBe('2024-09-11');
    expect(ethiopianToGregorianIso(2019, 3, 25)).toBe('2026-12-04');
    // Invalid non-leap year Pagume 6
    expect(ethiopianToGregorianIso(2016, 13, 6)).toBeNull();
  });

  it('parses unambiguous Ethiopian named dates and rejects ambiguous slash dates', () => {
    const etNamed = parseInventoryDate('ቀን: ኅዳር 25 ቀን 2019 ዓ.ም');
    expect(etNamed.calendarGuess).toBe('ethiopian');
    expect(etNamed.letterDateIso).toBe('2026-12-04');

    const iso = parseInventoryDate('Date: 2026-11-28');
    expect(iso.calendarGuess).toBe('gregorian');
    expect(iso.letterDateIso).toBe('2026-11-28');

    const ambiguous = parseInventoryDate('Date: 04/05/2026');
    expect(ambiguous.letterDateRaw).toBe('04/05/2026');
    expect(ambiguous.letterDateIso).toBeNull();
  });

  it('normalizes English and Amharic unit aliases with homophone tolerance', () => {
    expect(normalizeUnit('bags')).toBe('bag');
    expect(normalizeUnit('ከረጢት')).toBe('bag');
    expect(normalizeUnit('kg')).toBe('kg');
    expect(normalizeUnit('Pcs')).toBe('pcs');
    expect(normalizeUnit('unknownunit')).toBeNull();
  });

  it('extracts structured items, movement, catalog matches, and validation flags', () => {
    const catalog: MasterRecord[] = [
      makeItem({
        id: 'cmt-1',
        code: 'MAT-CMT-OPC',
        verifiedText: 'ሲሚንቶ ኦፒሲ | OPC Cement',
        aliases: ['Portland Cement', 'ሲሚንቶ'],
      }),
      makeItem({
        id: 'rbr-12',
        code: 'MAT-RBR-12',
        verifiedText: 'ብረት 12 ሚሜ | Rebar 12mm',
        aliases: ['Rebar 12mm', 'ብረት'],
      }),
    ];

    const text = [
      'Stock Issue Voucher (FRM-INV-OUT)',
      'Ref No: ISS-2026-14',
      'Date: 2026-12-04',
      'From: Main Warehouse',
      'To: Bole Site',
      '120 bags Portland Cement',
      '45 pcs Rebar 12mm',
      'Approved Signature & Stamp',
    ].join('\n');

    const parsed = parseInventoryLetter({
      fullText: text,
      catalogItems: catalog,
      maxQuantity: 1_000_000,
    });

    expect(parsed.referenceNo).toBe('ISS-2026-14');
    expect(parsed.letterDateIso).toBe('2026-12-04');
    expect(parsed.sender).toBe('Main Warehouse');
    expect(parsed.receiver).toBe('Bole Site');
    expect(parsed.movement).toBe('OUT');
    expect(parsed.hasSignatureOrStamp).toBe(true);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0].matchedItem?.code).toBe('MAT-CMT-OPC');
    expect(parsed.items[0].quantity).toBe(120);
    expect(parsed.items[0].unit).toBe('bag');
    expect(parsed.items[1].matchedItem?.code).toBe('MAT-RBR-12');
    expect(parsed.items[1].quantity).toBe(45);
    expect(parsed.items[1].unit).toBe('pcs');
    expect(parsed.flags).toEqual([]);
  });

  it('flags QUANTITY_INVALID, UNIT_UNKNOWN, UNMATCHED_ITEM, and DATE_UNPARSEABLE properly', () => {
    const parsed = parseInventoryLetter({
      fullText: [
        'Date: 05/06/2026',
        'Unknown Gadget: -4 blorgs',
        'Missing Qty Item: [?] pcs',
      ].join('\n'),
      catalogItems: [],
      maxQuantity: 500,
    });

    expect(parsed.flags).toContain('DATE_UNPARSEABLE');
    expect(parsed.flags).toContain('UNMATCHED_ITEM');
    expect(parsed.flags).toContain('QUANTITY_INVALID');
    expect(parsed.flags).toContain('UNIT_UNKNOWN');
  });

  it('flags EMPTY_ITEMS when no extractable item lines exist', () => {
    const parsed = parseInventoryLetter({
      fullText: 'Date: 2026-12-01\nDear Storekeeper Please confirm.',
      catalogItems: [],
    });
    expect(parsed.items).toHaveLength(0);
    expect(parsed.flags).toContain('EMPTY_ITEMS');
  });
});
