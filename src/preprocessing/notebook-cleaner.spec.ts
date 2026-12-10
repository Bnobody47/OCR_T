import sharp from 'sharp';
import { describe, expect, it } from 'vitest';
import { cleanNotebookPage, extractCleanInkLines } from './notebook-cleaner.js';

describe('cleanNotebookPage & extractCleanInkLines', () => {
  it('suppresses horizontal ruled notebook lines and exports isolated single-line PNG crops', async () => {
    const lines = Array.from({ length: 12 }, (_, idx) => {
      const y = 90 + idx * 80;
      return `<line x1="0" y1="${y}" x2="1000" y2="${y}" stroke="#788090" stroke-width="2"/>`;
    }).join('\n');

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1200">
      <rect width="100%" height="100%" fill="#e2dfd8"/>
      ${lines}
      <text x="160" y="325" font-family="Arial" font-size="42" font-weight="bold" fill="#151520">MAT-CMT-OPC 120 BAG</text>
      <text x="160" y="485" font-family="Arial" font-size="42" font-weight="bold" fill="#151520">ACT-OUT BOLE SITE</text>
    </svg>`;
    const input = await sharp(Buffer.from(svg))
      .jpeg({ quality: 88 })
      .toBuffer();

    const extracted = await extractCleanInkLines(input);
    expect(extracted.ruledRowsSuppressed).toBeGreaterThan(0);
    expect(extracted.lineBandsDetected).toBeGreaterThanOrEqual(2);
    expect(extracted.lines.length).toBe(extracted.lineBandsDetected);
    for (const crop of extracted.lines) {
      expect(crop.buffer.subarray(0, 4).toString('hex')).toBe('89504e47');
      expect(crop.width).toBeGreaterThan(40);
      expect(crop.height).toBeGreaterThan(20);
      expect(crop.box[2]).toBeGreaterThan(10);
    }

    const cleaned = await cleanNotebookPage(input);
    // Stitched canvas drops empty bottom/top paper regions cleanly
    expect(cleaned.height).toBeLessThan(2000);
    expect(cleaned.sourceWidth).toBe(1000);
    expect(cleaned.sourceHeight).toBe(1200);
  });

  it('deskews tilted ruled notebook paper with dark side margin and drops empty ruled lines', async () => {
    const ruled = Array.from({ length: 14 }, (_, idx) => {
      const y = 80 + idx * 80;
      return `<line x1="0" y1="${y}" x2="900" y2="${y}" stroke="#222530" stroke-width="2"/>`;
    }).join('\n');

    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1200">
      <rect width="100%" height="100%" fill="#e8e5dd"/>
      <g transform="rotate(2.4 500 600)">
        ${ruled}
        <text x="140" y="315" font-family="Arial" font-size="44" font-weight="bold" fill="#101015">120 BAGS CEMENT OUT</text>
        <text x="140" y="395" font-family="Arial" font-size="44" font-weight="bold" fill="#101015">200 PCS BLOCK IN</text>
      </g>
      <rect x="920" y="0" width="80" height="1200" fill="#141414"/>
    </svg>`;
    const input = await sharp(Buffer.from(svg))
      .jpeg({ quality: 88 })
      .toBuffer();

    const extracted = await extractCleanInkLines(input);
    expect(extracted.ruledRowsSuppressed).toBeGreaterThan(0);
    // Should keep ONLY the 2 text rows, ignoring the 12 empty tilted ruled lines and right border
    expect(extracted.lineBandsDetected).toBe(2);
    expect(extracted.lines.length).toBe(2);
  });
});
