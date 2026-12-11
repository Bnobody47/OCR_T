import { Processor, WorkerHost } from '@nestjs/bullmq';
import {
  Inject,
  Logger,
  Optional,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Job } from 'bullmq';
import type { EnvConfig } from '../config/env.schema.js';
import {
  DocumentStatus,
  ExtractionSource,
  PageKind,
  PageSource,
  type Prisma,
} from '../generated/prisma/client.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { MasterService } from '../master/master.service.js';
import {
  SafeMatcherService,
  type PageMatchResult,
} from '../master/safe-matcher.service.js';
import type { DocumentKind } from '../ocr/ocr-provider.interface.js';
import { OcrRouterService } from '../ocr/ocr-router.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../storage/storage.interface.js';
import {
  OCR_QUEUE,
  type ProcessDocumentJobData,
} from './documents.constants.js';
import { parseInventoryLetter } from './inventory-letter.parser.js';
import { computeReviewState } from './review-policy.js';

function mapPageKind(kind: DocumentKind): PageKind {
  switch (kind) {
    case 'printed':
      return PageKind.PRINTED;
    case 'handwritten':
      return PageKind.HANDWRITTEN;
    case 'mixed':
      return PageKind.MIXED;
    default:
      return PageKind.UNKNOWN;
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`OCR job timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

@Processor(OCR_QUEUE)
export class DocumentsProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(DocumentsProcessor.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly pdfService: PdfService,
    private readonly ocrRouter: OcrRouterService,
    private readonly config: ConfigService<EnvConfig, true>,
    @Optional() private readonly safeMatcher?: SafeMatcherService,
    @Optional() private readonly masterService?: MasterService,
  ) {
    super();
  }

  onApplicationBootstrap(): void {
    const concurrency = this.config.get('WORKER_CONCURRENCY', { infer: true });
    try {
      if (this.worker) {
        this.worker.concurrency = concurrency;
      }
    } catch {
      // Worker is not initialized when running DocumentsProcessor without BullMQ runtime
    }
  }

  async process(job: Job<ProcessDocumentJobData>): Promise<void> {
    const baseTimeoutMs = this.config.get('JOB_TIMEOUT_MS', { infer: true });
    const requestedPages = job.data.maxPages ?? 20;
    const timeoutMs =
      requestedPages > 20
        ? Math.max(baseTimeoutMs, requestedPages * 5000)
        : baseTimeoutMs;
    await withTimeout(this.runJob(job), timeoutMs);
  }

  private async runJob(job: Job<ProcessDocumentJobData>): Promise<void> {
    const {
      documentId,
      force,
      providerOverride,
      routingOverride,
      profileOverride,
      notebookClean,
      maxPages: jobMaxPages,
    } = job.data;

    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      include: { extractions: { select: { version: true } } },
    });

    if (!doc) {
      this.logger.warn(`Document not found for job`, { documentId });
      return;
    }

    if (doc.status === DocumentStatus.DONE && !force) {
      this.logger.log(`Skipping already completed document`, { documentId });
      return;
    }

    const activeRequestedProvider =
      providerOverride ?? doc.requestedProvider ?? null;
    const activeProfile = profileOverride ?? doc.profile;
    const envMaxPages = this.config.get('MAX_PAGES', { infer: true });
    const maxPages = Math.min(200, Math.max(1, jobMaxPages ?? envMaxPages));
    const routingMode =
      routingOverride ?? this.config.get('OCR_ROUTING', { infer: true });
    const reviewPolicy = this.config.get('REVIEW_POLICY', { infer: true });

    await this.prisma.document.update({
      where: { id: documentId },
      data: {
        status: DocumentStatus.PROCESSING,
        processingStartedAt: new Date(),
        error: null,
      },
    });

    try {
      const pageResults: Array<{
        number: number;
        imagePath: string;
        originalPath: string;
        kind: PageKind;
        rawKind: DocumentKind;
        languages: string[];
        legibility: 'clear' | 'uncertain' | 'illegible';
        source: PageSource;
        sourceLabel: 'ocr' | 'pdf_text_layer';
        flags: string[];
        provider: string;
        latencyMs: number;
        usage?: unknown;
        text: string;
        confidence?: number;
        scanBuffer?: Buffer;
        masterMatch?: PageMatchResult;
        routing?: unknown;
      }> = [];

      let nextPageNumber = 1;

      for (let i = 0; i < doc.originalPaths.length; i++) {
        const originalPath = doc.originalPaths[i];
        const mimeType = doc.mimeTypes[i] ?? '';
        const originalBuffer = await this.storage.read(originalPath);
        const isPdf =
          mimeType === 'application/pdf' ||
          originalPath.toLowerCase().endsWith('.pdf');

        if (isPdf) {
          const remaining = Math.max(1, maxPages - (nextPageNumber - 1));
          const pdfPages = await this.pdfService.extractPages(
            originalBuffer,
            remaining,
          );

          for (const pdfPage of pdfPages) {
            const pageNumber = nextPageNumber++;
            const pageImageKey = `pages/${documentId}/page-${pageNumber}.png`;

            if (pdfPage.source === 'pdf_text_layer' && pdfPage.textLayer) {
              await this.storage.save(pageImageKey, pdfPage.pngBuffer);
              pageResults.push({
                number: pageNumber,
                imagePath: pageImageKey,
                originalPath,
                kind: PageKind.PRINTED,
                rawKind: 'printed',
                languages:
                  pdfPage.languages.length > 0
                    ? pdfPage.languages
                    : doc.languageHints,
                legibility: 'clear',
                source: PageSource.PDF_TEXT_LAYER,
                sourceLabel: 'pdf_text_layer',
                flags: [],
                provider: 'pdf_text_layer',
                latencyMs: 0,
                text: pdfPage.textLayer,
                confidence: 100,
                scanBuffer: pdfPage.pngBuffer,
                routing: {
                  mode: routingMode,
                  source: 'pdf_text_layer',
                  escalated: false,
                },
              });
            } else {
              const routed = await this.ocrRouter.routePage({
                originalImageBuffer: pdfPage.pngBuffer,
                languageHints: doc.languageHints,
                pageNumber,
                requestedProvider: activeRequestedProvider,
                routingModeOverride: routingMode,
                notebookClean,
              });
              await this.storage.save(
                pageImageKey,
                routed.preprocessedImage.buffer,
              );
              const rawConf = (
                routed.result.raw as { confidence?: number } | undefined
              )?.confidence;
              const confidence =
                typeof routed.routingDetail.primaryConfidence === 'number'
                  ? routed.routingDetail.primaryConfidence
                  : typeof rawConf === 'number'
                    ? rawConf
                    : undefined;
              pageResults.push({
                number: pageNumber,
                imagePath: pageImageKey,
                originalPath,
                kind: mapPageKind(routed.result.kind),
                rawKind: routed.result.kind,
                languages: routed.result.languages,
                legibility: routed.result.legibility,
                source: PageSource.OCR,
                sourceLabel: 'ocr',
                flags: routed.flags,
                provider: routed.providerName,
                latencyMs: routed.result.latencyMs,
                usage: routed.result.usage,
                text: routed.result.text,
                confidence,
                scanBuffer: pdfPage.pngBuffer,
                routing: routed.routingDetail,
              });
            }
          }
        } else {
          const pageNumber = nextPageNumber++;
          const routed = await this.ocrRouter.routePage({
            originalImageBuffer: originalBuffer,
            languageHints: doc.languageHints,
            pageNumber,
            requestedProvider: activeRequestedProvider,
            routingModeOverride: routingMode,
            notebookClean,
          });
          const pageImageKey = `pages/${documentId}/page-${pageNumber}.png`;
          await this.storage.save(
            pageImageKey,
            routed.preprocessedImage.buffer,
          );

          const rawConf = (
            routed.result.raw as { confidence?: number } | undefined
          )?.confidence;
          const confidence =
            typeof routed.routingDetail.primaryConfidence === 'number'
              ? routed.routingDetail.primaryConfidence
              : typeof rawConf === 'number'
                ? rawConf
                : undefined;

          pageResults.push({
            number: pageNumber,
            imagePath: pageImageKey,
            originalPath,
            kind: mapPageKind(routed.result.kind),
            rawKind: routed.result.kind,
            languages: routed.result.languages,
            legibility: routed.result.legibility,
            source: PageSource.OCR,
            sourceLabel: 'ocr',
            flags: routed.flags,
            provider: routed.providerName,
            latencyMs: routed.result.latencyMs,
            usage: routed.result.usage,
            text: routed.result.text,
            confidence,
            scanBuffer: originalBuffer,
            routing: routed.routingDetail,
          });
        }
      }

      if (this.safeMatcher) {
        for (const p of pageResults) {
          try {
            const matchRes = await this.safeMatcher.matchPageText({
              ocrText: p.text,
              ocrConfidence: p.confidence,
              pageLegibility: p.legibility,
              pageSource:
                p.source === PageSource.PDF_TEXT_LAYER
                  ? 'PDF_TEXT_LAYER'
                  : 'OCR',
              imageBuffer: p.scanBuffer,
            });
            p.masterMatch = { ...matchRes, pageNumber: p.number };
          } catch (matchErr) {
            this.logger.warn(
              `Background master matching failed for page ${p.number}`,
              {
                documentId,
                error:
                  matchErr instanceof Error
                    ? matchErr.message
                    : String(matchErr),
              },
            );
          }
        }
      }

      const fullText = pageResults.map((p) => p.text).join('\n\n');
      let structuredFields: Record<string, unknown> | null =
        activeProfile === 'generic' ? null : {};
      let profileFlags: string[] = [];

      if (activeProfile === 'inventory_letter') {
        const allRecords = this.masterService
          ? await this.masterService.getAllRecords()
          : [];
        const catalogItems = allRecords.filter((r) => r.type === 'item');
        const maxQuantity =
          this.config.get('MAX_ITEM_QUANTITY', { infer: true }) ?? 1_000_000;
        const parsed = parseInventoryLetter({
          fullText,
          catalogItems,
          maxQuantity,
        });
        profileFlags = parsed.flags;
        structuredFields = parsed as unknown as Record<string, unknown>;
      }

      const documentFlags = [
        ...new Set([...pageResults.flatMap((p) => p.flags), ...profileFlags]),
      ];
      const reviewState = computeReviewState(
        reviewPolicy,
        activeProfile,
        pageResults,
      );

      const maxVersion = doc.extractions.reduce(
        (max, item) => Math.max(max, item.version),
        0,
      );

      const extractionJson = {
        pages: pageResults.map((p) => ({
          pageNumber: p.number,
          text: p.text,
          kind: p.rawKind,
          languages: p.languages,
          legibility: p.legibility,
          source: p.sourceLabel,
          flags: p.flags,
          provider: p.provider,
          ...(p.confidence !== undefined ? { confidence: p.confidence } : {}),
          ...(p.masterMatch ? { masterMatch: p.masterMatch } : {}),
        })),
        fullText,
        fields: structuredFields,
      } as unknown as Prisma.InputJsonValue;

      const providersUsed = [...new Set(pageResults.map((p) => p.provider))];

      await this.prisma.$transaction(async (tx) => {
        await tx.page.deleteMany({ where: { documentId } });

        await tx.page.createMany({
          data: pageResults.map((p) => ({
            documentId,
            number: p.number,
            imagePath: p.imagePath,
            originalPath: p.originalPath,
            kind: p.kind,
            languages: p.languages,
            legibility: p.legibility,
            source: p.source,
            flags: p.flags,
            provider: p.provider,
            latencyMs: p.latencyMs,
            usage: (p.usage ?? undefined) as Prisma.InputJsonValue | undefined,
          })),
        });

        await tx.extraction.create({
          data: {
            documentId,
            version: maxVersion + 1,
            source: ExtractionSource.MODEL,
            json: extractionJson,
            flags: documentFlags,
          },
        });

        await tx.document.update({
          where: { id: documentId },
          data: {
            status: DocumentStatus.DONE,
            review: reviewState,
            processingFinishedAt: new Date(),
            routingInfo: {
              mode: activeRequestedProvider ? 'explicit' : routingMode,
              providers: providersUsed,
              reviewPolicy,
              pageCount: pageResults.length,
              pages: pageResults.map((p) => ({
                pageNumber: p.number,
                provider: p.provider,
                source: p.sourceLabel,
                routing: p.routing,
              })),
            } as Prisma.InputJsonValue,
          },
        });
      });

      this.logger.log(`Document OCR completed`, {
        documentId,
        providers: providersUsed,
        pages: pageResults.length,
        review: reviewState,
        flags: documentFlags,
      });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown processing failure';
      const maxAttempts = job.opts?.attempts ?? 1;
      const isFinalAttempt = job.attemptsMade + 1 >= maxAttempts;

      if (isFinalAttempt) {
        await this.prisma.document.update({
          where: { id: documentId },
          data: {
            status: DocumentStatus.FAILED,
            error: message,
            processingFinishedAt: new Date(),
          },
        });
      }

      this.logger.error(`Document OCR failed`, {
        documentId,
        attempt: job.attemptsMade + 1,
        maxAttempts,
        error: message,
      });
      throw err;
    }
  }
}
