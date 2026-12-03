import type { MasterRecord } from './master-library.types.js';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fieldValue(record: MasterRecord, key: string): string {
  const val = record.fields?.[key];
  if (typeof val === 'string') return val.trim();
  if (typeof val === 'number') return String(val);
  return '';
}

/**
 * Renders an offline A4-ready HTML printable form (for letter/form records)
 * or warehouse QR bin label (for item/unit/phrase records), embedding the
 * vector QR SVG cleanly so it scans accurately after handwriting is filled in.
 */
export function renderPrintableMasterForm(
  record: MasterRecord,
  qrSvg: string,
): string {
  const safeCode = escapeHtml(record.code);
  const safeType = escapeHtml(record.type.toUpperCase());
  const safeLang = escapeHtml(record.language);
  const safeText = escapeHtml(record.verifiedText);
  const isDocForm = record.type === 'letter' || record.type === 'form';

  const blankRowsHtml = Array.from({ length: 8 }, (_, idx) => {
    const n = idx + 1;
    return `<tr>
      <td class="num">${n}</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
      <td>&nbsp;</td>
    </tr>`;
  }).join('\n');

  const refNo = escapeHtml(fieldValue(record, 'refNo'));
  const dateVal = escapeHtml(fieldValue(record, 'date'));
  const siteVal = escapeHtml(fieldValue(record, 'site'));
  const unitVal = escapeHtml(fieldValue(record, 'unit'));
  const aliasesStr = escapeHtml(record.aliases.join(' | '));

  const bodySection = isDocForm
    ? `
      <div class="meta-grid">
        <div class="box"><span class="lbl">Ref No / ቁጥር:</span><span class="val">${refNo || '________________'}</span></div>
        <div class="box"><span class="lbl">Date / ቀን (E.C. / G.C.):</span><span class="val">${dateVal || '____ / ____ / ______'}</span></div>
        <div class="box"><span class="lbl">From / ከ:</span><span class="val">${escapeHtml(fieldValue(record, 'sender')) || '________________________'}</span></div>
        <div class="box"><span class="lbl">To / ለ:</span><span class="val">${escapeHtml(fieldValue(record, 'receiver')) || siteVal || '________________________'}</span></div>
      </div>

      <div class="ref-banner">
        <div class="lbl">Master Template Summary / ዋና መግለጫ</div>
        <div class="ref-text">${safeText}</div>
      </div>

      <p class="tip">
        <strong>Writing Guide for Clean Scanning:</strong> Write item codes clearly in BLOCK LETTERS (for example <code>MAT-CMT-OPC</code>, <code>MAT-RBR-12</code>, <code>UNIT-BAG</code>) and keep digits inside each column box. Keep the top-right QR corner uncovered and photograph at high resolution (&ge; 1500px / 300 DPI).
      </p>

      <table>
        <thead>
          <tr>
            <th style="width: 36px">#</th>
            <th style="width: 145px">Code / ኮድ (e.g. MAT-CMT-OPC)</th>
            <th>Item Description / የዕቃ ስም</th>
            <th style="width: 90px">Qty / ብዛት</th>
            <th style="width: 95px">Unit / መለኪያ</th>
          </tr>
        </thead>
        <tbody>
          ${blankRowsHtml}
        </tbody>
      </table>

      <div class="sig-row">
        <div class="sig-box">Prepared By / ያዘጋጀው ______________________</div>
        <div class="sig-box">Approved By / ያጸደቀው &amp; Stamp ______________________</div>
      </div>`
    : `
      <div class="label-card">
        <div><strong>Code / መለያ:</strong> ${safeCode}</div>
        <div><strong>Verified Text / ትክክለኛ ጽሑፍ:</strong> ${safeText}</div>
        ${unitVal ? `<div><strong>Default Unit / መለኪያ:</strong> ${unitVal}</div>` : ''}
        ${aliasesStr ? `<div><strong>Aliases / ተመሳሳይ ስሞች:</strong> ${aliasesStr}</div>` : ''}
      </div>`;

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Printable Master Template — ${safeCode}</title>
    <style>
      @page { size: A4; margin: 14mm; }
      body {
        font-family: 'Ebrima', 'Nyala', 'Noto Sans Ethiopic', Arial, sans-serif;
        color: #111827;
        margin: 0 auto;
        max-width: 820px;
        padding: 20px;
        background: #ffffff;
      }
      .toolbar {
        display: flex;
        justify-content: space-between;
        align-items: center;
        margin-bottom: 14px;
        padding: 8px 12px;
        background: #f1f5f9;
        border: 1px solid #cbd5e1;
        border-radius: 6px;
      }
      .print-btn {
        background: #0284c7;
        color: #ffffff;
        border: none;
        border-radius: 6px;
        padding: 8px 14px;
        font-weight: 700;
        cursor: pointer;
      }
      @media print {
        .toolbar { display: none; }
        body { padding: 0; }
      }
      .sheet-header {
        display: flex;
        justify-content: space-between;
        align-items: flex-start;
        border-bottom: 2px solid #0f172a;
        padding-bottom: 12px;
        margin-bottom: 14px;
        gap: 16px;
      }
      .sheet-title h1 {
        margin: 0 0 6px;
        font-size: 20px;
      }
      .pill {
        display: inline-block;
        font-size: 11px;
        font-weight: 700;
        border: 1px solid #334155;
        padding: 2px 8px;
        border-radius: 4px;
        margin-right: 6px;
      }
      .qr-box {
        border: 1px solid #0f172a;
        padding: 6px;
        text-align: center;
        min-width: 126px;
      }
      .qr-box svg {
        width: 112px;
        height: 112px;
        display: block;
        margin: 0 auto;
      }
      .qr-code-caption {
        font-family: Consolas, monospace;
        font-size: 11px;
        font-weight: 700;
        margin-top: 4px;
      }
      .meta-grid {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 10px;
        margin-bottom: 12px;
      }
      .box {
        border: 1px solid #64748b;
        padding: 8px 10px;
        font-size: 13px;
      }
      .lbl {
        font-size: 11px;
        font-weight: 700;
        color: #334155;
        display: block;
        margin-bottom: 3px;
      }
      .ref-banner {
        border: 1px solid #94a3b8;
        background: #f8fafc;
        padding: 8px 10px;
        margin-bottom: 10px;
        font-size: 12px;
      }
      .tip {
        font-size: 11px;
        color: #334155;
        margin: 8px 0 12px;
      }
      table {
        width: 100%;
        border-collapse: collapse;
        margin-bottom: 18px;
      }
      th, td {
        border: 1px solid #334155;
        padding: 10px 8px;
        text-align: left;
        font-size: 12px;
      }
      th {
        background: #e2e8f0;
        font-weight: 700;
      }
      td {
        height: 34px;
      }
      td.num {
        text-align: center;
        color: #475569;
      }
      .sig-row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: 16px;
        margin-top: 18px;
        font-size: 12px;
      }
      .label-card {
        border: 1px dashed #334155;
        padding: 14px;
        font-size: 14px;
        line-height: 1.7;
      }
    </style>
  </head>
  <body>
    <div class="toolbar">
      <span>Print-ready offline Master QR Template (${safeCode})</span>
      <button class="print-btn" type="button" onclick="window.print()">Print / Save PDF</button>
    </div>
    <div class="sheet-header">
      <div class="sheet-title">
        <h1>Master Reference Form &mdash; ${safeCode}</h1>
        <span class="pill">${safeType}</span>
        <span class="pill">LANG: ${safeLang}</span>
        <span class="pill">CODE: ${safeCode}</span>
      </div>
      <div class="qr-box">
        ${qrSvg}
        <div class="qr-code-caption">${safeCode}</div>
      </div>
    </div>
    ${bodySection}
  </body>
</html>`;
}
