import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { envSchema, type EnvConfig } from '../config/env.schema.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { MasterService } from '../master/master.service.js';
import { normalizeEthiopicHomophones } from '../master/text-normalizer.js';
import { extractCleanInkLines } from '../preprocessing/notebook-cleaner.js';
import { LocalStorageService } from '../storage/local-storage.service.js';

interface VerifiedSampleRow {
  id?: string;
  imagePath?: string;
  sourceOriginalPath?: string | null;
  verifiedText?: string;
  languages?: string[];
}

function buildDomainLineTemplates(words: string[]): string[] {
  const amItems = words.filter((w) => /[\u1200-\u137F]/.test(w)).slice(0, 30);
  const enItems = words.filter((w) => /^[A-Za-z0-9-]+$/.test(w)).slice(0, 30);
  const lines = new Set<string>([
    'Stock Issue Voucher / የዕቃ ወጪ ደብዳቤ',
    'Stock Receipt Voucher / የዕቃ ገቢ ደብዳቤ',
    'MAT-CMT-OPC 120 bags OPC Cement',
    'MAT-RBR-12 45 pcs Rebar 12mm',
    '120 ከረጢት ሲሚንቶ ኦፒሲ',
    '45 ፍሬ ብረት 12 ሚሜ',
    'Site: Bole Project Date: 2026-12-07',
  ]);
  for (let i = 0; i < Math.min(amItems.length, 20); i++) {
    const qty = ((i + 1) * 15) % 250 || 10;
    lines.add(`${qty} ከረጢት ${amItems[i]}`);
    lines.add(`${amItems[i]} - ${qty} ፍሬ`);
  }
  for (let i = 0; i < Math.min(enItems.length, 20); i++) {
    const qty = ((i + 2) * 10) % 200 || 25;
    lines.add(`${qty} pcs ${enItems[i]}`);
    lines.add(`OUT ${qty} bags ${enItems[i]}`);
  }
  return [...lines];
}

async function main() {
  const outRoot = path.resolve(process.cwd(), 'training', 'exports');
  const linesDir = path.join(outRoot, 'verified-lines');
  await fs.mkdir(linesDir, { recursive: true });

  const env = envSchema.parse({
    ...process.env,
    API_KEY: process.env.API_KEY || 'export-cli',
    DATABASE_URL:
      process.env.DATABASE_URL ||
      'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db',
  });
  const config = new ConfigService<EnvConfig, true>(env);
  const storage = new LocalStorageService(config);
  const pdfService = new PdfService(config);
  const masterService = new MasterService(storage, pdfService);
  await masterService.onModuleInit();

  const records = await masterService.getAllRecords();
  const vocabTokens = new Set<string>();

  for (const rec of records) {
    const parts = [
      rec.code,
      ...rec.verifiedText.split(/[|/\n]/),
      ...rec.aliases,
    ];
    for (const part of parts) {
      const cleaned = part.replace(/[\u1360-\u1368]/g, ' ').trim();
      for (const tok of cleaned.split(/\s+/)) {
        const t = tok.replace(/^[,.:;()"']+|[,.:;()"']+$/g, '').trim();
        if (t.length >= 2 && t.length <= 40) {
          vocabTokens.add(t);
          vocabTokens.add(normalizeEthiopicHomophones(t));
        }
      }
    }
  }

  const wordList = [...vocabTokens].sort((a, b) => a.localeCompare(b));
  await fs.writeFile(
    path.join(outRoot, 'inventory-words.txt'),
    wordList.join('\n') + '\n',
    'utf8',
  );

  const domainLines = buildDomainLineTemplates(wordList);
  await fs.writeFile(
    path.join(outRoot, 'domain-lines.txt'),
    domainLines.join('\n') + '\n',
    'utf8',
  );

  let exportedPairs = 0;
  const manifestLines: string[] = [];
  const verifiedKey = 'verified/samples.jsonl';

  if (await storage.exists(verifiedKey)) {
    const rawJsonl = (await storage.read(verifiedKey)).toString('utf8');
    let sampleIdx = 0;

    for (const line of rawJsonl.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      sampleIdx++;
      let row: VerifiedSampleRow;
      try {
        row = JSON.parse(trimmed) as VerifiedSampleRow;
      } catch {
        continue;
      }

      const textLines = (row.verifiedText ?? '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      if (textLines.length === 0) continue;

      const candidateKey =
        row.sourceOriginalPath &&
        !row.sourceOriginalPath.toLowerCase().endsWith('.pdf') &&
        (await storage.exists(row.sourceOriginalPath))
          ? row.sourceOriginalPath
          : row.imagePath && (await storage.exists(row.imagePath))
            ? row.imagePath
            : null;

      if (!candidateKey) continue;
      const imgBuf = await storage.read(candidateKey);
      const extracted = await extractCleanInkLines(imgBuf);

      // Only pair lines automatically when the detected crop count equals human verified line count,
      // avoiding noisy mis-aligned training ground truth.
      if (extracted.lines.length === textLines.length) {
        for (let i = 0; i < textLines.length; i++) {
          const stem = `sample-${String(sampleIdx).padStart(4, '0')}-line-${String(i + 1).padStart(2, '0')}`;
          await fs.writeFile(
            path.join(linesDir, `${stem}.png`),
            extracted.lines[i].buffer,
          );
          await fs.writeFile(
            path.join(linesDir, `${stem}.gt.txt`),
            textLines[i],
            'utf8',
          );
          manifestLines.push(
            JSON.stringify({
              image: `${stem}.png`,
              text: textLines[i],
              languages: row.languages ?? ['am', 'en'],
              aligned: true,
            }),
          );
          exportedPairs++;
        }
      } else {
        const stem = `sample-${String(sampleIdx).padStart(4, '0')}-full`;
        await fs.writeFile(
          path.join(linesDir, `${stem}.png`),
          extracted.buffer,
        );
        await fs.writeFile(
          path.join(linesDir, `${stem}.gt.txt`),
          textLines.join(' '),
          'utf8',
        );
        manifestLines.push(
          JSON.stringify({
            image: `${stem}.png`,
            text: textLines.join(' '),
            languages: row.languages ?? ['am', 'en'],
            aligned: false,
            lineCount: textLines.length,
          }),
        );
      }
    }
  }

  await fs.writeFile(
    path.join(linesDir, 'manifest.jsonl'),
    manifestLines.join('\n') + (manifestLines.length ? '\n' : ''),
    'utf8',
  );

  console.log(
    JSON.stringify(
      {
        outputDir: outRoot,
        masterRecords: records.length,
        inventoryWords: wordList.length,
        domainSyntheticTemplates: domainLines.length,
        alignedLinePairsExported: exportedPairs,
        manifestRows: manifestLines.length,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
