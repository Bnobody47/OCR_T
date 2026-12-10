export type DocumentKind = 'printed' | 'handwritten' | 'mixed' | 'unknown';
export type Legibility = 'clear' | 'uncertain' | 'illegible';

export interface OcrCapabilities {
  handwriting: boolean;
  ethiopic: boolean;
  structuredOutput: boolean;
  boxes: boolean;
}

export interface TranscribeInput {
  image: Buffer;
  mimeType: string;
  languageHints: string[];
  pageNumber?: number;
}

export interface TranscribeLine {
  text: string;
  box?: [number, number, number, number];
  confidence?: number;
}

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

export interface TranscribeResult {
  text: string;
  kind: DocumentKind;
  languages: string[];
  legibility: Legibility;
  lines?: TranscribeLine[];
  raw: unknown;
  usage?: TokenUsage;
  latencyMs: number;
}

export interface ExtractInput {
  image: Buffer;
  mimeType: string;
  languageHints: string[];
  profile: string;
  jsonSchema: Record<string, unknown>;
  promptText: string;
}

export interface ExtractResult<T = Record<string, unknown>> {
  transcription: TranscribeResult;
  fields: T;
}

export interface OcrProvider {
  readonly name: string;
  readonly capabilities: OcrCapabilities;
  isAvailable?(): Promise<boolean> | boolean;
  transcribe(input: TranscribeInput): Promise<TranscribeResult>;
  extract?<T = Record<string, unknown>>(
    input: ExtractInput,
  ): Promise<ExtractResult<T>>;
}
