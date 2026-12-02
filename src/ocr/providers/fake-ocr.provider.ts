import { Injectable } from '@nestjs/common';
import type {
  OcrCapabilities,
  OcrProvider,
  TranscribeInput,
  TranscribeResult,
} from '../ocr-provider.interface.js';

@Injectable()
export class FakeOcrProvider implements OcrProvider {
  readonly name = 'fake';
  readonly capabilities: OcrCapabilities = {
    handwriting: true,
    ethiopic: true,
    structuredOutput: false,
    boxes: true,
  };

  async transcribe(input: TranscribeInput): Promise<TranscribeResult> {
    const started = Date.now();
    const pageNum = input.pageNumber ?? 1;
    const hints =
      input.languageHints.length > 0 ? input.languageHints : ['am', 'en'];

    const lines: string[] = [];
    if (hints.includes('am')) {
      lines.push(`ገጽ ${pageNum}: የናሙና የእቃ ማውጫ ደብዳቤ`);
    }
    if (hints.includes('en')) {
      lines.push(
        `Page ${pageNum}: Sample document text (${input.image.length} bytes)`,
      );
    }
    if (lines.length === 0) {
      lines.push(`Page ${pageNum}: Sample document text`);
    }

    const text = lines.join('\n');
    const latencyMs = Math.max(1, Date.now() - started);

    return {
      text,
      kind: 'printed',
      languages: hints,
      legibility: 'clear',
      lines: lines.map((lineText, idx) => ({
        text: lineText,
        box: [10, 20 + idx * 30, 500, 25],
        confidence: 0.99,
      })),
      raw: { provider: 'fake', pageNumber: pageNum },
      usage: { inputTokens: 100, outputTokens: 25, totalTokens: 125 },
      latencyMs,
    };
  }
}
