import { InjectQueue } from '@nestjs/bullmq';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import type { EnvConfig } from '../config/env.schema.js';
import { DocumentStatus, ReviewState } from '../generated/prisma/client.js';
import { detectFileSignature } from '../ingestion/file-signature.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { OcrProviderRegistry } from '../ocr/ocr-provider.registry.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../storage/storage.interface.js';
import {
  OCR_QUEUE,
  type ProcessDocumentJobData,
} from './documents.constants.js';
import {
  parseLanguageHints,
  type ListDocumentsQuery,
  type UploadDocumentBody,
} from './documents.schemas.js';

@Injectable()
export class DocumentsService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    @InjectQueue(OCR_QUEUE)
    private readonly ocrQueue: Queue<ProcessDocumentJobData>,
    private readonly providerRegistry: OcrProviderRegistry,
    private readonly pdfService: PdfService,
    private readonly config: ConfigService<EnvConfig, true>,
  ) {}

  async upload(
    files: Express.Multer.File[],
    body: UploadDocumentBody,
    wait: boolean,
  ) {
    if (files.length === 0) {
      throw new BadRequestException('At least one file must be uploaded');
    }

    const maxBytes =
      this.config.get('MAX_FILE_SIZE_MB', { infer: true }) * 1024 * 1024;
    const maxPages =
      body.maxPages ?? this.config.get('MAX_PAGES', { infer: true });

    if (body.provider) {
      this.providerRegistry.get(body.provider);
    }

    let totalPages = 0;
    const signatures = files.map((file) => {
      if (file.size > maxBytes || file.buffer.length > maxBytes) {
        throw new BadRequestException(
          `File exceeds maximum allowed size of ${this.config.get('MAX_FILE_SIZE_MB', { infer: true })} MB`,
        );
      }
      const sig = detectFileSignature(file.buffer);
      if (sig.kind === 'pdf') {
        const pdfPages = this.pdfService.countPages(file.buffer);
        if (pdfPages <= 0) {
          throw new BadRequestException('Uploaded PDF has no pages');
        }
        totalPages += pdfPages;
      } else {
        totalPages += 1;
      }
      return sig;
    });

    if (totalPages > maxPages) {
      throw new BadRequestException(
        `Too many pages (${totalPages}); maximum pages allowed is ${maxPages}`,
      );
    }

    const documentId = crypto.randomUUID();
    const originalPaths: string[] = [];
    const mimeTypes: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const sig = signatures[i];
      const key = `originals/${documentId}/${i + 1}.${sig.ext}`;
      await this.storage.save(key, files[i].buffer);
      originalPaths.push(key);
      mimeTypes.push(sig.mimeType);
    }

    const languageHints = parseLanguageHints(body.languageHints);
    const document = await this.prisma.document.create({
      data: {
        id: documentId,
        profile: body.profile,
        status: DocumentStatus.UPLOADED,
        review: ReviewState.REQUIRED,
        originalPaths,
        mimeTypes,
        languageHints,
        requestedProvider: body.provider ?? null,
      },
    });

    await this.ocrQueue.add(
      'process-document',
      {
        documentId: document.id,
        routingOverride: body.routing,
        notebookClean: body.notebookClean,
        maxPages,
      },
      {
        jobId: `ocr-${document.id}-initial`,
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: 100,
        removeOnFail: 100,
      },
    );

    if (!wait) {
      return {
        id: document.id,
        status: document.status,
      };
    }

    const settled = await this.waitForCompletion(document.id);
    return {
      id: settled.id,
      status: settled.status,
      review: settled.review,
      profile: settled.profile,
      error: settled.error,
    };
  }

  async list(query: ListDocumentsQuery) {
    const where = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.review ? { review: query.review } : {}),
      ...(query.profile ? { profile: query.profile } : {}),
    };

    const skip = (query.page - 1) * query.limit;
    const [items, total] = await Promise.all([
      this.prisma.document.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: query.limit,
        include: {
          _count: { select: { pages: true, extractions: true } },
        },
      }),
      this.prisma.document.count({ where }),
    ]);

    return {
      items,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
    };
  }

  async getById(id: string) {
    const document = await this.prisma.document.findUnique({
      where: { id },
      include: {
        pages: { orderBy: { number: 'asc' } },
        extractions: { orderBy: { version: 'desc' } },
      },
    });

    if (!document) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    return document;
  }

  async getText(id: string): Promise<string> {
    const document = await this.prisma.document.findUnique({
      where: { id },
      include: {
        extractions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });

    if (!document) {
      throw new NotFoundException(`Document ${id} not found`);
    }

    const latest = document.extractions[0];
    if (!latest) {
      return '';
    }

    const payload = latest.json as {
      fullText?: unknown;
      pages?: Array<{ text?: unknown }>;
    };
    if (typeof payload.fullText === 'string') {
      return payload.fullText;
    }
    if (Array.isArray(payload.pages)) {
      return payload.pages
        .map((p) => (typeof p.text === 'string' ? p.text : ''))
        .join('\n\n');
    }
    return '';
  }

  async getPageImage(
    id: string,
    pageNumber: number,
  ): Promise<{ buffer: Buffer; mimeType: string }> {
    const page = await this.prisma.page.findUnique({
      where: {
        documentId_number: { documentId: id, number: pageNumber },
      },
    });

    if (!page) {
      throw new NotFoundException(
        `Page ${pageNumber} for document ${id} not found`,
      );
    }

    const buffer = await this.storage.read(page.imagePath);
    return { buffer, mimeType: 'image/png' };
  }

  private async waitForCompletion(documentId: string) {
    const timeoutMs = this.config.get('WAIT_TIMEOUT_MS', { infer: true });
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      const current = await this.prisma.document.findUnique({
        where: { id: documentId },
      });
      if (!current) {
        throw new NotFoundException(`Document ${documentId} not found`);
      }
      if (
        current.status === DocumentStatus.DONE ||
        current.status === DocumentStatus.FAILED
      ) {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    const fallback = await this.prisma.document.findUnique({
      where: { id: documentId },
    });
    if (!fallback) {
      throw new NotFoundException(`Document ${documentId} not found`);
    }
    return fallback;
  }
}
