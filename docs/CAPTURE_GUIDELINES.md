# Capture & Scanning Guidelines (Offline Amharic & English OCR)

Follow these guidelines when photographing or scanning inventory letters, forms, and receipts for **100% offline** processing (`PDF text layer` + `tesseract.js` + `zxing-wasm` QR decoding).

---

## 1. Resolution & Image Sharpness
- **Target resolution:** Capture at **1500 px or higher** on the longest side (300 DPI for A4/Letter flatbed scans).
- **Avoid low-res messaging compression:** Photos below `1200 px` trigger `LOW_RESOLUTION` because Tesseract accuracy degrades sharply on compressed Ethiopic fidel (`ፊደል`) shapes and small QR codes.
- **Keep original files intact:** Upload the original camera JPEG/PNG or native digital PDF whenever possible.

## 2. Lighting, Framing & Skew
- Use **even diffuse lighting** (overhead room light or indirect window light) to avoid diagonal phone shadows across cream notebook paper.
- Lay pages flat (`< 5°` perspective tilt) and include at least `1 cm` of clear border margin around printed headers, item tables, and **QR codes**.

## 3. Selecting Language Hints
- **Amharic-only printed pages:** Set `languageHints` to `am`.
- **English-only pages or forms:** Set `languageHints` to **`en`**. Leaving `am,en` combined on English-only notes can cause Tesseract to map diagonal strokes onto Ethiopic characters.
- **Bilingual Amharic + English documents:** Keep `am,en`.

## 4. Ruled Notebook Paper
- Enable **Notebook cleanup (erase ruled lines)** when uploading photographs taken on lined notebook paper to suppress horizontal ruled lines and uneven paper grain before OCR.

## 5. Handwritten Forms vs. Printed Templates (Zero-AI Workflow)
- Tesseract uses printed font models (`eng.traineddata` and `amh.traineddata`) and cannot reliably transcribe freehand cursive Amharic paragraphs without AI/HTR.
- **Recommended offline workflow for warehouse vouchers:**
  1. Print templates (`Form+QR`) or item labels (`QR`) from the Master Library so item codes (`MAT-...`), form codes (`FRM-INV-OUT` / `FRM-INV-IN`), and QR anchors are printed crisply.
  2. When photographed at `>= 1500 px`, `SafeMatcherService` decodes the QR code offline, retrieves the canonical Master template, surfaces `NUMBER_MISMATCH` warnings beside untouched raw OCR, and lets reviewers enter or verify exact quantities in `Verified Text`.
