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
import {
  buildMasterQueryResult,
  evaluateMasterTargets,
  findMasterLeakageViolations,
  formatMasterCsvReport,
  formatMasterMarkdownReport,
  masterQueryGroundTruthSchema,
  summarizeMasterEval,
  type MasterEvalQueryResult,
  type MasterQueryGroundTruth,
} from '../eval/master-eval.metrics.js';
import { detectFileSignature } from '../ingestion/file-signature.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { BarcodeDecoderService } from '../master/barcode-decoder.js';
import { MasterService } from '../master/master.service.js';
import { SafeMatcherService } from '../master/safe-matcher.service.js';
import { OcrProviderRegistry } from '../ocr/ocr-provider.registry.js';
import { OcrRouterService } from '../ocr/ocr-router.service.js';
import { FakeOcrProvider } from '../ocr/providers/fake-ocr.provider.js';
import { LocalHtrOcrProvider } from '../ocr/providers/local-htr-ocr.provider.js';
import {
  TesseractHandwritingOcrProvider,
  TesseractOcrProvider,
} from '../ocr/providers/tesseract-ocr.provider.js';
import { PreprocessingService } from '../preprocessing/preprocessing.service.js';
import { LocalStorageService } from '../storage/local-storage.service.js';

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

type EvalMode = 'all' | 'ocr' | 'master';

function parseArgs(argv: string[]) {
  let providersRaw = process.env.npm_config_providers ?? 'tesseract';
  let datasetDir = process.env.npm_config_dataset ?? './eval/dataset';
  let masterQueriesDir =
    process.env.npm_config_master_queries ?? './eval/master-queries';
  let targetsPath = process.env.npm_config_targets ?? './eval/targets.json';
  let outDir = process.env.npm_config_out ?? './eval/reports';
  let modeRaw = process.env.npm_config_mode ?? 'all';
  let storageDirOverride = process.env.npm_config_library;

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
    } else if (arg === '--master-queries' && argv[i + 1]) {
      masterQueriesDir = argv[++i];
    } else if (arg.startsWith('--master-queries=')) {
      masterQueriesDir = arg.slice('--master-queries='.length);
    } else if (arg === '--targets' && argv[i + 1]) {
      targetsPath = argv[++i];
    } else if (arg.startsWith('--targets=')) {
      targetsPath = arg.slice('--targets='.length);
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i];
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length);
    } else if (arg === '--mode' && argv[i + 1]) {
      modeRaw = argv[++i];
    } else if (arg.startsWith('--mode=')) {
      modeRaw = arg.slice('--mode='.length);
    } else if (arg === '--library' && argv[i + 1]) {
      storageDirOverride = argv[++i];
    } else if (arg.startsWith('--library=')) {
      storageDirOverride = arg.slice('--library='.length);
    }
  }

  const mode: EvalMode =
    modeRaw === 'ocr' || modeRaw === 'master' ? modeRaw : 'all';

  const providers = providersRaw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);

  return {
    providers,
    datasetDir,
    masterQueriesDir,
    targetsPath,
    outDir,
    mode,
    storageDirOverride,
  };
}

interface DatasetItem {
  id: string;
  mediaPath: string;
  gt: z.infer<typeof groundTruthSchema>;
}

interface MasterQueryItem {
  id: string;
  mediaPath?: string;
  gt: MasterQueryGroundTruth;
}

async function listMediaFiles(dir: string): Promise<string[]> {
  try {
    const absDir = path.resolve(dir);
    const entries = await fs.readdir(absDir, { withFileTypes: true });
    return entries
      .filter(
        (e) =>
          e.isFile() && SUPPORTED_EXTS.has(path.extname(e.name).toLowerCase()),
      )
      .map((e) => path.join(absDir, e.name));
  } catch {
    return [];
  }
}

async function discoverDataset(datasetDir: string): Promise<DatasetItem[]> {
  try {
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
  } catch {
    return [];
  }
}

async function discoverMasterQueries(
  queriesDir: string,
): Promise<MasterQueryItem[]> {
  try {
    const absDir = path.resolve(queriesDir);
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

    const items: MasterQueryItem[] = [];
    for (const [id, pair] of [...filesByStem.entries()].sort((a, b) =>
      a[0].localeCompare(b[0]),
    )) {
      if (!pair.json) continue;
      const rawJson = await fs.readFile(pair.json, 'utf8');
      const gt = masterQueryGroundTruthSchema.parse(JSON.parse(rawJson));
      if (!pair.media && gt.ocrTextOverride === undefined) {
        throw new Error(
          `Master query "${id}" requires either a companion image/PDF or "ocrTextOverride" in ${pair.json}`,
        );
      }
      items.push({ id, mediaPath: pair.media, gt });
    }
    return items;
  } catch (err) {
    if (
      err instanceof Error &&
      'code' in err &&
      (err as { code?: string }).code === 'ENOENT'
    ) {
      return [];
    }
    throw err;
  }
}

async function main() {
  const {
    providers,
    datasetDir,
    masterQueriesDir,
    targetsPath,
    outDir,
    mode,
    storageDirOverride,
  } = parseArgs(process.argv.slice(2));

  const env = envSchema.parse({
    ...process.env,
    API_KEY: process.env.API_KEY || 'eval-cli',
    DATABASE_URL:
      process.env.DATABASE_URL ||
      'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db',
    ...(storageDirOverride ? { STORAGE_LOCAL_DIR: storageDirOverride } : {}),
  });
  const config = new ConfigService<EnvConfig, true>(env);

  const targetsRaw = await fs.readFile(path.resolve(targetsPath), 'utf8');
  const targets = JSON.parse(targetsRaw) as EvalTargets;

  const preprocessing = new PreprocessingService(config);
  const localHtr = new LocalHtrOcrProvider(config);
  const registry = new OcrProviderRegistry(
    new FakeOcrProvider(),
    new TesseractOcrProvider(config),
    new TesseractHandwritingOcrProvider(config),
    localHtr,
  );
  const router = new OcrRouterService(registry, preprocessing, config);
  const pdfService = new PdfService(config);

  const storage = new LocalStorageService(config);
  const masterService = new MasterService(storage, pdfService);
  const barcodeDecoder = new BarcodeDecoderService();
  const safeMatcher = new SafeMatcherService(
    masterService,
    barcodeDecoder,
    storage,
    undefined,
    config,
  );

  const allMasterRecords = await masterService.getAllRecords();
  const datasetMediaFiles = await listMediaFiles(datasetDir);
  const queryMediaFiles = await listMediaFiles(masterQueriesDir);
  const leakageViolations = await findMasterLeakageViolations(
    allMasterRecords,
    [...datasetMediaFiles, ...queryMediaFiles],
  );
  if (leakageViolations.length > 0) {
    console.error('TEST_LEAKAGE_DETECTED:');
    for (const v of leakageViolations) {
      console.error(
        `  - ${v.evalFile} matches Master record ${v.recordCode} image "${v.sourceImageFilename}" (sha256: ${v.sha256})`,
      );
    }
  }

  const absOutDir = path.resolve(outDir);
  await fs.mkdir(absOutDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');

  let overallPassed = leakageViolations.length === 0;
  let ranAny = false;

  if (mode === 'ocr' || mode === 'all') {
    const items = await discoverDataset(datasetDir);
    if (items.length === 0) {
      if (mode === 'ocr') {
        console.error(
          `No paired <id>.<jpg|png|webp|pdf> + <id>.json files found in ${path.resolve(datasetDir)}.`,
        );
        console.error(
          'See eval/dataset/README.md for the ground-truth format.',
        );
        process.exit(1);
      }
    } else {
      ranAny = true;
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
            const pdfPages = await pdfService.extractPages(
              buffer,
              env.MAX_PAGES,
            );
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
                  mediaPage.textLayerLangs &&
                  mediaPage.textLayerLangs.length > 0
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
              requestedProvider:
                providerMode === 'cascade' ? null : providerMode,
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

      await Promise.all([
        fs.writeFile(path.join(absOutDir, 'latest.md'), markdown, 'utf8'),
        fs.writeFile(path.join(absOutDir, 'latest.csv'), csv, 'utf8'),
        fs.writeFile(
          path.join(absOutDir, `report-${stamp}.md`),
          markdown,
          'utf8',
        ),
        fs.writeFile(path.join(absOutDir, `report-${stamp}.csv`), csv, 'utf8'),
      ]);

      console.log(markdown);
      if (!checks.every((c) => c.passed)) {
        overallPassed = false;
      }
    }
  }

  if (mode === 'master' || mode === 'all') {
    const queryItems = await discoverMasterQueries(masterQueriesDir);
    if (queryItems.length === 0) {
      if (mode === 'master') {
        console.error(
          `No master query JSON files found in ${path.resolve(masterQueriesDir)}.`,
        );
        console.error(
          'See eval/master-queries/README.md for the query schema.',
        );
        process.exit(1);
      }
    } else {
      ranAny = true;
      const results: MasterEvalQueryResult[] = [];

      for (const item of queryItems) {
        const started = Date.now();
        let ocrText = item.gt.ocrTextOverride ?? '';
        let ocrConfidence = item.gt.ocrConfidence;
        let pageSource: 'OCR' | 'PDF_TEXT_LAYER' = 'OCR';
        let imageBuffer: Buffer | undefined;

        if (item.mediaPath) {
          const rawBuf = await fs.readFile(item.mediaPath);
          const sig = detectFileSignature(rawBuf);

          if (sig.kind === 'pdf') {
            const pdfPages = await pdfService.extractPages(rawBuf, 1);
            const first = pdfPages[0];
            if (first) {
              imageBuffer = first.pngBuffer;
              if (item.gt.ocrTextOverride === undefined) {
                if (first.source === 'pdf_text_layer' && first.textLayer) {
                  ocrText = first.textLayer;
                  pageSource = 'PDF_TEXT_LAYER';
                  ocrConfidence = 100;
                } else {
                  const routed = await router.routePage({
                    originalImageBuffer: first.pngBuffer,
                    languageHints: item.gt.languageHints,
                    pageNumber: 1,
                    requestedProvider: 'tesseract',
                    routingModeOverride: 'vlm_only',
                  });
                  ocrText = routed.result.text;
                  ocrConfidence = routed.routingDetail.primaryConfidence;
                }
              }
            }
          } else {
            imageBuffer = rawBuf;
            if (item.gt.ocrTextOverride === undefined) {
              const routed = await router.routePage({
                originalImageBuffer: rawBuf,
                languageHints: item.gt.languageHints,
                pageNumber: 1,
                requestedProvider: 'tesseract',
                routingModeOverride: 'vlm_only',
              });
              ocrText = routed.result.text;
              ocrConfidence = routed.routingDetail.primaryConfidence;
            }
          }
        }

        const matched = await safeMatcher.matchPageText({
          ocrText,
          ocrConfidence,
          pageSource,
          imageBuffer,
          recordsOverride: allMasterRecords,
        });

        results.push(
          buildMasterQueryResult({
            id: item.id,
            gt: item.gt,
            predictedStatus: matched.status,
            predictedCode: matched.match?.record.code ?? null,
            topCandidateCode: matched.candidates[0]?.record.code ?? null,
            score: matched.match?.score ?? matched.candidates[0]?.score ?? null,
            flags: matched.flags,
            latencyMs: Date.now() - started,
          }),
        );
      }

      const masterSummary = summarizeMasterEval(results, leakageViolations);
      const masterCheck = evaluateMasterTargets(masterSummary, targets);
      const masterMd = formatMasterMarkdownReport(
        masterSummary,
        masterCheck,
        masterQueriesDir,
      );
      const masterCsv = formatMasterCsvReport(masterSummary);

      await Promise.all([
        fs.writeFile(
          path.join(absOutDir, 'master-latest.md'),
          masterMd,
          'utf8',
        ),
        fs.writeFile(
          path.join(absOutDir, 'master-latest.csv'),
          masterCsv,
          'utf8',
        ),
        fs.writeFile(
          path.join(absOutDir, `master-report-${stamp}.md`),
          masterMd,
          'utf8',
        ),
        fs.writeFile(
          path.join(absOutDir, `master-report-${stamp}.csv`),
          masterCsv,
          'utf8',
        ),
      ]);

      console.log(masterMd);
      if (!masterCheck.passed) {
        overallPassed = false;
      }
    }
  }

  if (!ranAny) {
    console.error(
      `Nothing to evaluate: neither ${path.resolve(datasetDir)} nor ${path.resolve(masterQueriesDir)} contained inputs.`,
    );
    process.exit(1);
  }

  await localHtr.onModuleDestroy();
  console.log(`Reports written to ${absOutDir}`);
  if (!overallPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
