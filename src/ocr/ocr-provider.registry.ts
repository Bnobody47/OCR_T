import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import type { OcrProvider } from './ocr-provider.interface.js';
import { FakeOcrProvider } from './providers/fake-ocr.provider.js';
import { GeminiOcrProvider } from './providers/gemini-ocr.provider.js';
import { OpenAiOcrProvider } from './providers/openai-ocr.provider.js';
import { TesseractOcrProvider } from './providers/tesseract-ocr.provider.js';

@Injectable()
export class OcrProviderRegistry {
  private readonly providers = new Map<string, OcrProvider>();

  constructor(
    fakeProvider: FakeOcrProvider,
    geminiProvider: GeminiOcrProvider,
    tesseractProvider: TesseractOcrProvider,
    @Optional() openaiProvider?: OpenAiOcrProvider,
  ) {
    this.register(fakeProvider);
    this.register(geminiProvider);
    this.register(tesseractProvider);
    if (openaiProvider) {
      this.register(openaiProvider);
    }
  }

  register(provider: OcrProvider): void {
    this.providers.set(provider.name, provider);
  }

  get(name: string): OcrProvider {
    const provider = this.providers.get(name);
    if (!provider) {
      throw new BadRequestException(
        `Unknown or unconfigured OCR provider: ${name}. Available: ${this.listNames().join(', ')}`,
      );
    }
    return provider;
  }

  listNames(): string[] {
    return [...this.providers.keys()];
  }
}
