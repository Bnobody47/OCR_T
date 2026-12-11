import 'dotenv/config';
import * as path from 'node:path';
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
import { createPersistentUiPrisma } from './ui-store.js';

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
        database: { status: 'up', mode: 'file-persisted' },
        redis: { status: 'up', mode: 'in-memory' },
        storage: { status: 'up' },
      },
    };
  }
}

let processorRef: DocumentsProcessor | undefined;
const workbenchStorePath = path.join(
  path.resolve(process.env.STORAGE_LOCAL_DIR || './storage'),
  'ui-workbench-db.json',
);
const persistentUiPrisma = createPersistentUiPrisma(workbenchStorePath);

@Global()
@Module({
  providers: [{ provide: PrismaService, useValue: persistentUiPrisma }],
  exports: [PrismaService],
})
class PersistentWorkbenchPrismaModule {}

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: envSchema,
    }),
    PersistentWorkbenchPrismaModule,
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
  if (!process.env.MAX_PAGES) {
    process.env.MAX_PAGES = '200';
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
