import { Module } from '@nestjs/common';
import { PdfService } from '../ingestion/pdf.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { BarcodeDecoderService } from './barcode-decoder.js';
import { BarcodeWriterService } from './barcode-writer.js';
import { MasterController } from './master.controller.js';
import { MasterService } from './master.service.js';
import { SafeMatcherService } from './safe-matcher.service.js';

@Module({
  imports: [StorageModule],
  controllers: [MasterController],
  providers: [
    MasterService,
    PdfService,
    BarcodeDecoderService,
    BarcodeWriterService,
    SafeMatcherService,
  ],
  exports: [
    MasterService,
    BarcodeDecoderService,
    BarcodeWriterService,
    SafeMatcherService,
  ],
})
export class MasterModule {}
