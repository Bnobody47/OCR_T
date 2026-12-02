import { Module } from '@nestjs/common';
import { MasterModule } from '../master/master.module.js';
import { StorageModule } from '../storage/storage.module.js';
import { VerificationController } from './verification.controller.js';
import { VerificationService } from './verification.service.js';

@Module({
  imports: [StorageModule, MasterModule],
  controllers: [VerificationController],
  providers: [VerificationService],
  exports: [VerificationService],
})
export class VerificationModule {}
