import * as fs from 'node:fs/promises';
import * as path from 'node:path';

export function resolvePromptsDir(): string {
  return path.resolve(import.meta.dirname, '..', '..', '..', 'prompts');
}

export async function loadPrompt(relativePath: string): Promise<string> {
  const promptsDir = resolvePromptsDir();
  const fullPath = path.resolve(promptsDir, relativePath);
  const rootWithSep = promptsDir.endsWith(path.sep)
    ? promptsDir
    : `${promptsDir}${path.sep}`;
  if (!fullPath.startsWith(rootWithSep)) {
    throw new Error(`Invalid prompt path: ${relativePath}`);
  }
  return fs.readFile(fullPath, 'utf8');
}
