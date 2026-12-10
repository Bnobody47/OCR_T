import type { MasterRecord } from '../master/master-library.types.js';
import {
  charNgrams,
  diceSimilarity,
  fuzzyTokenMatch,
  normalizeForMatching,
  tokenizeWords,
} from '../master/text-normalizer.js';
import type { Legibility } from '../ocr/ocr-provider.interface.js';

export type InventoryMovement = 'IN' | 'OUT' | 'UNKNOWN';
export type CalendarGuess = 'ethiopian' | 'gregorian' | 'unknown';

export interface InventoryItemCandidate {
  recordId: string;
  code: string;
  name: string;
  score: number;
}

export interface InventoryLetterItem {
  rawName: string;
  rawLine: string;
  quantityRaw: string | null;
  quantity: number | null;
  unitRaw: string | null;
  unit: string | null;
  movement: InventoryMovement;
  remark: string | null;
  legibility: Legibility;
  matchedItem: InventoryItemCandidate | null;
  candidates: InventoryItemCandidate[];
}

export interface InventoryLetterFields {
  letterDateRaw: string | null;
  letterDateIso: string | null;
  calendarGuess: CalendarGuess;
  referenceNo: string | null;
  site: string | null;
  sender: string | null;
  receiver: string | null;
  movement: InventoryMovement;
  hasSignatureOrStamp: boolean;
  items: InventoryLetterItem[];
  flags: string[];
}

export interface ParsedDateResult {
  letterDateRaw: string | null;
  letterDateIso: string | null;
  calendarGuess: CalendarGuess;
}

// Configurable unit alias map (English + normalized Ethiopic homophones)
const DEFAULT_UNIT_ALIASES: Readonly<Record<string, string>> = {
  bag: 'bag',
  bags: 'bag',
  sack: 'bag',
  sacks: 'bag',
  ከረጢት: 'bag',
  ጆንያ: 'bag',
  pcs: 'pcs',
  pc: 'pcs',
  piece: 'pcs',
  pieces: 'pcs',
  unit: 'pcs',
  units: 'pcs',
  qty: 'pcs',
  bar: 'pcs',
  bars: 'pcs',
  ፍሬ: 'pcs',
  በቁጥር: 'pcs',
  kg: 'kg',
  kgs: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  ኪሎ: 'kg',
  ኪሎግራም: 'kg',
  g: 'g',
  gram: 'g',
  grams: 'g',
  ግራም: 'g',
  qtl: 'qtl',
  quintal: 'qtl',
  quintals: 'qtl',
  ኩንታል: 'qtl',
  ton: 'ton',
  tons: 'ton',
  tonne: 'ton',
  tonnes: 'ton',
  m: 'm',
  meter: 'm',
  meters: 'm',
  metre: 'm',
  metres: 'm',
  ሜትር: 'm',
  cm: 'cm',
  mm: 'mm',
  l: 'l',
  ltr: 'l',
  ltrs: 'l',
  liter: 'l',
  liters: 'l',
  litre: 'l',
  litres: 'l',
  ሊትር: 'l',
  m3: 'm3',
  cbm: 'm3',
  cubic: 'm3',
  ሜ3: 'm3',
  ኪዩቢክ: 'm3',
  box: 'box',
  boxes: 'box',
  carton: 'box',
  cartons: 'box',
  ሳጥን: 'box',
  ካርቶን: 'box',
  roll: 'roll',
  rolls: 'roll',
  ሮል: 'roll',
  sheet: 'sheet',
  sheets: 'sheet',
  pack: 'pack',
  packs: 'pack',
  pkt: 'pack',
  pair: 'pair',
  pairs: 'pair',
  set: 'set',
  sets: 'set',
  tin: 'tin',
  tins: 'tin',
  gallon: 'gallon',
  gallons: 'gallon',
};

const GREGORIAN_MONTHS: Readonly<Record<string, number>> = {
  jan: 1,
  january: 1,
  feb: 2,
  february: 2,
  mar: 3,
  march: 3,
  apr: 4,
  april: 4,
  may: 5,
  jun: 6,
  june: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  dec: 12,
  december: 12,
};

// Keys already normalized with normalizeEthiopicHomophones (ሐ/ኀ->ሀ, ሠ->ሰ, ዐ->አ, ፀ->ጸ)
const ETHIOPIAN_MONTHS: Readonly<Record<string, number>> = {
  መስከረም: 1,
  ጥቅምት: 2,
  ህዳር: 3,
  ታህሳስ: 4,
  ታህሣስ: 4,
  ጥር: 5,
  የካቲት: 6,
  መጋቢት: 7,
  ሚያዝያ: 8,
  ሚያዚያ: 8,
  ግንቦት: 9,
  ሰኔ: 10,
  ሀምሌ: 11,
  ነሀሴ: 12,
  ጳጉሜ: 13,
  ጳጉሜን: 13,
  ጷጉሜ: 13,
  ጷጉሜን: 13,
};

const HEADER_SKIP_REGEX =
  /^(?:ref(?:erence)?\s*(?:no)?|date|from|to|site|project|warehouse|stock\s+(?:issue|receipt)|material\s+issue|goods\s+received|approved\s+by|prepared\s+by|received\s+by|signature|stamp|subject|dear\b|regards\b|item\s*code|qty|quantity|unit|ቁጥር|ቀን|ከ|ለ|ሳይት|ፊርማ|ማህተም)\b/i;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isGregorianLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInGregorianMonth(year: number, month: number): number {
  const days = [
    31,
    isGregorianLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return days[month - 1] ?? 0;
}

function isEthiopianLeapYear(year: number): boolean {
  return year % 4 === 3;
}

function daysInEthiopianMonth(year: number, month: number): number {
  if (month >= 1 && month <= 12) return 30;
  if (month === 13) return isEthiopianLeapYear(year) ? 6 : 5;
  return 0;
}

export function ethiopianToGregorianIso(
  year: number,
  month: number,
  day: number,
): string | null {
  const maxDay = daysInEthiopianMonth(year, month);
  if (year < 1900 || year > 2200 || maxDay === 0 || day < 1 || day > maxDay) {
    return null;
  }
  const jdn =
    1723856 +
    365 +
    365 * (year - 1) +
    Math.floor(year / 4) +
    30 * month +
    day -
    31;
  const f =
    jdn +
    1401 +
    Math.floor((Math.floor((4 * jdn + 274277) / 146097) * 3) / 4) -
    38;
  const e = 4 * f + 3;
  const g = Math.floor((e % 1461) / 4);
  const h = 5 * g + 2;
  const gDay = Math.floor((h % 153) / 5) + 1;
  const gMonth = ((Math.floor(h / 153) + 2) % 12) + 1;
  const gYear = Math.floor(e / 1461) - 4716 + Math.floor((14 - gMonth) / 12);
  return `${gYear}-${pad2(gMonth)}-${pad2(gDay)}`;
}

function gregorianToIso(
  year: number,
  month: number,
  day: number,
): string | null {
  const maxDay = daysInGregorianMonth(year, month);
  if (year < 1900 || year > 2100 || maxDay === 0 || day < 1 || day > maxDay) {
    return null;
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

/**
 * Parses an Ethiopian or Gregorian date from document text.
 * Leaves `letterDateIso` null whenever the calendar or DD/MM vs MM/DD order is ambiguous.
 */
export function parseInventoryDate(text: string): ParsedDateResult {
  // 1. Amharic named-month date: e.g., "ኅዳር 25 ቀን 2019 ዓ.ም" or "ጳጉሜን 6 2015"
  const normText = normalizeForMatching(text);
  const amMonthNames = Object.keys(ETHIOPIAN_MONTHS).join('|');
  const amNamedRe = new RegExp(
    `(${amMonthNames})\\s+(\\d{1,2})(?:\\s+ቀን)?(?:\\s*,?\\s*(\\d{4}))?(?:\\s*ዓ\\s*ም|\\s*ec)?`,
    'u',
  );
  const amNamedMatch = normText.match(amNamedRe);
  if (amNamedMatch) {
    const month = ETHIOPIAN_MONTHS[amNamedMatch[1]];
    const day = Number(amNamedMatch[2]);
    const year = amNamedMatch[3] ? Number(amNamedMatch[3]) : null;
    return {
      letterDateRaw: amNamedMatch[0].trim(),
      letterDateIso: year ? ethiopianToGregorianIso(year, month, day) : null,
      calendarGuess: 'ethiopian',
    };
  }

  // 2. ISO Gregorian date: YYYY-MM-DD (or YYYY/MM/DD when year >= 2022 or marked GC)
  const isoMatch = text.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    return {
      letterDateRaw: isoMatch[0],
      letterDateIso: gregorianToIso(year, month, day),
      calendarGuess: 'gregorian',
    };
  }

  // 3. Named English month date: "Nov 28, 2026" or "28 November 2026"
  const enMonths = Object.keys(GREGORIAN_MONTHS).join('|');
  const enNamedA = text.match(
    new RegExp(
      `\\b(${enMonths})\\s+(\\d{1,2})(?:st|nd|rd|th)?\\s*,?\\s*(\\d{4})\\b`,
      'i',
    ),
  );
  if (enNamedA) {
    const month = GREGORIAN_MONTHS[enNamedA[1].toLowerCase()];
    const day = Number(enNamedA[2]);
    const year = Number(enNamedA[3]);
    return {
      letterDateRaw: enNamedA[0],
      letterDateIso: gregorianToIso(year, month, day),
      calendarGuess: 'gregorian',
    };
  }
  const enNamedB = text.match(
    new RegExp(
      `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${enMonths})\\s*,?\\s*(\\d{4})\\b`,
      'i',
    ),
  );
  if (enNamedB) {
    const day = Number(enNamedB[1]);
    const month = GREGORIAN_MONTHS[enNamedB[2].toLowerCase()];
    const year = Number(enNamedB[3]);
    return {
      letterDateRaw: enNamedB[0],
      letterDateIso: gregorianToIso(year, month, day),
      calendarGuess: 'gregorian',
    };
  }

  // 4. Numeric slash/dash date: DD/MM/YYYY with optional E.C. / ዓ.ም / G.C. marker
  const slashMatch = text.match(
    /\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:\s*(E\.?\s*C\.?|G\.?\s*C\.?|ዓ\.?\s*ም|ዓ\/ም))?/i,
  );
  if (slashMatch) {
    const a = Number(slashMatch[1]);
    const b = Number(slashMatch[2]);
    const year = Number(slashMatch[3]);
    const eraRaw = (slashMatch[4] ?? '').toLowerCase();
    const isEcMarker =
      eraRaw.includes('ec') || eraRaw.includes('e.c') || eraRaw.includes('ዓ');
    const isGcMarker = eraRaw.includes('gc') || eraRaw.includes('g.c');

    if (b === 13 || isEcMarker) {
      // Explicit Ethiopian marker or 13th month (Pagume) uses DD/MM/YYYY in Ethiopia
      const dayMonthClear = a > 12 || b === 13 || isEcMarker;
      return {
        letterDateRaw: slashMatch[0].trim(),
        letterDateIso: dayMonthClear
          ? ethiopianToGregorianIso(year, b, a)
          : null,
        calendarGuess: 'ethiopian',
      };
    }

    if (isGcMarker || year >= 2024) {
      // Standard DD/MM/YYYY only unambiguous if day > 12 or month == day
      if (a > 12 || a === b) {
        return {
          letterDateRaw: slashMatch[0].trim(),
          letterDateIso: gregorianToIso(year, b, a),
          calendarGuess: 'gregorian',
        };
      }
      // Ambiguous DD/MM vs MM/DD when both <= 12
      return {
        letterDateRaw: slashMatch[0].trim(),
        letterDateIso: null,
        calendarGuess: 'gregorian',
      };
    }

    return {
      letterDateRaw: slashMatch[0].trim(),
      letterDateIso: null,
      calendarGuess: 'unknown',
    };
  }

  return {
    letterDateRaw: null,
    letterDateIso: null,
    calendarGuess: 'unknown',
  };
}

export function normalizeUnit(
  rawUnit: string | null | undefined,
  extraAliases?: Readonly<Record<string, string>>,
): string | null {
  if (!rawUnit) return null;
  const cleaned = normalizeForMatching(rawUnit).replace(/\s+/g, '');
  if (!cleaned) return null;
  if (extraAliases?.[cleaned]) return extraAliases[cleaned];
  if (DEFAULT_UNIT_ALIASES[cleaned]) return DEFAULT_UNIT_ALIASES[cleaned];
  return null;
}

function extractHeaderValue(text: string, labelPattern: RegExp): string | null {
  for (const line of text.split(/\r?\n/)) {
    for (const cell of line.split(/\s*\|\s*/)) {
      const m = cell.trim().match(labelPattern);
      if (m && m[1]?.trim()) {
        return m[1].trim().slice(0, 120);
      }
    }
  }
  return null;
}

function detectMovement(text: string): InventoryMovement {
  const norm = normalizeForMatching(text);
  const hasOut =
    /\b(?:frm-inv-out|stock out|material issue|issue voucher|dispatched|issued)\b/i.test(
      norm,
    ) || /(?:ወጪ|ማውጫ|ተሰጥቷል)/.test(norm);
  const hasIn =
    /\b(?:frm-inv-in|stock in|goods received|receipt voucher|received)\b/i.test(
      norm,
    ) || /(?:ገቢ|መግቢያ|ተቀብሏል)/.test(norm);

  if (hasOut && !hasIn) return 'OUT';
  if (hasIn && !hasOut) return 'IN';
  return 'UNKNOWN';
}

function matchItemToCatalog(
  rawName: string,
  catalogItems: MasterRecord[],
): InventoryItemCandidate[] {
  const qNorm = normalizeForMatching(rawName);
  const qTokens = tokenizeWords(qNorm);
  if (!qNorm || catalogItems.length === 0) return [];
  const qGrams = charNgrams(qNorm, 3);

  const scored: InventoryItemCandidate[] = [];
  for (const item of catalogItems) {
    const codeUpper = item.code.trim().toUpperCase();
    if (qNorm.toUpperCase().includes(codeUpper) && codeUpper.length >= 4) {
      scored.push({
        recordId: item.id,
        code: item.code,
        name: item.verifiedText,
        score: 100,
      });
      continue;
    }

    const candidatesTexts = [
      ...item.verifiedText.split(/[|/]/),
      ...item.aliases,
    ]
      .map((t) => normalizeForMatching(t))
      .filter((t) => t.length > 0);

    let bestScore = 0;
    for (const targetNorm of candidatesTexts) {
      const tTokens = tokenizeWords(targetNorm);
      if (tTokens.length === 0) continue;

      let matchedWeight = 0;
      for (const tt of tTokens) {
        matchedWeight += fuzzyTokenMatch(tt, qTokens);
      }
      const tokenRecall = matchedWeight / tTokens.length;
      const dice = diceSimilarity(qGrams, charNgrams(targetNorm, 3));
      const score = Math.round((0.68 * tokenRecall + 0.32 * dice) * 100);
      if (score > bestScore) bestScore = score;
    }

    if (bestScore > 0) {
      scored.push({
        recordId: item.id,
        code: item.code,
        name: item.verifiedText,
        score: bestScore,
      });
    }
  }

  return scored.sort((a, b) => b.score - a.score).slice(0, 3);
}

function parseItemRow(
  rawLine: string,
  defaultMovement: InventoryMovement,
  catalogItems: MasterRecord[],
  extraUnitAliases?: Readonly<Record<string, string>>,
): InventoryLetterItem | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.length < 3 || HEADER_SKIP_REGEX.test(trimmed)) {
    return null;
  }

  // Case 1: Pipe-delimited table row: e.g. "MAT-CMT-OPC | OPC Cement | 120 | bags | note"
  if (trimmed.includes('|')) {
    const cells = trimmed
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);
    if (cells.length >= 2) {
      let qtyRaw: string | null = null;
      let unitRaw: string | null = null;
      const nameParts: string[] = [];
      let remark: string | null = null;

      for (const cell of cells) {
        const numUnit = cell.match(
          /^(-?\d+(?:[.,]\d+)?)\s*([A-Za-z0-9\u1200-\u137F]+)?$/,
        );
        if (numUnit && qtyRaw === null) {
          qtyRaw = numUnit[1];
          if (numUnit[2]) unitRaw = numUnit[2];
          continue;
        }
        const pureUnit = normalizeUnit(cell, extraUnitAliases);
        if (pureUnit && unitRaw === null && nameParts.length >= 1) {
          unitRaw = cell;
          continue;
        }
        if (/^(?:\[\?\]|n\/a|invalid|qty:?)$/i.test(cell) && qtyRaw === null) {
          qtyRaw = cell;
          continue;
        }
        if (nameParts.length < 2 && !/^\d+$/.test(cell)) {
          nameParts.push(cell);
        } else {
          remark = remark ? `${remark}; ${cell}` : cell;
        }
      }

      const rawName = nameParts.join(' | ').trim();
      if (!rawName || HEADER_SKIP_REGEX.test(rawName)) return null;
      const qtyNum =
        qtyRaw !== null && /^-?\d+(?:\.\d+)?$/.test(qtyRaw.replace(',', '.'))
          ? Number(qtyRaw.replace(',', '.'))
          : null;
      const unit = normalizeUnit(unitRaw, extraUnitAliases);
      const candidates = matchItemToCatalog(rawName, catalogItems);
      const best =
        candidates[0] && candidates[0].score >= 55 ? candidates[0] : null;
      const rowMovement = detectMovement(trimmed);

      return {
        rawName,
        rawLine: trimmed,
        quantityRaw: qtyRaw,
        quantity: qtyNum,
        unitRaw,
        unit,
        movement: rowMovement !== 'UNKNOWN' ? rowMovement : defaultMovement,
        remark,
        legibility: trimmed.includes('[?]') ? 'uncertain' : 'clear',
        matchedItem: best,
        candidates,
      };
    }
  }

  // Case 2: Free-text quantity-unit-item pattern: e.g. "120 bags Portland Cement" or "Rebar 12mm: 45 pcs"
  const qtyUnitLead = trimmed.match(
    /^(?:[-*•\d]+[.)]\s*)?(-?\d+(?:[.,]\d+)?|\[\?\])\s+([^\d\s|:,]+)\s+(.+)$/,
  );
  if (qtyUnitLead) {
    const qtyRaw = qtyUnitLead[1];
    const unitRaw = qtyUnitLead[2];
    const rawName = qtyUnitLead[3].trim();
    if (HEADER_SKIP_REGEX.test(rawName)) return null;
    const qtyNum = /^-?\d+(?:\.\d+)?$/.test(qtyRaw.replace(',', '.'))
      ? Number(qtyRaw.replace(',', '.'))
      : null;
    const unit = normalizeUnit(unitRaw, extraUnitAliases);
    const candidates = matchItemToCatalog(rawName, catalogItems);
    const best =
      candidates[0] && candidates[0].score >= 55 ? candidates[0] : null;

    return {
      rawName,
      rawLine: trimmed,
      quantityRaw: qtyRaw,
      quantity: qtyNum,
      unitRaw,
      unit,
      movement: defaultMovement,
      remark: null,
      legibility: trimmed.includes('[?]') ? 'uncertain' : 'clear',
      matchedItem: best,
      candidates,
    };
  }

  const colonQty = trimmed.match(
    /^(?:[-*•\d]+[.)]\s*)?(.+?)\s*[:=-]\s*(-?\d+(?:[.,]\d+)?|\[\?\]|[^\s\d]+)\s+([^\d\s|,;]+)(?:\s+.*)?$/,
  );
  if (colonQty) {
    const rawName = colonQty[1].trim();
    if (HEADER_SKIP_REGEX.test(rawName)) return null;
    const qtyRaw = colonQty[2];
    const unitRaw = colonQty[3];
    const qtyNum = /^-?\d+(?:\.\d+)?$/.test(qtyRaw.replace(',', '.'))
      ? Number(qtyRaw.replace(',', '.'))
      : null;
    const unit = normalizeUnit(unitRaw, extraUnitAliases);
    const candidates = matchItemToCatalog(rawName, catalogItems);
    const best =
      candidates[0] && candidates[0].score >= 55 ? candidates[0] : null;

    return {
      rawName,
      rawLine: trimmed,
      quantityRaw: qtyRaw,
      quantity: qtyNum,
      unitRaw,
      unit,
      movement: defaultMovement,
      remark: null,
      legibility: trimmed.includes('[?]') ? 'uncertain' : 'clear',
      matchedItem: best,
      candidates,
    };
  }

  return null;
}

export function parseInventoryLetter(input: {
  fullText: string;
  catalogItems: MasterRecord[];
  maxQuantity?: number;
  extraUnitAliases?: Readonly<Record<string, string>>;
}): InventoryLetterFields {
  const fullText = input.fullText ?? '';
  const maxQty = input.maxQuantity ?? 1_000_000;

  const dateParsed = parseInventoryDate(fullText);
  const referenceNo = extractHeaderValue(
    fullText,
    /^(?:ref(?:erence)?\s*(?:no\.?)?|ቁጥር|ደረሰኝ\s*ቁጥር)\s*[:#-]?\s*(.+)$/i,
  );
  const site = extractHeaderValue(
    fullText,
    /^(?:site|project|warehouse|ሳይት|ፕሮጀክት|መጋዘን)\s*[:-]\s*(.+)$/i,
  );
  const sender = extractHeaderValue(
    fullText,
    /^(?:from|sender|issued\s+by|ከ)\s*[:-]\s*(.+)$/i,
  );
  const receiver = extractHeaderValue(
    fullText,
    /^(?:to|receiver|recipient|issued\s+to|ለ)\s*[:-]\s*(.+)$/i,
  );
  const defaultMovement = detectMovement(fullText);
  const hasSignatureOrStamp =
    /(?:\[(?:signature|stamp)\]|signature|approved\s+by|ፊርማ|ማህተም|ማኅተም)/i.test(
      fullText,
    );

  const items: InventoryLetterItem[] = [];
  for (const line of fullText.split(/\r?\n/)) {
    const parsed = parseItemRow(
      line,
      defaultMovement,
      input.catalogItems,
      input.extraUnitAliases,
    );
    if (parsed) {
      items.push(parsed);
    }
  }

  const flags = new Set<string>();
  if (dateParsed.letterDateIso === null) {
    flags.add('DATE_UNPARSEABLE');
  }
  if (items.length === 0) {
    flags.add('EMPTY_ITEMS');
  }
  for (const item of items) {
    if (!item.matchedItem) {
      flags.add('UNMATCHED_ITEM');
    }
    if (
      item.quantity === null ||
      !Number.isFinite(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > maxQty
    ) {
      flags.add('QUANTITY_INVALID');
    }
    if (!item.unit) {
      flags.add('UNIT_UNKNOWN');
    }
  }

  return {
    letterDateRaw: dateParsed.letterDateRaw,
    letterDateIso: dateParsed.letterDateIso,
    calendarGuess: dateParsed.calendarGuess,
    referenceNo,
    site,
    sender,
    receiver,
    movement: defaultMovement,
    hasSignatureOrStamp,
    items,
    flags: [...flags],
  };
}
