import { MasterRecord } from './master-library.types.js';
import {
  isNumericToken,
  normalizeForMatching,
  tokenizeWords,
} from './text-normalizer.js';

const RAW_STOPWORDS = [
  // English letter / form boilerplate
  'to',
  'from',
  'date',
  'ref',
  'reference',
  'subject',
  'sub',
  'dear',
  'sir',
  'madam',
  'mr',
  'mrs',
  'ms',
  'dr',
  'hi',
  'hello',
  'regards',
  'sincerely',
  'faithfully',
  'thanks',
  'thank',
  'you',
  'please',
  'kindly',
  'the',
  'and',
  'for',
  'with',
  'this',
  'that',
  'these',
  'those',
  'are',
  'was',
  'were',
  'have',
  'has',
  'had',
  'been',
  'will',
  'per',
  'via',
  'total',
  'qty',
  'quantity',
  'unit',
  'units',
  'item',
  'items',
  'note',
  'notes',
  'signature',
  'signed',
  'page',
  'letter',
  'copy',
  'attn',
  'department',
  'office',
  'company',
  'received',
  'issued',
  'delivered',
  'request',
  'approved',
  // Amharic letter / form boilerplate
  'ቀን',
  'ቁጥር',
  'ጉዳዩ',
  'ለ',
  'ከ',
  'አቶ',
  'ወይዘሮ',
  'ወይዘሪት',
  'ሰላም',
  'ሰላምታ',
  'ውድ',
  'ክቡር',
  'ክብርት',
  'እባክዎ',
  'አመሰግናለሁ',
  'በአክብሮት',
  'ፊርማ',
  'ማስታወሻ',
  'ድምር',
  'ብዛት',
  'መጠን',
  'ክፍል',
  'ገጽ',
  'ደብዳቤ',
  'እና',
  'ወደ',
  'ላይ',
  'ውስጥ',
  'ጋር',
  'ነው',
  'ናቸው',
  'ሆነ',
  'ተቀብሏል',
  'ወጥቷል',
];

export const LETTER_STOPWORDS: ReadonlySet<string> = new Set(
  RAW_STOPWORDS.map((w) => normalizeForMatching(w)).filter(Boolean),
);

export function extractRecordFieldStrings(record: MasterRecord): string[] {
  const parts: string[] = [];
  const visit = (val: unknown) => {
    if (typeof val === 'string' && val.trim()) {
      parts.push(val.trim());
    } else if (typeof val === 'number') {
      parts.push(String(val));
    } else if (Array.isArray(val)) {
      for (const item of val) visit(item);
    } else if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) visit(v);
    }
  };
  visit(record.fields);
  return parts;
}

export function buildRecordSearchText(record: MasterRecord): string {
  return [
    record.verifiedText,
    ...record.aliases,
    ...extractRecordFieldStrings(record),
  ]
    .filter((s) => s.trim().length > 0)
    .join(' ');
}

export interface IdfIndex {
  readonly docCount: number;
  weight(token: string): number;
  isStopword(token: string): boolean;
  isAnchorToken(token: string): boolean;
}

export function buildIdfIndex(records: MasterRecord[]): IdfIndex {
  const docCount = records.length;
  const dfMap = new Map<string, number>();

  for (const record of records) {
    const normalized = normalizeForMatching(
      `${record.code} ${buildRecordSearchText(record)}`,
    );
    const uniqueTokens = new Set(tokenizeWords(normalized));
    for (const token of uniqueTokens) {
      dfMap.set(token, (dfMap.get(token) ?? 0) + 1);
    }
  }

  // Max DF fraction allowed for an informative anchor once corpus has >= 4 records
  const maxAnchorDfFraction = 0.65;

  return {
    docCount,
    isStopword(token: string): boolean {
      return LETTER_STOPWORDS.has(token);
    },
    weight(token: string): number {
      if (LETTER_STOPWORDS.has(token)) return 0.15;
      const df = dfMap.get(token) ?? 0;
      return Math.log((docCount + 1) / (df + 1)) + 1;
    },
    isAnchorToken(token: string): boolean {
      if (!token || LETTER_STOPWORDS.has(token)) return false;
      const len = Array.from(token).length;
      if (isNumericToken(token)) {
        // Require at least 2 digits for numeric anchor (avoid single digits "1", "2")
        if (len < 2) return false;
      } else if (len < 3) {
        return false;
      }

      if (docCount >= 4) {
        const df = dfMap.get(token) ?? 0;
        if (df / docCount > maxAnchorDfFraction) {
          return false;
        }
      }
      return true;
    },
  };
}
