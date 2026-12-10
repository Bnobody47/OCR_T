import 'dotenv/config';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { envSchema, type EnvConfig } from '../config/env.schema.js';
import { detectFileSignature } from '../ingestion/file-signature.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { OcrProviderRegistry } from '../ocr/ocr-provider.registry.js';
import {
  OcrRouterService,
  type RoutingMode,
} from '../ocr/ocr-router.service.js';
import { FakeOcrProvider } from '../ocr/providers/fake-ocr.provider.js';
import { LocalHtrOcrProvider } from '../ocr/providers/local-htr-ocr.provider.js';
import {
  TesseractHandwritingOcrProvider,
  TesseractOcrProvider,
} from '../ocr/providers/tesseract-ocr.provider.js';
import { PreprocessingService } from '../preprocessing/preprocessing.service.js';

function parseArgs(argv: string[]) {
  let filePath: string | undefined;
  let providerName: string | undefined = process.env.npm_config_provider;
  let routing: RoutingMode | undefined = process.env.npm_config_routing as
    RoutingMode | undefined;
  let hints = process.env.npm_config_lang
    ? process.env.npm_config_lang
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
    : ['am', 'en'];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--provider' && argv[i + 1]) {
      providerName = argv[++i];
    } else if (arg.startsWith('--provider=')) {
      providerName = arg.slice('--provider='.length);
    } else if (arg === '--routing' && argv[i + 1]) {
      routing = argv[++i] as RoutingMode;
    } else if (arg.startsWith('--routing=')) {
      routing = arg.slice('--routing='.length) as RoutingMode;
    } else if (arg === '--lang' && argv[i + 1]) {
      hints = argv[++i]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (arg.startsWith('--lang=')) {
      hints = arg
        .slice('--lang='.length)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (!arg.startsWith('-')) {
      if (!filePath) {
        filePath = arg;
      } else if (!providerName) {
        providerName = arg;
      }
    }
  }

  return { filePath, providerName, routing, hints };
}

async function main() {
  const { filePath, providerName, routing, hints } = parseArgs(
    process.argv.slice(2),
  );
  if (!filePath) {
    console.error(
      'Usage: npm run try -- <image-or-pdf> [--provider tesseract|fake] [--routing vlm_only|cascade] [--lang am,en]',
    );
    process.exit(1);
  }

  const env = envSchema.parse({
    ...process.env,
    API_KEY: process.env.API_KEY || 'cli-local',
    DATABASE_URL:
      process.env.DATABASE_URL ||
      'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db',
  });
  const config = new ConfigService<EnvConfig, true>(env);

  const resolvedPath = path.resolve(filePath);
  const originalBuffer = await fs.readFile(resolvedPath);
  const sig = detectFileSignature(originalBuffer);

  const preprocessing = new PreprocessingService(config);
  const localHtr = new LocalHtrOcrProvider(config);
  const registry = new OcrProviderRegistry(
    new FakeOcrProvider(),
    new TesseractOcrProvider(config),
    new TesseractHandwritingOcrProvider(config),
    localHtr,
  );
  const router = new OcrRouterService(registry, preprocessing, config);
  try {
    const effectiveRouting: RoutingMode =
      routing ?? (providerName ? 'vlm_only' : env.OCR_ROUTING);

    if (sig.kind === 'pdf') {
      const pdfService = new PdfService(config);
      const pdfPages = await pdfService.extractPages(
        originalBuffer,
        env.MAX_PAGES,
      );
      const summaries = [];
      const texts: string[] = [];

      for (const pdfPage of pdfPages) {
        if (pdfPage.source === 'pdf_text_layer' && pdfPage.textLayer) {
          summaries.push({
            pageNumber: pdfPage.pageNumber,
            source: 'pdf_text_layer',
            languages: pdfPage.languages,
            flags: [],
          });
          texts.push(
            `--- Page ${pdfPage.pageNumber} (pdf_text_layer) ---\n${pdfPage.textLayer}`,
          );
        } else {
          const routed = await router.routePage({
            originalImageBuffer: pdfPage.pngBuffer,
            languageHints: hints,
            pageNumber: pdfPage.pageNumber,
            requestedProvider: providerName ?? null,
            routingModeOverride: effectiveRouting,
          });
          summaries.push({
            pageNumber: pdfPage.pageNumber,
            source: 'ocr',
            routing: routed.routingDetail,
            kind: routed.result.kind,
            languages: routed.result.languages,
            legibility: routed.result.legibility,
            flags: routed.flags,
            latencyMs: routed.result.latencyMs,
            usage: routed.result.usage ?? null,
          });
          texts.push(
            `--- Page ${pdfPage.pageNumber} (${routed.providerName}) ---\n${routed.result.text}`,
          );
        }
      }

      console.log('=== OCR Result (PDF) ===');
      console.log(
        JSON.stringify({ file: resolvedPath, pages: summaries }, null, 2),
      );
      console.log('\n=== Transcription ===');
      console.log(texts.join('\n\n'));
      return;
    }

    const routed = await router.routePage({
      originalImageBuffer: originalBuffer,
      languageHints: hints,
      pageNumber: 1,
      requestedProvider: providerName ?? null,
      routingModeOverride: effectiveRouting,
    });

    console.log('=== OCR Result ===');
    console.log(
      JSON.stringify(
        {
          file: resolvedPath,
          provider: routed.providerName,
          preprocessProfile: routed.preprocessProfile,
          routing: routed.routingDetail,
          kind: routed.result.kind,
          languages: routed.result.languages,
          legibility: routed.result.legibility,
          flags: routed.flags,
          latencyMs: routed.result.latencyMs,
          usage: routed.result.usage ?? null,
        },
        null,
        2,
      ),
    );
    console.log('\n=== Transcription ===');
    console.log(routed.result.text);
  } finally {
    await localHtr.onModuleDestroy();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
