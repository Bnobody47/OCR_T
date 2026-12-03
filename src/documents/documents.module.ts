import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { PdfService } from '../ingestion/pdf.service.js';
import { MasterModule } from '../master/master.module.js';
import { OcrModule } from '../ocr/ocr.module.js';
import { PreprocessingModule } from '../preprocessing/preprocessing.module.js';
import { OCR_QUEUE } from './documents.constants.js';
import { DocumentsController } from './documents.controller.js';
import { DocumentsProcessor } from './documents.processor.js';
import { DocumentsService } from './documents.service.js';

@Module({
  imports: [
    BullModule.registerQueue({ name: OCR_QUEUE }),
    PreprocessingModule,
    OcrModule,
    MasterModule,
  ],
  controllers: [DocumentsController],
  providers: [DocumentsService, DocumentsProcessor, PdfService],
  exports: [DocumentsService, DocumentsProcessor, PdfService],
})
export class DocumentsModule {}
