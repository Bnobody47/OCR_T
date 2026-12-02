import 'dotenv/config';
import { getQueueToken } from '@nestjs/bullmq';
import { Controller, Get, Global, Module, Redirect } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import { configureApp } from '../app.setup.js';
import { Public } from '../common/decorators/public.decorator.js';
import { envSchema, type EnvConfig } from '../config/env.schema.js';
import {
  OCR_QUEUE,
  type ProcessDocumentJobData,
} from '../documents/documents.constants.js';
import { DocumentsController } from '../documents/documents.controller.js';
import { DocumentsProcessor } from '../documents/documents.processor.js';
import { DocumentsService } from '../documents/documents.service.js';
import { PdfService } from '../ingestion/pdf.service.js';
import { MasterModule } from '../master/master.module.js';
import { OcrModule } from '../ocr/ocr.module.js';
import { PreprocessingModule } from '../preprocessing/preprocessing.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { UiModule } from '../ui/ui.module.js';
import { VerificationModule } from '../verification/verification.module.js';

interface MemDoc {
  id: string;
  profile: string;
  status: string;
  review: string;
  originalPaths: string[];
  mimeTypes: string[];
  languageHints: string[];
  requestedProvider: string | null;
  routingInfo: unknown;
  error: string | null;
  processingStartedAt: Date | null;
  processingFinishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

interface MemPage {
  id: string;
  documentId: string;
  number: number;
  imagePath: string;
  originalPath: string | null;
  kind: string;
  languages: string[];
  legibility: string | null;
  source: string;
  flags: string[];
  provider: string | null;
  latencyMs: number | null;
  usage: unknown;
  createdAt: Date;
}

interface MemExtraction {
  id: string;
  documentId: string;
  version: number;
  source: string;
  reviewerName: string | null;
  json: unknown;
  flags: string[];
  createdAt: Date;
}

function asStr(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function createInMemoryPrisma() {
  const docs = new Map<string, MemDoc>();
  const pages: MemPage[] = [];
  const extractions: MemExtraction[] = [];

  const prisma = {
    document: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const now = new Date();
        const doc: MemDoc = {
          id: asStr(data.id),
          profile: asStr(data.profile, 'generic'),
          status: asStr(data.status, 'UPLOADED'),
          review: asStr(data.review, 'REQUIRED'),
          originalPaths: (data.originalPaths as string[]) ?? [],
          mimeTypes: (data.mimeTypes as string[]) ?? [],
          languageHints: (data.languageHints as string[]) ?? ['am', 'en'],
          requestedProvider: (data.requestedProvider as string | null) ?? null,
          routingInfo: null,
          error: null,
          processingStartedAt: null,
          processingFinishedAt: null,
          createdAt: now,
          updatedAt: now,
        };
        docs.set(doc.id, doc);
        return doc;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Record<string, unknown>;
      }) => {
        const doc = docs.get(where.id);
        if (!doc) throw new Error(`Document ${where.id} not found`);
        Object.assign(doc, data, { updatedAt: new Date() });
        return doc;
      },
      findUnique: async ({
        where,
        include,
      }: {
        where: { id: string };
        include?: Record<string, unknown>;
      }) => {
        const doc = docs.get(where.id);
        if (!doc) return null;
        const result: Record<string, unknown> = { ...doc };
        if (include?.pages) {
          result.pages = pages
            .filter((p) => p.documentId === doc.id)
            .sort((a, b) => a.number - b.number);
        }
        if (include?.extractions) {
          result.extractions = extractions
            .filter((e) => e.documentId === doc.id)
            .sort((a, b) => b.version - a.version);
        }
        return result;
      },
      findMany: async ({
        where,
        skip = 0,
        take = 20,
      }: {
        where?: Record<string, unknown>;
        skip?: number;
        take?: number;
      }) => {
        const all = [...docs.values()]
          .filter((d) => {
            if (where?.status && d.status !== where.status) return false;
            if (where?.review && d.review !== where.review) return false;
            if (where?.profile && d.profile !== where.profile) return false;
            return true;
          })
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

        return all.slice(skip, skip + take).map((d) => ({
          ...d,
          _count: {
            pages: pages.filter((p) => p.documentId === d.id).length,
            extractions: extractions.filter((e) => e.documentId === d.id)
              .length,
          },
        }));
      },
      count: async () => docs.size,
    },
    page: {
      deleteMany: async ({ where }: { where: { documentId: string } }) => {
        for (let i = pages.length - 1; i >= 0; i--) {
          if (pages[i].documentId === where.documentId) {
            pages.splice(i, 1);
          }
        }
      },
      createMany: async ({
        data,
      }: {
        data: Array<Record<string, unknown>>;
      }) => {
        for (const item of data) {
          pages.push({
            id: crypto.randomUUID(),
            documentId: asStr(item.documentId),
            number: Number(item.number),
            imagePath: asStr(item.imagePath),
            originalPath: (item.originalPath as string | null) ?? null,
            kind: asStr(item.kind),
            languages: (item.languages as string[]) ?? [],
            legibility: (item.legibility as string | null) ?? null,
            source: asStr(item.source),
            flags: (item.flags as string[]) ?? [],
            provider: (item.provider as string | null) ?? null,
            latencyMs: (item.latencyMs as number | null) ?? null,
            usage: item.usage,
            createdAt: new Date(),
          });
        }
      },
      findUnique: async ({
        where,
      }: {
        where: { documentId_number: { documentId: string; number: number } };
      }) => {
        return (
          pages.find(
            (p) =>
              p.documentId === where.documentId_number.documentId &&
              p.number === where.documentId_number.number,
          ) ?? null
        );
      },
      findMany: async ({
        where,
      }: {
        where?: { documentId?: string };
      } = {}) => {
        return pages
          .filter((p) =>
            where?.documentId ? p.documentId === where.documentId : true,
          )
          .sort((a, b) => a.number - b.number);
      },
    },
    extraction: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const ext: MemExtraction = {
          id: crypto.randomUUID(),
          documentId: asStr(data.documentId),
          version: Number(data.version),
          source: asStr(data.source),
          reviewerName: (data.reviewerName as string | null) ?? null,
          json: data.json,
          flags: (data.flags as string[]) ?? [],
          createdAt: new Date(),
        };
        extractions.push(ext);
        return ext;
      },
    },
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      return fn(prisma);
    },
  };

  return prisma;
}

@ApiExcludeController()
@Public()
@Controller()
class LocalWorkbenchController {
  @Get()
  @Redirect('/ui', 302)
  redirectToUi() {
    return;
  }

  @Get('health')
  health() {
    return {
      status: 'ok',
      mode: 'local-workbench',
      timestamp: new Date().toISOString(),
      checks: {
        database: { status: 'up', mode: 'in-memory' },
        redis: { status: 'up', mode: 'in-memory' },
        storage: { status: 'up' },
      },
    };
  }
}

let processorRef: DocumentsProcessor | undefined;
const inMemoryPrisma = createInMemoryPrisma();

@Global()
@Module({
  providers: [{ provide: PrismaService, useValue: inMemoryPrisma }],
  exports: [PrismaService],
})
class InMemoryPrismaModule {}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envSchema,
    }),
    InMemoryPrismaModule,
    StorageModule,
    PreprocessingModule,
    OcrModule,
    MasterModule,
    VerificationModule,
    UiModule,
  ],
  controllers: [LocalWorkbenchController, DocumentsController],
  providers: [
    DocumentsService,
    DocumentsProcessor,
    PdfService,
    {
      provide: getQueueToken(OCR_QUEUE),
      useValue: {
        add: async (_name: string, data: ProcessDocumentJobData) => {
          setImmediate(() => {
            void processorRef
              ?.process({
                data,
                attemptsMade: 0,
                opts: { attempts: 1 },
              } as never)
              .catch(() => {
                // Processor already logs and records FAILED state on document
              });
          });
          return { id: `local-${data.documentId}` };
        },
      },
    },
  ],
})
class LocalWorkbenchModule {}

async function bootstrap() {
  if (!process.env.API_KEY) {
    process.env.API_KEY = 'dev-secret-api-key-change-me';
  }
  if (!process.env.DATABASE_URL) {
    process.env.DATABASE_URL = 'postgresql://local:local@localhost:5432/ocr_db';
  }
  if (!process.env.OCR_PROVIDER) {
    process.env.OCR_PROVIDER = 'tesseract';
  }
  if (!process.env.OCR_ROUTING) {
    process.env.OCR_ROUTING = 'vlm_only';
  }

  const app = await NestFactory.create(LocalWorkbenchModule);
  processorRef = app.get(DocumentsProcessor);
  configureApp(app);

  const config = app.get(ConfigService<EnvConfig, true>);
  const port = config.get('PORT', { infer: true });
  await app.listen(port, '127.0.0.1');

  console.log(
    `\nOCR Workbench UI (local mode, no Postgres/Redis/API-key required):`,
  );
  console.log(`  URL:     http://localhost:${port}/ui`);
  console.log(`  Swagger: http://localhost:${port}/docs\n`);
}

await bootstrap();
