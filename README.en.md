# I Reinvented the Translation Wheel — A Classic Case of Reinventing the Wheel

[中文](README.md) | English

> **A negative example — not recommended for use**
>
> This repository is a postmortem of a failed attempt to build a DSH PDF translation plugin from scratch, not a translation tool I recommend. Without adequately surveying existing products first, the author spent about three days and about CNY 66 (28 + 38, per the project author's records) building PDF parsing, translation and write-back from zero. The result was slower and less accurate, with worse typography, than mature products — at a higher cost in time and debugging. **If you just want to translate a PDF, use a mature product such as [Doc2X](https://doc2x.noedgeai.com/), [PDF2zh / BabelDOC](https://github.com/PDFMathTranslate/PDFMathTranslate) or [MinerU](https://github.com/opendatalab/MinerU) instead of installing this project.**
>
> The repository is kept only as a postmortem and a written record of lessons learned. The technical documentation and installation notes below are archived for reference and reproduction; this project is not promoted as a practical solution and is no longer actively maintained. For the full lessons, see [LESSONS.md](LESSONS.md) (Chinese); for notes on local small-model translation, see [docs/LOCAL_QWEN_TRANSLATION_NOTES.md](docs/LOCAL_QWEN_TRANSLATION_NOTES.md) (Chinese).

## Project-management lesson: the boss and the foreman

The root cause of this failure was project management, not a single technical bug:

- We started building before surveying mature products, and did not put the full cost of buying/using an existing product versus building our own in front of the boss.
- We mixed unrelated specialties into one sub-agent. Postmortem writing, development, research and release should be separate assignments, each with its own scope, boundaries, budget and stop conditions.
- We did not count token usage, time, restarts and user attention as costs, and did not stop when we went over budget.
- Final documents, naming and irreversible releases were not sent to the boss for final review.
- We mistook criticism for a stop order and interrupted work that was progressing well. Results come first; check whether a stop was actually requested.

The roles must be clear: **the boss sets goals and authorizes work; the foreman/project manager researches, decomposes, assigns, controls cost, accepts the result and reports back.** See [LESSONS.md](LESSONS.md) for the full postmortem (Chinese).

## Archive: what it tried to do

Translate academic PDFs into Chinese Markdown and a faithful-layout translated PDF. Body text, tables, figures, captions, text inside figures, inline styling and citation links are preserved where possible. The feature descriptions and figures below come from sample-paper validation during development; they are recorded for the postmortem and do not mean arbitrary PDFs are handled reliably.

![Translated PDF page 1 with colored citations, bold headings and a Chinese abstract](docs/preview-page1.png)

## Install (archived)

> Reminder: this project is not recommended for real use. The old npm package `@accellwind/dsh-pdf-translator` is deprecated; do not install it. The command below is kept only so the experiment can be reproduced.

Requires DeepSeek Harness (DSH) `>=0.3.0-rc.2`.

```sh
dsh plugin --profile web add reinventing-the-translation-wheel
```

After installation, click **译 · 文献翻译** in the toolbar below the DSH Web composer, choose a PDF, output folder, model and reasoning effort, then start. The plugin is also available from DSH plugin marketplaces that index its listing.

Local development install:

```sh
git clone https://github.com/fengmingdian-2/reinventing-the-translation-wheel.git
dsh plugin --profile web add file:./reinventing-the-translation-wheel
```

### Requirements

- An executable `python` with `pymupdf` and `Pillow` installed.
- Windows built-in English OCR (`en-US`) for raster figures and embedded bitmap regions. On non-Windows systems body text and selectable vector figure text still translate, but raster figure text is not OCR'd.
- A usable DSH model, or an external OpenAI-compatible Base URL, model name and API key.

## Outputs

1. `<title>-文献解析.md` — parsed source text, headings, captions, real Markdown tables, `image/fig-*.png` assets and a figure/table index; visible text inside figures (vector or OCR) is listed separately.
2. `<title>-文献解析-文献翻译.md` — contextual Chinese translation with real Markdown tables and figure placeholders.
3. `<title>-文献翻译.pdf` — translated PDF built on the original: page count, page size, images and overall layout are kept; Chinese is written back into body blocks, captions, tables and figure regions.
4. `image/` — original figures numbered `fig-1.png`, `fig-2.png`, `fig-3.png`, `fig-A1.png`, etc.

Every job (completed, failed or cancelled) writes diagnostics to `.work/diagnostics.json` in the output folder; if it fails before the output folder exists, the file is written under the plugin data directory at `jobs/<jobId>/diagnostics.json`. While a job is running, or after it fails, is cancelled or completes, click **导出诊断日志** in the panel to download `pdf-translator-<jobId>.json`. Diagnostics include status, stage, errors, timing, usage, warnings and recent events, and never include API keys, request headers, prompts or source/translated text.

The translated PDF rebuilds bold, italic, original colors, external URLs and clickable internal citations. Figure panels keep their boxes, background colors and small icons.

![Translated PDF page 8: embedded report translated while icons are preserved](docs/preview-page8.png)

## Models

The panel reads the current conversation's DSH model. The default **current conversation model** uses the DSH `llm` service directly, with no API key to enter in the plugin.

**Using a local model** — If you want to use a local model, configure it in DSH under **Settings → Models** first, then choose **Other DSH model** in this panel. You can then pick the provider/model from the dropdown instead of entering the Base URL, model name and external API key every time. When using **External API** against a local model that needs no authentication (for example a local Ollama server), the API key can be left empty.

**Local lightweight mode (quality first)** — When translation uses a local route (external API Base URL host `127.0.0.1`, `localhost` or `::1`, or a DSH/session provider such as `ollama` that is clearly local), the plugin shortens the stable document prefix to about 1,500 characters. Local mode uses a **plain-text main pass plus tiny-batch formatting recovery**: the main pass stays in small batches (about 10 body items / 3,400 characters max) and never sends `<f>` tags; after the plain translation is saved, a separate recovery pass retries inline bold/color/link markup in tiny batches. Multi-item batches hold at most about 2 units / 1,200 characters of source+translation, while one oversized unit may run alone (single-item safety ceiling 4,000 characters; only larger units stay plain). Validation is strict: tags are inserted without changing the translation text (no small-edit tolerance). Successful units regain their formatting; failed units or single items above 4,000 characters keep the plain text with a warning, and the job still completes with the faithful-layout PDF. Local plain caches use policy `local-v2`, so old local bad caches are not reused; cloud routes keep the ~14,000-character prefix, original batch sizes, and the one-pass `<f>` translation plus tolerant recovery flow. This is detected automatically and is neither saved as a setting nor exposed as a panel toggle.

Other choices:

- **Other DSH model** — pick a provider/model already configured in DSH.
- **External API (OpenAI-compatible)** — enter Base URL, API key and model; choose **Chat Completions** (`/chat/completions`) or **OpenAI Responses** (`/responses`, suitable for gpt-5/6-style endpoints). Responses mode is called directly by the plugin and includes `prompt_cache_key`. The key stays in DSH process memory only, or use `PDF_TRANSLATOR_API_KEY`.
- **Reasoning effort** — Auto (default, low), Off, Low, Medium, High, or Follow conversation. DSH routes map to the nearest effort the selected model actually supports. Auto prefers `low` for a speed/quality balance; `off` is fastest but may be less consistent on dense terminology or format-tag transfer. Use `medium` or `high` for difficult papers. In external **Chat Completions** mode, choosing **Off** sends `reasoning_effort: "none"` (for default-thinking models such as Qwen3.5 on Ollama); if a provider rejects the field, the request is retried without it.
- **Concurrency and cache diagnostics** — default concurrency is 3. One request warms the stable prefix before fan-out; lower concurrency if the provider rate-limits. The panel shows requests, uncached input, cache reads and hit rate, output and reasoning tokens. A completed job writes `.work/usage.json`. DSH routes pass the conversation's session id as `prompt_cache_key`; all routes send a stable ~14,000-character document prefix to help provider-side prefix caching.

## How it works

- **Parsing** — PyMuPDF extracts text blocks by coordinates, font size, weight, columns, figures and drawings. ML4H-style 5pt line numbers are omitted from extracted body text but kept in the PDF. Adjacent caption fragments are merged.
- **Translation** — document-order batches with context; the model returns fixed `<item id="…">` entries. Missing ids and empty translations are retried; successful entries are cached so interrupted jobs can resume.
- **Inline formatting and links** — source spans provide bold, italic, color, external URI and internal citation destinations. New translations carry `<f …>…</f>` tags in the first translation pass and validate link destinations there, avoiding a second full generation of every paragraph. Only failed units enter a retry/fallback formatting pass; cached legacy plain translations still reuse the old flow. The PDF rebuilds bold, italic, original colors and clickable links with the same URI/page destinations.
- **PDF write-back** — text-only redactions remove the English, then Chinese is drawn into the same regions. Body/captions use SimSun, inline bold uses Microsoft YaHei Bold, italic uses KaiTi, headings use SimHei. Font size shrinks per block to fit; a block that still cannot fit keeps its English and produces a warning.
- **Tables** — ruled tables are parsed into rectangular data (headers, column x positions, row heights); Markdown emits real tables and the PDF retypesets Chinese inside the original table frame. Tables that are only images are treated as figures.
- **Text inside figures** — selectable vector text is extracted and written back at its original coordinates, with text-only redaction so boxes, backgrounds and icons stay. Render boxes avoid icons and use a proportionally smaller font while keeping bold/italic/color. Raster and mixed figures are rendered at 6× and processed by Windows OCR; in mixed figures, OCR lines overlapping vector text are discarded. Small, noisy, code/data or non-fitting lines stay in English with a warning.
- **Left in the source language** — references, authors/emails/affiliations, copyright, headers/footers and page numbers remain original to aid lookup and layout. Body, appendices, captions, table notes and tables are translated.

## Scope and limitations

- Intended for born-digital PDFs with a text layer. Fully scanned pages are not rebuilt into a new OCR PDF; the task reports an error or warning.
- Layout heuristics are validated on the sample paper; unusual publisher templates may need manual review of warnings.
- OCR of very small type, colorful backgrounds and complex tables is imperfect. Lines that cannot be fitted or read remain in English; not every pixel-level word is guaranteed to change.
- The Markdown translation keeps text and tables; color, bold/italic and link styling are rebuilt only in the translated PDF. Large table-like figures stay as original images.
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
