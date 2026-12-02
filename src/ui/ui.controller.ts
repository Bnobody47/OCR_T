import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { Controller, Get, Header, NotFoundException } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/decorators/public.decorator.js';

@ApiTags('ui')
@Public()
@Controller('ui')
export class UiController {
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
}
