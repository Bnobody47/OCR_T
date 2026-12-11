import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  Controller,
  Get,
  Header,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator.js';
import type { EnvConfig } from '../config/env.schema.js';
import { OcrProviderRegistry } from '../ocr/ocr-provider.registry.js';

@ApiTags('ui')
@Public()
@Controller('ui')
export class UiController {
  constructor(
    @Optional() private readonly registry?: OcrProviderRegistry,
    @Optional() private readonly config?: ConfigService<EnvConfig, true>,
  ) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @ApiOkResponse({ description: 'OCR Workbench web UI' })
  async getIndex(): Promise<string> {
    const candidates = [
      path.resolve(import.meta.dirname, '..', '..', 'public', 'index.html'),
      path.resolve(process.cwd(), 'public', 'index.html'),
    ];

    for (const filePath of candidates) {
      try {
        return await fs.readFile(filePath, 'utf8');
      } catch {
        // Try next candidate
      }
    }

    throw new NotFoundException(
      'Frontend UI asset public/index.html not found',
    );
  }

  @Get('engines')
  @ApiOkResponse({
    description:
      'List local offline OCR/HTR engines and whether trained Colab weights are installed',
  })
  async getEngines() {
    const names = this.registry?.listNames() ?? ['tesseract', 'fake'];
    const engines = await Promise.all(
      names.map(async (name) => {
        const provider = this.registry?.get(name);
        const available =
          provider && typeof provider.isAvailable === 'function'
            ? await provider.isAvailable()
            : true;
        return {
          name,
          available,
          handwriting: provider?.capabilities.handwriting ?? false,
          ethiopic: provider?.capabilities.ethiopic ?? false,
        };
      }),
    );
    const defaultMaxPages =
      this.config?.get('MAX_PAGES', { infer: true }) ?? 200;
    return {
      engines,
      maxPagesLimit: 200,
      defaultMaxPages,
    };
  }
}
