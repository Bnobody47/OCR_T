import { z } from 'zod';

export const envSchema = z.object({
  NODE_ENV: z
    .enum(['development', 'production', 'test'])
    .default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  API_KEY: z.string().min(1, 'API_KEY must be set'),

  DATABASE_URL: z.string().min(1, 'DATABASE_URL must be set'),

  REDIS_HOST: z.string().min(1).default('localhost'),
  REDIS_PORT: z.coerce.number().int().min(1).max(65535).default(6379),
  REDIS_PASSWORD: z.string().optional().default(''),

  STORAGE_LOCAL_DIR: z.string().min(1).default('./storage'),

  MAX_FILE_SIZE_MB: z.coerce.number().positive().max(100).default(20),
  MAX_PAGES: z.coerce.number().int().positive().max(200).default(20),
  IMAGE_MAX_DIM: z.coerce.number().int().min(256).max(8000).default(2000),
  WAIT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120000).default(30000),

  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  JOB_TIMEOUT_MS: z.coerce.number().int().min(5000).max(600000).default(120000),

  OCR_PROVIDER: z
    .enum([
      'fake',
      'gemini',
      'tesseract',
      'google_vision',
      'openai',
      'anthropic',
    ])
    .default('fake'),
  OCR_ROUTING: z.enum(['vlm_only', 'cascade', 'compare']).default('vlm_only'),
  CASCADE_PRIMARY_PROVIDER: z.string().min(1).default('tesseract'),
  CASCADE_FALLBACK_PROVIDER: z.string().min(1).default('openai'),
  CASCADE_MIN_CONFIDENCE: z.coerce.number().min(0).max(100).default(72),
  TESSDATA_DIR: z.string().min(1).default('./assets/tessdata'),
  REVIEW_POLICY: z.enum(['strict', 'balanced']).default('strict'),

  GEMINI_API_KEY: z.string().optional().default(''),
  GEMINI_MODEL: z.string().min(1).default('gemini-3.8-flash'),

  OPENAI_API_KEY: z.string().optional().default(''),
  OPENAI_BASE_URL: z.string().min(1).default('https://api.openai.com/v1'),
  OPENAI_MODEL: z.string().min(1).default('gpt-5.4'),

  MAX_ITEM_QUANTITY: z.coerce.number().positive().default(1000000),

  OBSERVE_APP_KEY: z.string().optional().default(''),
  OBSERVE_APP_SECRET: z.string().optional().default(''),
});

export type EnvConfig = z.infer<typeof envSchema>;
