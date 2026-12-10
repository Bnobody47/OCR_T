import { Module } from '@nestjs/common';
import { OcrModule } from '../ocr/ocr.module.js';
import { UiController } from './ui.controller.js';

@Module({
  imports: [OcrModule],
  controllers: [UiController],
})
export class UiModule {}
