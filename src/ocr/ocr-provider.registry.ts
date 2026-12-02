import { BadRequestException, Injectable } from '@nestjs/common';
import type { OcrProvider } from './ocr-provider.interface.js';
import { FakeOcrProvider } from './providers/fake-ocr.provider.js';
import { TesseractOcrProvider } from './providers/tesseract-ocr.provider.js';

@Injectable()
export class OcrProviderRegistry {
  private readonly providers = new Map<string, OcrProvider>();

  constructor(
    fakeProvider: FakeOcrProvider,
    tesseractProvider: TesseractOcrProvider,
  ) {
    this.register(fakeProvider);
    this.register(tesseractProvider);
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
