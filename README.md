# Offline Amharic & English OCR + Master Reference Service

100% local, offline NestJS backend service for OCR, PDF text-layer extraction, and evidence-gated Master Library matching on printed, handwritten, and mixed Amharic (Ethiopic script) and English documents. No external AI API calls, no network access at runtime, and no Python required.

See [docs/PROJECT_BRIEF.md](docs/PROJECT_BRIEF.md) for the domain specification and [docs/CAPTURE_GUIDELINES.md](docs/CAPTURE_GUIDELINES.md) for photo/scan capture guidelines.

## Prerequisites

- **Node.js** 22+ and **npm** 10+
- **PostgreSQL** 16+ (or Docker Desktop via `docker-compose.yml`) for full server mode
- **Redis** 7+ (BullMQ job queue in full server mode)

## Setup

1. **Install dependencies:**
   ```bash
   npm install
   ```

2. **Configure environment:**
   ```bash
   cp .env.example .env
   ```
   Defaults run 100% locally using PDF text-layer extraction (`mupdf`), local Tesseract (`eng` + `amh`), local WASM QR/1D barcode decoding (`zxing-wasm`), and strict Safe Matching thresholds (`MATCH_THRESHOLD=85`, `MATCH_MARGIN=10`, `MIN_ANCHORS=3`, `MATCH_MIN_CONFIDENCE=55`).

3. **Start PostgreSQL and Redis (full server mode):**
   ```bash
   docker compose up -d
   npx prisma generate
   npx prisma migrate dev
   ```

4. **Run the app:**
   - **Standalone Local Workbench UI** (no Postgres, Redis, or `x-api-key` required):
     ```bash
     npm run ui
     ```
   - **Full API server** (requires Postgres + Redis; protected routes expect `x-api-key`):
     ```bash
     npm run start:dev
     ```
   - Web UI: `http://localhost:3000/ui`
   - Swagger API docs: `http://localhost:3000/docs`
   - Health check: `GET http://localhost:3000/health`

## Master Library & Safe Matching Architecture

- **Human-Authored Master Library (`storage/master/library.json`):** Typed records (`letter`, `form`, `item`, `person`, `site`, `unit`, `phrase`), supporting multi-photo attachments (`sourceImages[]`) and CSV/TSV/XLSX/JSON/text-PDF import via two-step preview/commit (`/master/import/preview`, `/master/import/commit`). Images and scanned PDFs are blocked from import so handwriting OCR output never pollutes Master data.
- **Verification & Training Data Capture:** Per-page human review saves verified pairs (`image` + `verifiedText` + fields) to `storage/verified/samples.jsonl` (`POST /documents/:id/pages/:n/correction`), promotes verified pages directly to the Master Library (`POST /documents/:id/pages/:n/add-to-master`), and exports JSONL (`GET /export/training-data`). Raw `ocrText` is never overwritten.
- **Structured `inventory_letter` Profile:** Uploading with `profile=inventory_letter` deterministically extracts header metadata (`referenceNo`, `site`, `sender`, `receiver`, `movement` `IN`/`OUT`), Ethiopian & Gregorian dates (`ethiopianToGregorianIso` with ambiguity guarding), normalized English/Amharic units, catalog item matching (top-3 candidates), and `EMPTY_ITEMS` / `UNMATCHED_ITEM` / `QUANTITY_INVALID` / `UNIT_UNKNOWN` / `DATE_UNPARSEABLE` flags with zero AI calls.
- **Persistent Standalone Workbench UI:** `npm run ui` persists uploaded documents, pages, reviews, and extractions in `storage/ui-workbench-db.json` across restarts without requiring PostgreSQL or Redis.
- **Safe Evidence-Gated Matcher & Offline Barcodes:** `POST /documents/:id/match` decodes QR/1D barcodes offline, filters garbage/low-confidence OCR (`OCR_UNRELIABLE`), matches `letter`/`form` records with IDF weights + length-scaled fuzzy rules + Ethiopic homophone normalization + token order coherence, surfaces `NUMBER_MISMATCH` alerts beside untouched raw OCR, suggests `item`/`unit`/`person`/`site`/`phrase` values in `suggestedFields`, and persists human confirmations to `storage/confirmations/confirmations.jsonl` (`POST /documents/:id/pages/:n/confirm-match`).

## Scripts

- `npm run build` — compile TypeScript (`nest build`)
- `npm run lint` — run linter (`oxlint --type-aware src/ test/`)
- `npm run format` — format with Prettier
- `npm test` — run unit tests (Vitest)
- `npm run test:e2e` — run end-to-end tests (Vitest)
- `npm run try -- <image-or-pdf> [--provider tesseract|tesseract_hw|local_htr|fake] [--lang am,en]` — inspect local preprocessing, PDF text extraction, flags, and OCR output on one file
- `npm run export-htr` — export domain vocabulary (`inventory-words.txt`), synthetic lines, and cropped verified clerk lines for Colab training (see [training/README.md](training/README.md))
- `npm run eval -- --mode all --dataset ./eval/dataset --master-queries ./eval/master-queries` — run OCR evaluation, Master Library safe-matching evaluation, and SHA-256 anti-leakage checks

## Evaluation & Anti-Leakage Testing

1. **OCR Evaluation (`eval/dataset/`):** Place held-out paired files `<id>.<jpg|png|webp|pdf>` and `<id>.json` (schema in [eval/dataset/README.md](eval/dataset/README.md)). Reports write to `eval/reports/latest.md` and `eval/reports/latest.csv`.
2. **Master Safe-Matching Evaluation (`eval/master-queries/`):** Place held-out positive queries and negative controls (schema in [eval/master-queries/README.md](eval/master-queries/README.md)). Every run verifies zero SHA-256 hash overlap with `MasterRecord.sourceImages[]` and writes `eval/reports/master-latest.md` and `eval/reports/master-latest.csv`.
3. Pass/fail thresholds live in [eval/targets.json](eval/targets.json). On Windows PowerShell after building:
   ```powershell
   node dist/cli/eval.js --mode all --dataset ./eval/dataset --master-queries ./eval/master-queries
   ```
