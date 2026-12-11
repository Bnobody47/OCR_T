import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EnvConfig } from '../../config/env.schema.js';
import {
  ctcBeamSearchDecode,
  ctcGreedyDecode,
  LocalHtrOcrProvider,
  prepareLineTensor,
  type HtrSessionFactory,
  type HtrVocabSpec,
} from './local-htr-ocr.provider.js';

describe('LocalHtrOcrProvider (Add-on #1: Pure-Node ONNX Bilingual HTR)', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('decodes CTC logits [1, T, C] cleanly with blank collapse & repeated char deduplication', () => {
    // Sequence: blank(0), ሲ(1), ሲ(1), blank(0), ሚ(2), ን(3), ቶ(4), blank(0), 5(5), 5(5) -> "ሲሚንቶ5"
    //Wait duplicate adjacent char '5' separated by blank -> [0, 5, 0, 5] -> "55"
    const vocab: Pick<HtrVocabSpec, 'blankIndex' | 'charset'> = {
      blankIndex: 0,
      charset: ['<blank>', 'ሲ', 'ሚ', 'ን', 'ቶ', ' ', '5'],
    };
    const steps = [0, 1, 1, 0, 2, 3, 4, 5, 6, 0, 6]; // "ሲሚንቶ 55"
    const numClasses = vocab.charset.length;
    const logits = new Float32Array(steps.length * numClasses);
    logits.fill(-5);
    for (let t = 0; t < steps.length; t++) {
      logits[t * numClasses + steps[t]] = 6.0;
    }

    const res = ctcGreedyDecode(logits, [1, steps.length, numClasses], vocab);
    expect(res.text).toBe('ሲሚንቶ 55');
    expect(res.confidence).toBeGreaterThan(95);
  });

  it('uses CTC prefix beam search + lexicon rescoring to prefer valid inventory words among close frame paths', () => {
    const vocab: Pick<HtrVocabSpec, 'blankIndex' | 'charset'> = {
      blankIndex: 0,
      // blank=0, በ=1, ብ=2, ሎ=3, ' '=4, ኬ=5, ት=6
      charset: ['<blank>', 'በ', 'ብ', 'ሎ', ' ', 'ኬ', 'ት'],
    };
    const T = 5;
    const C = vocab.charset.length;
    const logits = new Float32Array(T * C).fill(-5);
    // Frame 0: 'በ' slightly higher (3.2) than 'ብ' (2.6)
    logits[1] = 3.2;
    logits[2] = 2.6;
    // Frame 1: 'ሎ'
    logits[1 * C + 3] = 5.0;
    // Frame 2: space slightly higher (2.5) than blank (2.3)
    logits[2 * C + 4] = 2.5;
    logits[2 * C + 0] = 2.3;
    // Frame 3: 'ኬ'
    logits[3 * C + 5] = 5.0;
    // Frame 4: 'ት'
    logits[4 * C + 6] = 5.0;

    // Without lexicon -> top-1 path matches "በሎ ኬት"
    const withoutLex = ctcBeamSearchDecode(logits, [1, T, C], vocab);
    expect(withoutLex.text).toBe('በሎ ኬት');

    // With inventory lexicon containing "ብሎኬት" -> picks real word from beam lattice
    const withLex = ctcBeamSearchDecode(logits, [1, T, C], vocab, {
      lexicon: new Set(['ብሎኬት', 'ሲሚንቶ']),
    });
    expect(withLex.text).toBe('ብሎኬት');
  });

  it('prepares padded float32 [1, 1, 64, paddedW] line tensors normalized with white background', async () => {
    const linePng = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="180" height="40">
          <rect width="180" height="40" fill="#ffffff" />
          <line x1="20" y1="20" x2="100" y2="20" stroke="#000000" stroke-width="6"/>
        </svg>`,
      ),
    )
      .png()
      .toBuffer();

    const vocab: HtrVocabSpec = {
      blankIndex: 0,
      imgHeight: 64,
      maxWidth: 1024,
      padMultiple: 16,
      normalizeMean: 0.5,
      normalizeStd: 0.5,
      charset: ['<blank>', 'a'],
    };

    const tensor = await prepareLineTensor(linePng, vocab);
    expect(tensor.type).toBe('float32');
    expect(tensor.dims[0]).toBe(1);
    expect(tensor.dims[1]).toBe(1);
    expect(tensor.dims[2]).toBe(64);
    expect(tensor.dims[3] % 16).toBe(0);
    const data = tensor.data as Float32Array;
    // White pixels normalize near +1.0 ((1 - 0.5) / 0.5), ink near -1.0
    expect(data[0]).toBeCloseTo(1.0, 2);
  });

  it('reports availability cleanly and transcribes segmented handwriting lines using ONNX session', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-htr-'));
    tempDirs.push(tmpDir);

    const modelPath = path.join(tmpDir, 'bilingual_htr.onnx');
    const vocabPath = path.join(tmpDir, 'vocab.json');

    const config = {
      get: vi.fn((key: keyof EnvConfig) => {
        if (key === 'HTR_MODEL_PATH') return modelPath;
        if (key === 'HTR_VOCAB_PATH') return vocabPath;
        return undefined;
      }),
    } as unknown as ConfigService<EnvConfig, true>;

    const charset = ['<blank>', 'ሲ', 'ሚ', 'ን', 'ቶ', ' ', '1', '2', '0'];
    const makeLogitsForIndices = (indices: number[]) => {
      const arr = new Float32Array(indices.length * charset.length);
      arr.fill(-4);
      indices.forEach((cls, t) => {
        arr[t * charset.length + cls] = 5;
      });
      return { dims: [1, indices.length, charset.length], data: arr };
    };

    const runMock = vi
      .fn()
      .mockResolvedValueOnce({ output: makeLogitsForIndices([1, 2, 3, 4]) }) // "ሲሚንቶ"
      .mockResolvedValueOnce({ output: makeLogitsForIndices([6, 7, 8]) }); // "120"

    const sessionFactory: HtrSessionFactory = vi.fn().mockResolvedValue({
      inputNames: ['input'],
      outputNames: ['output'],
      run: runMock,
      release: vi.fn().mockResolvedValue(undefined),
    });

    const provider = new LocalHtrOcrProvider(config, sessionFactory);
    expect(await provider.isAvailable()).toBe(false);

    await fs.writeFile(modelPath, Buffer.from('fake-onnx'));
    await fs.writeFile(
      vocabPath,
      JSON.stringify({ blankIndex: 0, imgHeight: 64, charset }),
    );
    expect(await provider.isAvailable()).toBe(true);

    const pagePng = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="420">
          <rect width="100%" height="100%" fill="#ffffff"/>
          <text x="60" y="100" font-family="Arial" font-size="38" font-weight="bold" fill="#111111">CEMENT ROW ONE</text>
          <text x="60" y="280" font-family="Arial" font-size="38" font-weight="bold" fill="#111111">QTY ROW TWO</text>
        </svg>`,
      ),
    )
      .png()
      .toBuffer();

    const res = await provider.transcribe({
      image: pagePng,
      mimeType: 'image/png',
      languageHints: ['am', 'en'],
    });

    expect(sessionFactory).toHaveBeenCalledTimes(1);
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(res.kind).toBe('handwritten');
    expect(res.text).toBe('ሲሚንቶ\n120');
    expect(res.languages).toEqual(['am']);
    expect(res.lines).toHaveLength(2);
    expect(res.legibility).toBe('clear');

    await provider.onModuleDestroy();
  });
});
