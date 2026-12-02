# Evaluation Dataset Format

Place each evaluation sample in `eval/dataset/` as a pair of files sharing the same `<id>`:

- `<id>.jpg` | `<id>.png` | `<id>.webp` | `<id>.pdf`
- `<id>.json`

## Ground-Truth JSON Schema

```json
{
  "profile": "generic",
  "languageHints": ["am", "en"],
  "pages": [
    {
      "number": 1,
      "kind": "handwritten",
      "languages": ["am"],
      "text": "Exact verbatim expected text for page 1..."
    }
  ],
  "fields": null
}
```

### Recommended 40-Document Starter Mix
- **15 printed** documents (5 Amharic, 5 English, 5 bilingual Amharic+English, including PDFs with and without text layers)
- **15 handwritten** documents (10 Amharic, 5 English / mixed digits)
- **10 mixed** forms/letters (printed templates filled by hand, with stamps/signatures)

Run the harness:
```bash
npm run eval -- --providers tesseract,cascade,gemini,fake --dataset ./eval/dataset
```
Reports are written to `eval/reports/latest.md` and `eval/reports/latest.csv` (plus timestamped copies).
