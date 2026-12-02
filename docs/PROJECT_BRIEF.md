# Project Brief: OCR Service for Amharic and English Documents (NestJS)

## Problem
A client needs OCR that works on any photo, scan or PDF: printed or typed text, handwriting, or a mix (for example a printed form filled in by hand, with stamps and signatures), in Amharic (Ethiopic script), English, or both. It is not handwriting-only and not tied to one document type.

The first concrete use case is inventory letters, which record materials taken out of, or put into, inventory and need structured data (items, quantities, units). So build two layers:
1. Core OCR: any document → verbatim text per page, plus per-page metadata (kind: printed | handwritten | mixed | unknown; languages; legibility).
2. Extraction profiles: pluggable schemas on top of the core. Start with `generic` (text only, the default) and `inventory_letter`. More will come later.

Constraints from research:
- Clean printed text is the easy case. Tesseract (eng + amh models) and Google Cloud Vision can read it, though Google lists Amharic only as experimental. Quality on our real documents is unverified, so measure it.
- Handwriting is the hard case. Tesseract and the major cloud OCR APIs do not support Amharic handwriting. A multimodal LLM returning schema-constrained JSON is the best starting point, but its accuracy on Amharic handwriting is unproven and it can produce plausible-looking wrong text.
- So: several engines behind one interface, routing between them, measurement per document kind and language, and human review as a core feature. Never auto-trust handwriting.
- For inventory letters, a wrong quantity is the most costly error.

## Stack
NestJS (TypeScript, strict), npm, PostgreSQL + Prisma, BullMQ + Redis, sharp, @nestjs/config with validated env, Swagger, Vitest (Jest-compatible scaffold default in NestJS 12 ESM), Docker Compose for Postgres and Redis in dev. No frontend and no Python in this phase.

## Pipeline
Upload → store original → Document (UPLOADED) → enqueue → worker: ingest into pages → preprocess → route each page to an engine → merge pages → run the profile (unless generic) → validate → compute flags → save → DONE.
- Processing status (UPLOADED | PROCESSING | DONE | FAILED) is separate from review state (NOT_REQUIRED | REQUIRED | APPROVED). Results and flags are retrievable as soon as processing is DONE, reviewed or not.
- REVIEW_POLICY env: "strict" (default; everything REQUIRED) or "balanced" (a generic document whose pages are all printed and unflagged is NOT_REQUIRED; handwritten, mixed, unknown or flagged pages and every profile extraction are REQUIRED). Stay on strict until the eval harness shows balanced is safe.
- Ingest: JPEG, PNG, WebP and PDF (max 20 MB; max pages configurable, default 20; check file signatures, not just MIME types). Several images in one request become the pages of one document. For PDFs, use a page's text layer when it has a usable one (mark its source "pdf_text_layer"); otherwise rasterize and OCR it.

## Engines and routing
`OcrProvider` interface, selected by DI and env:
- `name` and `capabilities` `{ handwriting, ethiopic, structuredOutput, boxes }`
- `transcribe({ image, mimeType, languageHints })` → `{ text, kind, languages, legibility, lines? (text, optional box, optional confidence), raw, usage, latencyMs }`
- `extract(page, profile)`, only for providers with `structuredOutput`: image + the profile's JSON schema in, validated fields + transcription out. Default is one call that sees the image.
First: `FakeOcrProvider` (no API key; for tests/dev) and `GeminiProvider` (all kinds, structured output). Later: `TesseractProvider` (tesseract.js, eng + amh; host the language data locally, no runtime CDN download; printed only), `GoogleVisionProvider` (`DOCUMENT_TEXT_DETECTION` with language hints `am` and `en`; printed only), then OpenAI and Anthropic providers.

`GeminiProvider`: use the official Google Gen AI SDK for Node (`@google/genai`) in structured-output/JSON-schema mode. Read the model name from `GEMINI_MODEL`; never hardcode it. Validate the result with zod. On invalid output retry once with the validation error appended, then mark the document FAILED and store the error.

`OCR_ROUTING` env:
- `vlm_only` (default): Gemini handles every page.
- `cascade`: try a cheap classic engine first and accept its result only if its confidence and the script checks pass; otherwise escalate to the VLM. Off by default; enable only if the eval shows it is safe.
- `compare`: run two engines and raise `PROVIDER_DISAGREEMENT` when they differ.

Model prompts live in versioned files (`prompts/transcribe.v1.md`, `prompts/profiles/<profile>.v1.md`), not inline. The transcription prompt says:
- Transcribe exactly what is written or printed, in reading order, keeping line breaks. Render tables as rows separated by " | ".
- Do not translate, correct spelling or invent content. Keep Ethiopic script as written.
- If a character, word or digit is unclear, write `[?]` in its place and set legibility accordingly. Never guess a number. Mark non-text marks as `[stamp]` or `[signature]`.
- Report `kind` and `languages` for each page. Do not convert dates or calendars.

Generic flags: `LOW_LEGIBILITY`, `HANDWRITING_DETECTED`, `SCRIPT_MISMATCH`, `EMPTY_TEXT`, `PROVIDER_DISAGREEMENT`.

## Profile: inventory_letter
Schema (everything nullable unless stated):
- `letterDateRaw` (exactly as written), `referenceNo`, `site`, `sender`, `receiver`
- `items[]` (required, may be empty): `rawName`, `quantityRaw` (as written), `quantity` (a number only if unambiguous), `unit`, `movement` (`"IN"` = put into inventory, `"OUT"` = taken out, `"UNKNOWN"`), `remark`, `legibility` (`"clear" | "uncertain" | "illegible"`)
- `hasSignatureOrStamp`: boolean
Post-processing, in code and never in the model:
1. Normalize for matching only (keep raw text untouched): Ethiopic homophones ሐ,ኀ→ሀ, ሠ→ሰ, ዐ→አ, ፀ→ጸ, applied to every vowel order of each series (map by offset; verified against Unicode Ethiopic chart). Also strip Ethiopic punctuation (፡ ።), collapse whitespace, lowercase English. Shared helper.
2. Catalog matching: CSV import (`code, nameAm, nameEn, unit, aliases`). Fuzzy-match normalized item names (in-memory matcher). Store best match, score, and top 3 candidates.
3. Units: configurable alias table; seed obvious ones (`kg`, `m`, `L`, `pcs`, `bag`, `box`).
4. Dates: Ethiopian or Gregorian calendar. Verified unit tests with known date pairs (incl. Pagume and leap years). Store `letterDateRaw`, calendar guess, and Gregorian ISO date only when unambiguous; otherwise leave null and flag.
5. Flags: `UNMATCHED_ITEM`, `QUANTITY_INVALID` (missing, non-numeric, ≤ 0, or above a configurable max), `UNIT_UNKNOWN`, `DATE_UNPARSEABLE`, `EMPTY_ITEMS`.

## Data and API
Prisma models: `Document`, `Page`, `Extraction`, `CatalogItem`, `UnitAlias`.
Endpoints (`x-api-key` guard, Swagger at `/docs`):
- `POST /documents`
- `GET /documents`, `GET /documents/:id`, `GET /documents/:id/text`, `GET /documents/:id/pages/:n/image`
- `PATCH /documents/:id/review`
- `POST /documents/:id/reprocess`
- `POST /catalog/import`, `GET /catalog`
- `GET /export/training-data`
- `GET /health`

## Evaluation harness
CLI: `npm run eval -- --providers gemini,fake --dataset ./eval/dataset`
Metrics per provider, per kind (`printed`/`handwritten`/`mixed`), and per language (`am`/`en`/`mixed`): CER/WER, kind/language accuracy, `inventory_letter` field match rates, flag recall, latency, token usage. Targets in `eval/targets.json`. Markdown + CSV reports in `eval/reports/`.

## Quality and safety
- Preprocessing profiles by engine type. Mild for VLMs: auto-orient from EXIF, resize the longest side to at most `IMAGE_MAX_DIM` (default 2000), light contrast normalization, no hard binarization. Stronger for classic engines: grayscale, deskew, upscale, adaptive threshold. Never touch the original.
- BullMQ: 3 attempts with exponential backoff, timeouts, configurable concurrency, idempotent jobs.
- Storage sits behind a `StorageService` interface (local disk now, S3 later).
- Never commit secrets; provide `.env.example`. Do not log image data or full text at info level.
- Linter + Prettier, strict TS, one git commit per milestone. Unit tests for normalizer, date conversion, flag rules, routing, metrics and schema validation (mock SDKs); one e2e test with `FakeOcrProvider` covering upload → DONE → review → APPROVED.
- `README.md` with setup and run steps.

## Milestones
- M1 Scaffold: config, Prisma + migrations, Docker Compose, health, Swagger, API-key guard, AGENTS.md, brief.
- M2 Upload (images, several images as pages) → storage → queue → worker with FakeOcrProvider, preprocessing, Document/Page/Extraction models, `/text` endpoint, e2e test.
- M3 GeminiProvider (transcription, kind and language detection) with generic flags, plus `npm run try -- <file>`. STOP for review.
- M4 Eval harness and report. STOP for review.
- M5 PDF support and REVIEW_POLICY.
- M6 `inventory_letter` profile: schema, normalization, catalog + fuzzy matching, units, dates, flags, unit tests.
- M7 Review endpoints, reprocess, training-data export, and `docs/CAPTURE_GUIDELINES.md`.
- M8 More engines and routing: `TesseractProvider`, `GoogleVisionProvider`, `cascade` and `compare` modes, optional OpenAI/Anthropic providers.

## Out of scope for now
Review UI/frontend, user accounts, languages beyond Amharic and English (keep the `languages` field open-ended), layout/table reconstruction beyond plain-text rows, Ethiopic-numeral conversion, fine-tuning and Python services, webhooks, ERP integration.
