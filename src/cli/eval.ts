import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { z } from 'zod';
import { envSchema, type EnvConfig } from '../config/env.schema.js';
import {
  aggregateByProvider,
  evaluateTargets,
  formatCsvReport,
  formatMarkdownReport,
  type EvalPageRecord,
  type EvalTargets,
} from '../eval/eval.metrics.js';
import { detectFileSignature } from '../ingestion/file-signature.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { OcrProviderRegistry } from '../ocr/ocr-provider.registry.js';
import { OcrRouterService } from '../ocr/ocr-router.service.js';
import { FakeOcrProvider } from '../ocr/providers/fake-ocr.provider.js';
import { GeminiOcrProvider } from '../ocr/providers/gemini-ocr.provider.js';
import { OpenAiOcrProvider } from '../ocr/providers/openai-ocr.provider.js';
import { TesseractOcrProvider } from '../ocr/providers/tesseract-ocr.provider.js';
import { PreprocessingService } from '../preprocessing/preprocessing.service.js';

const groundTruthSchema = z.object({
  profile: z.string().optional().default('generic'),
  languageHints: z.array(z.string()).optional().default(['am', 'en']),
  pages: z
    .array(
      z.object({
        number: z.number().int().min(1),
        kind: z.enum(['printed', 'handwritten', 'mixed', 'unknown']),
        languages: z.array(z.string()),
        text: z.string(),
      }),
    )
    .min(1),
  fields: z.record(z.string(), z.unknown()).nullable().optional(),
});

const SUPPORTED_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.pdf']);

function parseArgs(argv: string[]) {
  let providersRaw =
    process.env.npm_config_providers ?? 'tesseract,cascade,fake';
  let datasetDir = process.env.npm_config_dataset ?? './eval/dataset';
  let targetsPath = process.env.npm_config_targets ?? './eval/targets.json';
  let outDir = process.env.npm_config_out ?? './eval/reports';

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--providers' && argv[i + 1]) {
      providersRaw = argv[++i];
    } else if (arg.startsWith('--providers=')) {
      providersRaw = arg.slice('--providers='.length);
    } else if (arg === '--dataset' && argv[i + 1]) {
      datasetDir = argv[++i];
    } else if (arg.startsWith('--dataset=')) {
      datasetDir = arg.slice('--dataset='.length);
    } else if (arg === '--targets' && argv[i + 1]) {
      targetsPath = argv[++i];
    } else if (arg.startsWith('--targets=')) {
      targetsPath = arg.slice('--targets='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    }
  }

  const providers = providersRaw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  return { providers, datasetDir, targetsPath, outDir };
}

interface DatasetItem {
  id: string;
  mediaPath: string;
  gt: z.infer<typeof groundTruthSchema>;
}

async function discoverDataset(datasetDir: string): Promise<DatasetItem[]> {
  const absDir = path.resolve(datasetDir);
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  const filesByStem = new Map<string, { media?: string; json?: string }>();

  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    const stem = path.basename(entry.name, path.extname(entry.name));
    const full = path.join(absDir, entry.name);
    const pair = filesByStem.get(stem) ?? {};

    if (ext === '.json') {
      pair.json = full;
    } else if (SUPPORTED_EXTS.has(ext)) {
      pair.media = full;
    }
    filesByStem.set(stem, pair);
  }

  const items: DatasetItem[] = [];
  for (const [id, pair] of [...filesByStem.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (!pair.media || !pair.json) continue;
    const rawJson = await fs.readFile(pair.json, 'utf8');
    const parsed = groundTruthSchema.parse(JSON.parse(rawJson));
    items.push({ id, mediaPath: pair.media, gt: parsed });
  }
  return items;
}

async function main() {
  const { providers, datasetDir, targetsPath, outDir } = parseArgs(
    process.argv.slice(2),
  );

  const env = envSchema.parse({
    ...process.env,
    API_KEY: process.env.API_KEY || 'eval-cli',
    DATABASE_URL:
      process.env.DATABASE_URL ||
      'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db',
  });
  const config = new ConfigService<EnvConfig, true>(env);

  const items = await discoverDataset(datasetDir);
  if (items.length === 0) {
    console.error(
      `No paired <id>.<jpg|png|webp|pdf> + <id>.json files found in ${path.resolve(datasetDir)}.`,
    );
    console.error('See eval/dataset/README.md for the ground-truth format.');
    process.exit(1);
  }

  const targetsRaw = await fs.readFile(path.resolve(targetsPath), 'utf8');
  const targets = JSON.parse(targetsRaw) as EvalTargets;

  const preprocessing = new PreprocessingService(config);
  const registry = new OcrProviderRegistry(
    new FakeOcrProvider(),
    new GeminiOcrProvider(config),
    new TesseractOcrProvider(config),
    new OpenAiOcrProvider(config),
  );
  const router = new OcrRouterService(registry, preprocessing, config);
  const pdfService = new PdfService(config);

  const records: EvalPageRecord[] = [];

  for (const providerMode of providers) {
    for (const item of items) {
      const buffer = await fs.readFile(item.mediaPath);
      const sig = detectFileSignature(buffer);

      const pageBuffers: Array<{
        pageNumber: number;
        buffer: Buffer;
        textLayer?: string;
        textLayerLangs?: string[];
      }> = [];

      if (sig.kind === 'pdf') {
        const pdfPages = await pdfService.extractPages(buffer, env.MAX_PAGES);
        for (const p of pdfPages) {
          pageBuffers.push({
            pageNumber: p.pageNumber,
            buffer: p.pngBuffer,
            textLayer:
              p.source === 'pdf_text_layer'
                ? (p.textLayer ?? undefined)
                : undefined,
            textLayerLangs: p.languages,
          });
        }
      } else {
        pageBuffers.push({ pageNumber: 1, buffer });
      }

      for (const gtPage of item.gt.pages) {
        const mediaPage = pageBuffers.find(
          (p) => p.pageNumber === gtPage.number,
        );
        if (!mediaPage) {
          throw new Error(
            `Dataset ${item.id}: ground truth references page ${gtPage.number}, but media only has ${pageBuffers.length} page(s)`,
          );
        }

        if (mediaPage.textLayer !== undefined) {
          records.push({
            documentId: item.id,
            pageNumber: gtPage.number,
            provider: providerMode,
            gtText: gtPage.text,
            predText: mediaPage.textLayer,
            gtKind: gtPage.kind,
            predKind: 'printed',
            gtLanguages: gtPage.languages,
            predLanguages:
              mediaPage.textLayerLangs && mediaPage.textLayerLangs.length > 0
                ? mediaPage.textLayerLangs
                : item.gt.languageHints,
            flags: [],
            latencyMs: 0,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            escalated: false,
          });
          continue;
        }

        const routed = await router.routePage({
          originalImageBuffer: mediaPage.buffer,
          languageHints: item.gt.languageHints,
          pageNumber: gtPage.number,
          requestedProvider: providerMode === 'cascade' ? null : providerMode,
          routingModeOverride:
            providerMode === 'cascade' ? 'cascade' : 'vlm_only',
        });

        records.push({
          documentId: item.id,
          pageNumber: gtPage.number,
          provider: providerMode,
          gtText: gtPage.text,
          predText: routed.result.text,
          gtKind: gtPage.kind,
          predKind: routed.result.kind,
          gtLanguages: gtPage.languages,
          predLanguages: routed.result.languages,
          flags: routed.flags,
          latencyMs: routed.result.latencyMs,
          inputTokens: routed.result.usage?.inputTokens ?? 0,
          outputTokens: routed.result.usage?.outputTokens ?? 0,
          totalTokens: routed.result.usage?.totalTokens ?? 0,
          escalated: routed.routingDetail.escalated,
        });
      }
    }
  }

  const summaries = aggregateByProvider(records);
  const checks = evaluateTargets(summaries, targets);
  const markdown = formatMarkdownReport(summaries, checks, datasetDir);
  const csv = formatCsvReport(summaries);

  const absOutDir = path.resolve(outDir);
  await fs.mkdir(absOutDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  await Promise.all([
    fs.writeFile(path.join(absOutDir, 'latest.md'), markdown, 'utf8'),
    fs.writeFile(path.join(absOutDir, 'latest.csv'), csv, 'utf8'),
    fs.writeFile(path.join(absOutDir, `report-${stamp}.md`), markdown, 'utf8'),
    fs.writeFile(path.join(absOutDir, `report-${stamp}.csv`), csv, 'utf8'),
  ]);

  console.log(markdown);
  console.log(`Reports written to ${absOutDir}`);

  const allPassed = checks.every((c) => c.passed);
  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
