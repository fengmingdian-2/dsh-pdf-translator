# PDF paper translation for DeepSeek Harness

[中文](README.md) | English

Translate academic PDFs into Chinese Markdown, an editable reflowable Word document (DOCX) and a faithful-layout translated PDF. Body text, tables, figures, captions, text inside figures, inline styling and citation links are preserved where possible.

![Translated PDF page 1 with colored citations, bold headings and a Chinese abstract](docs/preview-page1.png)

## Install

Requires DeepSeek Harness (DSH) `>=0.3.0-rc.2`.

```sh
dsh plugin --profile web add @accellwind/dsh-pdf-translator
```

After installation, click **译 · 文献翻译** in the toolbar below the DSH Web composer, choose a PDF, output folder, model and reasoning effort, then start. The plugin is also available from DSH plugin marketplaces that index its listing.

Local development install:

```sh
git clone https://github.com/fengmingdian-2/dsh-pdf-translator.git
dsh plugin --profile web add file:./dsh-pdf-translator
```

### Requirements

- An executable `python` with `pymupdf`, `Pillow` and `python-docx` installed. Without `python-docx`, the PDF is still produced and Word export is skipped with a warning.
- Windows built-in English OCR (`en-US`) for raster figures and embedded bitmap regions. On non-Windows systems body text and selectable vector figure text still translate, but raster figure text is not OCR'd.
- A usable DSH model, or an external OpenAI-compatible Base URL, model name and API key.

## Outputs

1. `<title>-文献解析.md` — parsed source text, headings, captions, real Markdown tables, `image/fig-*.png` assets and a figure/table index; visible text inside figures (vector or OCR) is listed separately.
2. `<title>-文献解析-文献翻译.md` — contextual Chinese translation with real Markdown tables and figure placeholders.
3. `<title>-文献翻译.pdf` — translated PDF built on the original: page count, page size, images and overall layout are kept; Chinese is written back into body blocks, captions, tables and figure regions.
4. `<title>-文献译文.docx` — an **editable, reflowable Word manuscript** with translated headings and paragraphs, inline bold/italic/color, external hyperlinks, figures and detected tables. It is not a fixed-page PDF facsimile: graphic table-like regions are embedded as original images and internal citation links keep styling but do not jump inside Word.
5. `image/` — original figures numbered `fig-1.png`, `fig-2.png`, `fig-3.png`, `fig-A1.png`, etc.

The translated PDF rebuilds bold, italic, original colors, external URLs and clickable internal citations. Figure panels keep their boxes, background colors and small icons.

![Translated PDF page 8: embedded report translated while icons are preserved](docs/preview-page8.png)

## Models

The panel reads the current conversation's DSH model. The default **current conversation model** uses the DSH `llm` service directly, with no API key to enter in the plugin.

Other choices:

- **Other DSH model** — pick a provider/model already configured in DSH.
- **External API (OpenAI-compatible)** — enter Base URL, API key and model; choose **Chat Completions** (`/chat/completions`) or **OpenAI Responses** (`/responses`, suitable for gpt-5/6-style endpoints). Responses mode is called directly by the plugin and includes `prompt_cache_key`. The key stays in DSH process memory only, or use `PDF_TRANSLATOR_API_KEY`.
- **Reasoning effort** — Auto (default, low), Off, Low, Medium, High, or Follow conversation. DSH routes map to the nearest effort the selected model actually supports. Auto prefers `low` for a speed/quality balance; `off` is fastest but may be less consistent on dense terminology or format-tag transfer. Use `medium` or `high` for difficult papers.
- **Concurrency and cache diagnostics** — default concurrency is 3. One request warms the stable prefix before fan-out; lower concurrency if the provider rate-limits. The panel shows requests, uncached input, cache reads and hit rate, output and reasoning tokens. A completed job writes `.work/usage.json`. DSH routes pass the conversation's session id as `prompt_cache_key`; all routes send a stable ~14,000-character document prefix to help provider-side prefix caching.

## How it works

- **Parsing** — PyMuPDF extracts text blocks by coordinates, font size, weight, columns, figures and drawings. ML4H-style 5pt line numbers are omitted from extracted body text but kept in the PDF. Adjacent caption fragments are merged.
- **Translation** — document-order batches with context; the model returns fixed `<item id="…">` entries. Missing ids and empty translations are retried; successful entries are cached so interrupted jobs can resume.
- **Inline formatting and links** — source spans provide bold, italic, color, external URI and internal citation destinations. New translations carry `<f …>…</f>` tags in the first translation pass and validate link destinations there, avoiding a second full generation of every paragraph. Only failed units enter a retry/fallback formatting pass; cached legacy plain translations still reuse the old flow. The PDF rebuilds bold, italic, original colors and clickable links with the same URI/page destinations; Word keeps inline styling and external hyperlinks.
- **PDF write-back** — text-only redactions remove the English, then Chinese is drawn into the same regions. Body/captions use SimSun, inline bold uses Microsoft YaHei Bold, italic uses KaiTi, headings use SimHei. Font size shrinks per block to fit; a block that still cannot fit keeps its English and produces a warning.
- **Tables** — ruled tables are parsed into rectangular data (headers, column x positions, row heights); Markdown emits real tables and the PDF retypesets Chinese inside the original table frame. Tables that are only images are treated as figures.
- **Text inside figures** — selectable vector text is extracted and written back at its original coordinates, with text-only redaction so boxes, backgrounds and icons stay. Render boxes avoid icons and use a proportionally smaller font while keeping bold/italic/color. Raster and mixed figures are rendered at 6× and processed by Windows OCR; in mixed figures, OCR lines overlapping vector text are discarded. Small, noisy, code/data or non-fitting lines stay in English with a warning.
- **Left in the source language** — references, authors/emails/affiliations, copyright, headers/footers and page numbers remain original to aid lookup and layout. Body, appendices, captions, table notes and tables are translated.

## Scope and limitations

- Intended for born-digital PDFs with a text layer. Fully scanned pages are not rebuilt into a new OCR PDF; the task reports an error or warning.
- Layout heuristics are validated on the sample paper; unusual publisher templates may need manual review of warnings.
- OCR of very small type, colorful backgrounds and complex tables is imperfect. Lines that cannot be fitted or read remain in English; not every pixel-level word is guaranteed to change.
- The Markdown translation keeps text and tables; color, bold/italic and link styling are rebuilt only in the translated PDF and Word. Word is reflowable, not a faithful page facsimile; large table-like figures stay as original images and internal citations do not jump inside Word.
- Translation quality and speed depend on the chosen model and reasoning effort. Long papers use several batches and may take minutes. Closing the panel does not cancel a running job.
- Validated on the sample paper (18 pages, 4 figures, 2 tables, 118 formatted text units): 118/118 format units succeeded; the 43 distinct link destinations match between source and translation; the embedded report bitmap on page 8 was OCR-translated.

## Privacy and local data

- Only translation batches, figure OCR lines and context are sent to the selected model; the original PDF file itself is not uploaded.
- External API keys stay in the current DSH process memory or an environment variable and are not written to settings.
- Jobs, uploaded copies and settings live under `%DSH_HOME%\pdf-translator`; translations and caches live in the chosen output directory.
- HTTP endpoints accept loopback requests only, reject cross-site requests, and require a custom header for writes.
- Disabling or uninstalling the plugin does not delete generated outputs or caches; remove those folders manually if desired.

## License

[MIT](LICENSE) © fengmingdian-2
