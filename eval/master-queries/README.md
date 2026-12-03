# Master Matching Evaluation Queries (`eval/master-queries/`)

This directory holds **held-out queries** for evaluating `SafeMatcherService` (top-1 accuracy, false-match rate, garbage false-match rate, and abstention rate).

## Anti-Leakage Rule (Strict)

- **Never** evaluate on the same image file stored in `MasterRecord.sourceImages[]`.
- Every evaluation run computes SHA-256 digests across `eval/dataset/` and `eval/master-queries/` media files and fails immediately if any file hash collides with `MasterRecord.sourceImages[].sha256`.
- To test positive matching on handwritten letters: attach Photo A (or human-typed text) to the Master Library record, and place a **different** scan/photo (Photo B) of that letter here with its expected `expectedRecordCode`.

## Query File Formats

### 1. Paired Image/PDF Query (End-to-End)

Place a pair sharing `<id>`:
- `<id>.jpg` | `<id>.jpeg` | `<id>.png` | `<id>.webp` | `<id>.pdf`
- `<id>.json`:

```json
{
  "expectedRecordCode": "LTR-2026-01",
  "category": "positive",
  "kind": "handwritten",
  "language": "mixed",
  "languageHints": ["am", "en"]
}
```

Set `"expectedRecordCode": null` and `"category": "negative_unrelated"` (or `"negative_garbage"` / `"negative_shuffled"`) for documents that do **not** exist in the Master Library.

### 2. Text-Only Regression Fixtures (`ocrTextOverride`)

Standalone `<id>.json` files containing `"ocrTextOverride"` (such as the negative-control fixtures included here) run directly through `SafeMatcherService` without needing a companion image.

## Running Master Evaluation

```powershell
node dist/cli/eval.js --mode master --master-queries ./eval/master-queries
```

Reports are written to `eval/reports/master-latest.md` and `eval/reports/master-latest.csv`.
