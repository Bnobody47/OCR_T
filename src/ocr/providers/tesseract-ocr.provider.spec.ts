import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import {
  TesseractOcrProvider,
  type TesseractWorkerFactory,
} from './tesseract-ocr.provider.js';

describe('TesseractOcrProvider', () => {
  let tempDir: string;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tessdata-test-'));
    await fs.writeFile(
      path.join(tempDir, 'eng.traineddata.gz'),
      Buffer.from('x'),
    );
    await fs.writeFile(
      path.join(tempDir, 'amh.traineddata.gz'),
      Buffer.from('x'),
    );
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  const makeConfig = (dir: string) =>
    ({
      get: vi.fn((key: keyof EnvConfig) =>
        key === 'TESSDATA_DIR' ? dir : undefined,
      ),
    }) as unknown as ConfigService<EnvConfig, true>;

  it('transcribes printed text with local traineddata and extracts lines & confidence', async () => {
    const terminate = vi.fn().mockResolvedValue({});
    const setParameters = vi.fn().mockResolvedValue({});
    const recognize = vi.fn().mockResolvedValue({
      jobId: '1',
      data: {
        text: 'ሰላም 123\nInvoice #42\n',
        confidence: 86,
        blocks: [
          {
            paragraphs: [
              {
                lines: [
                  {
                    text: 'ሰላም 123\n',
                    confidence: 88,
                    bbox: { x0: 10, y0: 20, x1: 210, y1: 50 },
                  },
                  {
                    text: 'Invoice #42\n',
                    confidence: 84,
                    bbox: { x0: 10, y0: 60, x1: 180, y1: 90 },
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const factory: TesseractWorkerFactory = vi.fn().mockResolvedValue({
      setParameters,
      recognize,
      terminate,
    });

    const provider = new TesseractOcrProvider(makeConfig(tempDir), factory);
    const result = await provider.transcribe({
      image: Buffer.from([1, 2, 3]),
      mimeType: 'image/png',
      languageHints: ['am', 'en'],
    });

    expect(factory).toHaveBeenCalledWith(['amh', 'eng'], tempDir);
    expect(setParameters).toHaveBeenCalledWith({
      user_defined_dpi: '300',
      preserve_interword_spaces: '1',
    });
    expect(result.text).toBe('ሰላም 123\nInvoice #42');
    expect(result.kind).toBe('printed');
    expect(result.languages).toEqual(['am', 'en']);
    expect(result.legibility).toBe('clear');
    expect(result.lines).toHaveLength(2);
    expect(result.lines?.[0].box).toEqual([10, 20, 200, 30]);
    expect((result.raw as { confidence: number }).confidence).toBe(86);
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('throws when local traineddata files are missing (no CDN download)', async () => {
    const provider = new TesseractOcrProvider(
      makeConfig(path.join(tempDir, 'nonexistent')),
    );

    await expect(
      provider.transcribe({
        image: Buffer.from([1, 2, 3]),
        mimeType: 'image/png',
        languageHints: ['am'],
      }),
    ).rejects.toThrow('Runtime CDN downloads are disabled');
  });
});
