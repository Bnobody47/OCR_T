import { Module } from '@nestjs/common';
import { PdfService } from '../ingestion/pdf.service.js';
import { StorageModule } from '../storage/storage.module.js';
import { MasterController } from './master.controller.js';
import { MasterService } from './master.service.js';

@Module({
  imports: [StorageModule],
  controllers: [MasterController],
  providers: [MasterService, PdfService],
  exports: [MasterService],
})
export class MasterModule {}
