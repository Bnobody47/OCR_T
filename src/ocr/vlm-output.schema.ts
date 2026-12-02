import { z } from 'zod';

export const vlmTranscribeOutputSchema = z.object({
  text: z.string(),
  kind: z.enum(['printed', 'handwritten', 'mixed', 'unknown']),
  languages: z.array(z.string().trim().min(1)).default([]),
  legibility: z.enum(['clear', 'uncertain', 'illegible']),
});

export type VlmTranscribeOutput = z.infer<typeof vlmTranscribeOutputSchema>;

export function stripJsonCodeFences(rawText: string): string {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/i);
  if (match) {
    return match[1].trim();
  }
  return trimmed;
}

export function parseVlmTranscribeJson(
  rawText: string,
):
  | { success: true; data: VlmTranscribeOutput }
  | { success: false; error: string } {
  const cleaned = stripJsonCodeFences(rawText);
  if (!cleaned) {
    return { success: false, error: 'Model returned empty response text' };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(cleaned);
  } catch (err) {
    return {
      success: false,
      error: `Invalid JSON: ${err instanceof Error ? err.message : 'parse failed'}`,
    };
  }

  const result = vlmTranscribeOutputSchema.safeParse(parsedJson);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return { success: false, error: `Zod validation failed: ${issues}` };
  }

  return { success: true, data: result.data };
}
