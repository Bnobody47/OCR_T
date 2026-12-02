import * as crypto from 'node:crypto';
import {
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { MasterService } from '../master/master.service.js';
import { SafeMatcherService } from '../master/safe-matcher.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  STORAGE_SERVICE,
  type StorageService,
} from '../storage/storage.interface.js';
import type {
  ConfirmPageMatchBody,
  PromotePageToMasterBody,
  SavePageCorrectionBody,
} from './verification.schemas.js';

export interface VerifiedTrainingSample {
  id: string;
  documentId: string;
  pageNumber: number;
  imagePath: string;
  sourceOriginalPath: string | null;
  ocrText: string;
  verifiedText: string;
  kind: string;
  languages: string[];
  provider: string | null;
  fields: Record<string, unknown> | null;
  reviewerName: string | null;
  savedAt: string;
}

const VERIFIED_SAMPLES_KEY = 'verified/samples.jsonl';
const VERIFIED_IMAGES_PREFIX = 'verified/images';

@Injectable()
export class VerificationService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(STORAGE_SERVICE) private readonly storage: StorageService,
    private readonly masterService: MasterService,
    @Optional() private readonly safeMatcher?: SafeMatcherService,
  ) {}

  private async getPageContext(documentId: string, pageNumber: number) {
    const doc = await this.prisma.document.findUnique({
      where: { id: documentId },
      include: {
        extractions: { orderBy: { version: 'desc' }, take: 1 },
      },
    });
    if (!doc) {
      throw new NotFoundException(`Document ${documentId} not found`);
    }

    const page = await this.prisma.page.findUnique({
      where: {
        documentId_number: { documentId, number: pageNumber },
      },
    });
    if (!page) {
      throw new NotFoundException(
        `Page ${pageNumber} for document ${documentId} not found`,
      );
    }

    const latestExt = doc.extractions?.[0]?.json as
      { pages?: Array<{ pageNumber?: number; text?: string }> } | undefined;
    const ocrPage = latestExt?.pages?.find((p) => p.pageNumber === pageNumber);
    const ocrText = typeof ocrPage?.text === 'string' ? ocrPage.text : '';
    const imageBuffer = await this.storage.read(page.imagePath);

    return { doc, page, ocrText, imageBuffer };
  }

  private async readAllSamples(): Promise<VerifiedTrainingSample[]> {
    if (!(await this.storage.exists(VERIFIED_SAMPLES_KEY))) {
      return [];
    }
    const raw = (await this.storage.read(VERIFIED_SAMPLES_KEY)).toString(
      'utf8',
    );
    const samples: VerifiedTrainingSample[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        samples.push(JSON.parse(trimmed) as VerifiedTrainingSample);
      } catch {
        // Ignore malformed lines cleanly
      }
    }
    return samples;
  }

  async savePageCorrection(
    documentId: string,
    pageNumber: number,
    body: SavePageCorrectionBody,
  ): Promise<{ sample: VerifiedTrainingSample; totalSamples: number }> {
    const { page, ocrText, imageBuffer } = await this.getPageContext(
      documentId,
      pageNumber,
    );

    const id = crypto.randomUUID();
    const savedImagePath = `${VERIFIED_IMAGES_PREFIX}/${id}.png`;
    await this.storage.save(savedImagePath, imageBuffer);

    const sample: VerifiedTrainingSample = {
      id,
      documentId,
      pageNumber,
      imagePath: savedImagePath,
      sourceOriginalPath: page.originalPath ?? null,
      ocrText,
      verifiedText: body.verifiedText.trim(),
      kind: body.kind ?? String(page.kind).toLowerCase(),
      languages:
        body.languages && body.languages.length > 0
          ? body.languages
          : (page.languages ?? []),
      provider: page.provider ?? null,
      fields: body.fields ?? null,
      reviewerName: body.reviewerName ?? null,
      savedAt: new Date().toISOString(),
    };

    const existingRaw = (await this.storage.exists(VERIFIED_SAMPLES_KEY))
      ? (await this.storage.read(VERIFIED_SAMPLES_KEY)).toString('utf8')
      : '';
    const prefix =
      existingRaw.length > 0 && !existingRaw.endsWith('\n') ? '\n' : '';
    const nextContent = `${existingRaw}${prefix}${JSON.stringify(sample)}\n`;
    await this.storage.save(
      VERIFIED_SAMPLES_KEY,
      Buffer.from(nextContent, 'utf8'),
    );

    const all = await this.readAllSamples();
    return { sample, totalSamples: all.length };
  }

  async promotePageToMaster(
    documentId: string,
    pageNumber: number,
    body: PromotePageToMasterBody,
  ) {
    const { ocrText, imageBuffer } = await this.getPageContext(
      documentId,
      pageNumber,
    );

    const record = await this.masterService.createRecord(
      {
        code: body.code,
        type: body.type,
        language: body.language,
        verifiedText: body.verifiedText.trim(),
        fields: {
          ...body.fields,
          sourceDocumentId: documentId,
          sourcePageNumber: pageNumber,
        },
        aliases: body.aliases,
        tags: body.tags,
        source: 'from_correction',
      },
      [
        {
          buffer: imageBuffer,
          originalname: `doc-${documentId.slice(0, 8)}-p${pageNumber}.png`,
          mimetype: 'image/png',
        },
      ],
    );

    return {
      record,
      rawOcrPreserved: ocrText,
    };
  }

  async exportTrainingData(format: 'jsonl' | 'json' = 'jsonl'): Promise<{
    contentType: string;
    body: string;
    totalSamples: number;
  }> {
    const samples = await this.readAllSamples();
    if (format === 'json') {
      return {
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify(samples, null, 2),
        totalSamples: samples.length,
      };
    }

    const lines = samples.map((s) => JSON.stringify(s)).join('\n');
    return {
      contentType: 'application/x-ndjson; charset=utf-8',
      body: lines ? `${lines}\n` : '',
      totalSamples: samples.length,
    };
  }

  async getStats(): Promise<{ totalSamples: number }> {
    const samples = await this.readAllSamples();
    return { totalSamples: samples.length };
  }

  async matchDocument(documentId: string) {
    if (!this.safeMatcher) {
      throw new Error('SafeMatcherService is not configured');
    }
    return this.safeMatcher.matchDocument(documentId, this.prisma);
  }

  async confirmPageMatch(
    documentId: string,
    pageNumber: number,
    body: ConfirmPageMatchBody,
  ) {
    if (!this.safeMatcher) {
      throw new Error('SafeMatcherService is not configured');
    }
    return this.safeMatcher.confirmPageMatch({
      documentId,
      pageNumber,
      masterRecordId: body.masterRecordId,
      decision: body.decision,
      reviewerName: body.reviewerName,
      note: body.note,
      prisma: this.prisma,
    });
  }
}
