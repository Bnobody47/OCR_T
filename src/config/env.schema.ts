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
    .enum(['fake', 'tesseract', 'tesseract_hw', 'local_htr'])
    .default('fake'),
  OCR_ROUTING: z.enum(['vlm_only', 'cascade', 'compare']).default('vlm_only'),
  CASCADE_PRIMARY_PROVIDER: z.string().min(1).default('tesseract'),
  CASCADE_FALLBACK_PROVIDER: z.string().min(1).default('tesseract'),
  CASCADE_MIN_CONFIDENCE: z.coerce.number().min(0).max(100).default(72),
  TESSDATA_DIR: z.string().min(1).default('./assets/tessdata'),
  TESSERACT_AM_MODEL: z.string().min(1).default('amh'),
  TESSERACT_HW_AM_MODEL: z.string().min(1).default('amh_hw'),
  HTR_MODEL_PATH: z.string().min(1).default('./assets/htr/bilingual_htr.onnx'),
  HTR_VOCAB_PATH: z.string().min(1).default('./assets/htr/vocab.json'),
  REVIEW_POLICY: z.enum(['strict', 'balanced']).default('strict'),

  MAX_ITEM_QUANTITY: z.coerce.number().positive().default(1000000),

  MATCH_THRESHOLD: z.coerce.number().min(0).max(100).default(85),
  MATCH_MARGIN: z.coerce.number().min(0).max(100).default(10),
  MIN_ANCHORS: z.coerce.number().int().min(1).max(20).default(3),
  MATCH_MIN_CONFIDENCE: z.coerce.number().min(0).max(100).default(55),
  MATCH_MAX_NOISE_RATIO: z.coerce.number().min(0).max(1).default(0.18),
  MATCH_MAX_FRAGMENT_RATIO: z.coerce.number().min(0).max(1).default(0.45),

  OBSERVE_APP_KEY: z.string().optional().default(''),
  OBSERVE_APP_SECRET: z.string().optional().default(''),
});

export type EnvConfig = z.infer<typeof envSchema>;
