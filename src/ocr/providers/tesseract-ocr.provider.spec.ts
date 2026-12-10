import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import {
  TesseractHandwritingOcrProvider,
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

describe('TesseractHandwritingOcrProvider (Add-on #2: PSM 7 line mode + amh_hw)', () => {
  it('checks amh_hw availability and runs PSM.SINGLE_LINE over extracted ink lines', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tessdata-hw-'));
    try {
      await fs.writeFile(
        path.join(tmpDir, 'eng.traineddata.gz'),
        Buffer.from('x'),
      );
      const config = {
        get: vi.fn((key: keyof EnvConfig) =>
          key === 'TESSDATA_DIR' ? tmpDir : undefined,
        ),
      } as unknown as ConfigService<EnvConfig, true>;

      const factory: TesseractWorkerFactory = vi.fn().mockResolvedValue({
        setParameters: vi.fn().mockResolvedValue({}),
        recognize: vi
          .fn()
          .mockResolvedValueOnce({
            jobId: '1',
            data: { text: 'ሲሚንቶ ኦፒሲ', confidence: 79 },
          })
          .mockResolvedValueOnce({
            jobId: '2',
            data: { text: '120 bags', confidence: 85 },
          }),
        terminate: vi.fn().mockResolvedValue({}),
      });

      const hwProvider = new TesseractHandwritingOcrProvider(config, factory);
      expect(await hwProvider.isAvailable()).toBe(false);

      await fs.writeFile(
        path.join(tmpDir, 'amh_hw.traineddata.gz'),
        Buffer.from('x'),
      );
      expect(await hwProvider.isAvailable()).toBe(true);

      const twoLinePng = await sharp(
        Buffer.from(
          `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400">
            <rect width="100%" height="100%" fill="#ffffff"/>
            <text x="60" y="100" font-family="Arial" font-size="36" font-weight="bold" fill="#111111">LINE ONE DATA</text>
            <text x="60" y="260" font-family="Arial" font-size="36" font-weight="bold" fill="#111111">LINE TWO DATA</text>
          </svg>`,
        ),
      )
        .png()
        .toBuffer();

      const res = await hwProvider.transcribe({
        image: twoLinePng,
        mimeType: 'image/png',
        languageHints: ['am', 'en'],
      });

      expect(factory).toHaveBeenCalledWith(['amh_hw', 'eng'], tmpDir);
      expect(res.kind).toBe('handwritten');
      expect(res.text).toBe('ሲሚንቶ ኦፒሲ\n120 bags');
      expect(res.lines).toHaveLength(2);
      expect((res.raw as { psm: string }).psm).toBe('7');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
