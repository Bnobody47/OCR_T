import { Module } from '@nestjs/common';
import { PreprocessingModule } from '../preprocessing/preprocessing.module.js';
import { OcrProviderRegistry } from './ocr-provider.registry.js';
import { OcrRouterService } from './ocr-router.service.js';
import { FakeOcrProvider } from './providers/fake-ocr.provider.js';
import { GeminiOcrProvider } from './providers/gemini-ocr.provider.js';
import { OpenAiOcrProvider } from './providers/openai-ocr.provider.js';
import { TesseractOcrProvider } from './providers/tesseract-ocr.provider.js';

@Module({
  imports: [PreprocessingModule],
  providers: [
    FakeOcrProvider,
    GeminiOcrProvider,
    TesseractOcrProvider,
    OpenAiOcrProvider,
    OcrProviderRegistry,
    OcrRouterService,
  ],
  exports: [
    OcrProviderRegistry,
    OcrRouterService,
    FakeOcrProvider,
    GeminiOcrProvider,
    TesseractOcrProvider,
    OpenAiOcrProvider,
  ],
})
export class OcrModule {}
