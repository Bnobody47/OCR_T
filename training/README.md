# Offline Handwriting Training & Colab Add-Ons (`local_htr` + `tesseract_hw`)

This project supports **two 100% offline, zero-API-cost handwriting add-ons** trained on Google Colab and executed locally inside Node.js/NestJS (zero Python or internet required in production):

1. **Add-on #1 (`local_htr` — `LocalHtrOcrProvider`)**
   - Uses `onnxruntime-node` to run a PyTorch **CNN-BiLSTM-CTC** bilingual line recognizer trained on:
     - `upanzi/fidel-dataset` (real handwritten Amharic lines)
     - `Teklia/IAM-line` (real handwritten English lines + digits)
     - Domain synthetic ruled-notebook lines + your real warehouse clerk corrections exported by `npm run export-htr`.
   - Expected model files:
     - `assets/htr/bilingual_htr.onnx`
     - `assets/htr/vocab.json`
   - Colab notebook: [`colab/01_train_bilingual_htr_onnx.ipynb`](colab/01_train_bilingual_htr_onnx.ipynb)

2. **Add-on #2 (`tesseract_hw` — `TesseractHandwritingOcrProvider`)**
   - Fine-tunes `tessdata_best/amh.traineddata` via `tesstrain` (`PSM=7` single-line LSTM) on handwritten Amharic lines + packs a compiled `lstm-word-dawg` dictionary from `inventory-words.txt`.
   - Runs line-by-line over `extractCleanInkLines()` in `tesseract.js` (`PSM.SINGLE_LINE`) with zero extra runtime dependencies beyond `tesseract.js`.
   - Expected model file:
     - `assets/tessdata/amh_hw.traineddata.gz` (next to existing `eng.traineddata.gz`)
   - Colab notebook: [`colab/02_train_tesseract_amh_hw.ipynb`](colab/02_train_tesseract_amh_hw.ipynb)

---

## Step-by-Step Setup

### 1. Export Domain Vocabulary, Synthetic Lines, and Verified Clerk Lines

Run from the repo root:

```powershell
npm run export-htr
```

This generates gitignored files under `training/exports/`:
- `training/exports/inventory-words.txt` — unique Amharic & English domain vocabulary (including Ethiopic homophone variants for `lstm-word-dawg`)
- `training/exports/domain-lines.txt` — synthetic bilingual warehouse voucher lines
- `training/exports/verified-lines/` — cropped real clerk line images + `.gt.txt` + `manifest.jsonl` (from `storage/verified/samples.jsonl`)

Zip `training/exports/` before opening Google Colab if you want domain adaptation included.

### 2. Train on Google Colab & Place Model Artifacts

- **For Add-on #1 (`local_htr`):**
  1. Open `training/colab/01_train_bilingual_htr_onnx.ipynb` in Google Colab (select **T4 GPU** runtime).
  2. Upload your `training/exports/` zip in Step 3 (optional; works even without prior clerk exports).
  3. Run all cells and download `ocr_t_local_htr_assets.zip`.
  4. Extract `bilingual_htr.onnx` and `vocab.json` into `assets/htr/`.

- **For Add-on #2 (`tesseract_hw`):**
  1. Open `training/colab/02_train_tesseract_amh_hw.ipynb` in Google Colab.
  2. Upload your `training/exports/` zip in Step 3 (recommended so `lstm-word-dawg` includes your inventory terms).
  3. Run all cells and download `amh_hw.traineddata.gz`.
  4. Place it at `assets/tessdata/amh_hw.traineddata.gz`.

### 3. Enable Locally & Benchmark Honestly

Test directly on one file:

```powershell
node dist/cli/try-ocr.js path/to/handwritten-letter.jpg --provider local_htr
node dist/cli/try-ocr.js path/to/handwritten-letter.jpg --provider tesseract_hw
```

Or enable automatic cascade escalation in `.env`:

```env
OCR_PROVIDER=tesseract
OCR_ROUTING=cascade
CASCADE_FALLBACK_PROVIDER=local_htr   # or tesseract_hw
CASCADE_MIN_CONFIDENCE=0.60
```

You can also switch engines live in the workbench UI (`npm run ui`) via the **Engine** dropdown (`GET /ui/engines` shows which local model weights are present on disk).

Evaluate held-out CER/WER cleanly (make sure held-out `eval/dataset/` images are never added to `verified/` training data):

```powershell
node dist/cli/eval.js --mode all --dataset ./eval/dataset --master-queries ./eval/master-queries
```
