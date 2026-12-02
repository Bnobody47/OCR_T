import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    root: './',
    include: ['**/*.e2e-spec.ts'],
    env: {
      NODE_ENV: 'test',
      API_KEY: 'test-api-key',
      DATABASE_URL:
        'postgresql://ocr_user:ocr_pass@localhost:5432/ocr_db?schema=public',
      STORAGE_LOCAL_DIR: './storage-test',
    },
  },
});
