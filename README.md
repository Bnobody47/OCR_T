# OCR Service for Amharic and English Documents

NestJS backend service for OCR and structured extraction on printed, handwritten, and mixed Amharic (Ethiopic script) and English documents.

See [docs/PROJECT_BRIEF.md](docs/PROJECT_BRIEF.md) for the full architecture, pipeline, and milestone roadmap.

## Prerequisites

- **Node.js** 22+ and **npm** 10+
- **PostgreSQL** 16+ (or Docker Desktop via `docker-compose.yml`)
- **Redis** 7+ (required from M2 onwards for BullMQ)

## Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   ```
   By default, `OCR_ROUTING=cascade` runs **local PDF text extraction + local Tesseract (`eng` + `amh`) first (0 AI tokens)** and only escalates hard/handwritten/low-quality pages to the configured fallback (`openai` via `https://api.openai.com/v1` using `OPENAI_API_KEY` + `OPENAI_MODEL`, or `gemini`). Set `DATABASE_URL` and `API_KEY` for full server mode.

3. **Start PostgreSQL and Redis (Docker Compose):**
   ```bash
   docker compose up -d
   ```

4. **Generate Prisma client and run database migrations:**
   ```bash
   npx prisma generate
   npx prisma migrate dev
   ```

5. **Run the server (or local workbench UI without Docker):**
   - **Full server** (requires Postgres + Redis):
     ```bash
     npm run start:dev
     ```
   - **Standalone local UI mode** (no Postgres, Redis, or `x-api-key` required; runs local Tesseract + PDF text layer in memory):
     ```bash
     npm run ui
     ```
   - Web UI: `http://localhost:3000/ui`
   - Swagger API docs: `http://localhost:3000/docs`
   - Health check: `GET http://localhost:3000/health` (unauthenticated)
   - Protected API routes in full server mode require the `x-api-key` header matching `API_KEY`.

## Scripts

- `npm run build` — compile TypeScript (`nest build`)
- `npm run lint` — run linter (`oxlint --type-aware src/ test/`)
- `npm run format` — format with Prettier
- `npm test` — run unit tests (Vitest)
- `npm run test:e2e` — run end-to-end tests (Vitest)
- `npm run try -- <image-or-pdf> [--provider tesseract|gemini|fake] [--routing cascade|vlm_only] [--lang am,en]` — run preprocessing + OCR (or PDF text-layer extraction + cascade) on a local image or PDF and print metadata, routing, flags, and transcribed text
- `npm run eval -- --providers tesseract,cascade,gemini,fake --dataset ./eval/dataset` — run the evaluation harness and write Markdown + CSV reports to `eval/reports/`

## Evaluation Dataset (~40 Real Documents)

1. Place paired files inside `eval/dataset/`: `<id>.<jpg|png|webp|pdf>` and `<id>.json`.
2. See [eval/dataset/README.md](eval/dataset/README.md) for the ground-truth JSON structure and the recommended 40-document mix (15 printed across Amharic/English/mixed + PDFs, 15 handwritten, 10 mixed forms with stamps/signatures).
3. Adjust pass/fail thresholds in [eval/targets.json](eval/targets.json) and run:
   ```bash
   node dist/cli/eval.js --providers tesseract,cascade,gemini --dataset ./eval/dataset
   ```
   *(On Windows PowerShell, invoke `node dist/cli/eval.js ...` after `npm run build`, or `npm run eval -- --providers=tesseract,cascade`.)*
