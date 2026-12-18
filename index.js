/**
 * reinventing-the-translation-wheel — Host half.
 *
 * A local PDF parsing + academic translation pipeline.  The Host owns:
 *   - the HTTP bridge used by the in-UI panel (loopback only, write-intent header);
 *   - model selection (current conversation route, another DSH route, or an
 *     OpenAI-compatible external endpoint);
 *   - the Python PDF engine (analysis, Windows OCR, faithful PDF rendering).
 *
 * The engine has no network access and never sees API keys.  The Host only
 * forwards translation batches to the selected model route.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync as requireFsRenameSync, rmSync, unlinkSync as removeFileSync, writeFileSync, promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildJobDiagnostics, recordDiagnosticEvent, writeJobDiagnostics } from './diagnostics.js'

const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
const ENGINE_DIR = join(PACKAGE_DIR, 'engine')
const ANALYZE = join(ENGINE_DIR, 'pdf_analyze.py')
const RENDER = join(ENGINE_DIR, 'pdf_render.py')
const OCR_PS1 = join(ENGINE_DIR, 'win_ocr.ps1')
const PYTHON = process.env.PDF_TRANSLATOR_PYTHON || 'python'

const ROUTE_PREFIX = '/dsh-pdf-translator/api'
const WRITE_HEADER = 'x-dsh-pdf-translator-write'
const SESSION_HEADER = 'x-dsh-pdf-translator-session'
const MAX_BODY = 220 * 1024 * 1024
const DEFAULT_SETTINGS = {
  engine: 'session', // session | dsh | api
  dshProvider: '',
  dshModel: '',
  apiBase: '',
  apiModel: '',
  apiProtocol: 'chat', // chat | responses
  concurrency: 3,
  reasoningPreference: 'auto', // auto | conversation | off | minimal | low | medium | high
  outputDir: '',
}

export const DEFAULT_CACHE_PREFIX_CHARS = 14000
export const LOCAL_CACHE_PREFIX_CHARS = 1500
const MAX_CACHE_ROOTS = 200
export const LOCAL_RICH_MULTI_ITEM_MAX_CHARS = 1200
export const LOCAL_RICH_SINGLE_ITEM_MAX_CHARS = 4000
// Local translations use a new plain-text cache namespace so a previous
// large-batch/local run cannot feed misaligned translations back in.
export const LOCAL_CACHE_POLICY = 'local-v2'

// Cloud routes keep the historical batching profile.  Local routes merge more
// items per request to cut round trips; the configured character ceilings stay
// below 6500.
export const DEFAULT_BATCH_LIMITS = {
  text: [3400, 22],
  table: [3800, 30],
  figureText: [3200, 18],
  figureLine: [3000, 32],
  rich: [3200, 12],
}
export const LOCAL_BATCH_LIMITS = {
  // Quality first on local models: keep body batches small so a 4B model
  // cannot lose the <item id> correspondence.
  text: [3400, 10],
  table: [6000, 48],
  figureText: [6000, 32],
  figureLine: [5000, 48],
  // Tiny local formatting-recovery batches: multi-item batches count
  // source markup + translation and stay at <=1200 chars; one oversized unit
  // may run alone (up to LOCAL_RICH_SINGLE_ITEM_MAX_CHARS).
  rich: [LOCAL_RICH_MULTI_ITEM_MAX_CHARS, 2],
}
const LOCAL_DSH_PROVIDER_IDS = new Set(['ollama', 'lmstudio', 'lm-studio', 'llamacpp', 'llama.cpp', 'llama-cpp', 'local'])

export function batchLimitsFor(localFastMode) {
  return localFastMode ? LOCAL_BATCH_LIMITS : DEFAULT_BATCH_LIMITS
}

/** DSH/session provider ids that are obviously local; cloud ids stay default. */
export function isLocalProviderId(provider) {
  const id = String(provider ?? '').trim().toLowerCase()
  return id !== '' && LOCAL_DSH_PROVIDER_IDS.has(id)
}

/** External API Base URLs whose hostname is loopback (127.0.0.1/localhost/::1). */
export function isLocalBaseURL(baseURL) {
  try {
    const url = new URL(String(baseURL ?? '').trim())
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')
    return host === '127.0.0.1' || host === 'localhost' || host === '::1'
  } catch {
    return false
  }
}

function dataHome() {
  const base = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return join(base, 'pdf-translator')
}

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  try {
    requireFsRenameSync(tmp, path)
  } catch {
    writeFileSync(path, JSON.stringify(value, null, 2), 'utf8')
    try { removeFileSync(tmp) } catch { /* ignore */ }
  }
}

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 24)
}

function collapse(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

function safeName(name) {
  return String(name ?? 'document').replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'document'
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function sameFsPath(left, right) {
  const a = resolve(String(left))
  const b = resolve(String(right))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function pathWithin(parent, child) {
  const p = resolve(String(parent))
  const c = resolve(String(child))
  const normalize = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
  const np = normalize(p)
  const nc = normalize(c)
  const prefix = np.endsWith(sep) ? np : `${np}${sep}`
  return nc === np || nc.startsWith(prefix)
}

/** Only absolute, traversal-free, non-root paths may be scanned as output roots. */
function normalizeOutputRoot(raw) {
  const text = String(raw ?? '').trim()
  if (!text || !isAbsolute(text)) return null
  if (text.split(/[\\/]+/).includes('..')) return null
  const resolved = resolve(text)
  if (resolved === dirname(resolved)) return null
  return resolved
}

const PLUGIN_WORK_MARKERS = ['cache.json', 'document.json', 'translation.json', 'diagnostics.json']

function isPluginWorkDir(dir) {
  let st
  try { st = lstatSync(dir) } catch { return false }
  if (!st.isDirectory() || st.isSymbolicLink()) return false
  return PLUGIN_WORK_MARKERS.some((name) => {
    try { return lstatSync(join(dir, name)).isFile() } catch { return false }
  })
}

function measureTree(target) {
  const result = { files: 0, dirs: 0, bytes: 0 }
  const walk = (p) => {
    let st
    try { st = lstatSync(p) } catch { return }
    if (st.isSymbolicLink()) {
      result.files += 1
      return
    }
    if (st.isDirectory()) {
      result.dirs += 1
      let entries = []
      try { entries = readdirSync(p) } catch { return }
      for (const name of entries) walk(join(p, name))
    } else if (st.isFile()) {
      result.files += 1
      result.bytes += st.size
    }
  }
  walk(target)
  return result
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...(options.env || {}) },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = Buffer.alloc(0)
    let stderr = Buffer.alloc(0)
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      fn(value)
    }
    if (options.signal) {
      const onAbort = () => {
        try { child.kill() } catch { /* ignore */ }
        finish(reject, Object.assign(new Error('操作已取消'), { name: 'AbortError' }))
      }
      if (options.signal.aborted) {
        onAbort()
        return
      }
      options.signal.addEventListener('abort', onAbort, { once: true })
      child.on('close', () => options.signal.removeEventListener('abort', onAbort))
    }
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try { child.kill() } catch { /* ignore */ }
        finish(reject, new Error(`${command} 执行超时（${Math.round(options.timeoutMs / 1000)} 秒）`))
      }, options.timeoutMs)
    }
    child.stdout.on('data', chunk => { stdout = Buffer.concat([stdout, chunk]) })
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk]) })
    child.on('error', error => finish(reject, error))
    child.on('close', code => {
      if (settled) return
      const out = stdout.toString('utf8')
      const err = stderr.toString('utf8')
      if (code !== 0) {
        finish(reject, new Error(`${command} 退出码 ${code}: ${(err || out).trim().slice(-1600)}`))
      } else {
        finish(resolvePromise, { stdout: out, stderr: err })
      }
    })
  })
}

async function runPython(script, args, signal, timeoutMs = 300000) {
  const result = await run(PYTHON, ['-X', 'utf8', script, ...args], {
    cwd: PACKAGE_DIR,
    env: { PYTHONPATH: ENGINE_DIR, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    signal,
    timeoutMs,
  })
  let parsed
  try {
    parsed = JSON.parse(result.stdout.trim().split(/\r?\n/).filter(Boolean).pop())
  } catch {
    throw new Error(`PDF 引擎返回了无法识别的结果：${result.stdout.slice(0, 500)}`)
  }
  if (!parsed?.ok) throw new Error(parsed?.error || 'PDF 引擎执行失败')
  return parsed
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n)
      return Number.isFinite(code) ? String.fromCodePoint(code) : _m
    })
    .replace(/&amp;/g, '&')
}

const PROSE_UNIT_KINDS = new Set(['paragraph', 'title', 'heading', 'caption'])
const BODY_OR_TITLE_KINDS = new Set(['paragraph', 'title', 'heading'])
const NON_PROSE_UNIT_KINDS = new Set(['figure-text', 'figure-line', 'table-cell', 'table', 'reference', 'static', 'frontmatter'])

function isProseTranslationUnit(item) {
  if (!item) return false
  const kind = String(item.kind || '')
  const role = String(item.role || '')
  if (NON_PROSE_UNIT_KINDS.has(kind) || NON_PROSE_UNIT_KINDS.has(role)) return false
  return PROSE_UNIT_KINDS.has(kind) || PROSE_UNIT_KINDS.has(role)
}

function isBodyOrTitleUnit(item) {
  if (!item) return false
  const kind = String(item.kind || '')
  const role = String(item.role || '')
  if (NON_PROSE_UNIT_KINDS.has(kind) || NON_PROSE_UNIT_KINDS.has(role)) return false
  return BODY_OR_TITLE_KINDS.has(kind) || BODY_OR_TITLE_KINDS.has(role)
}

function isRomanNumeral(text) {
  return /^(?=[ivxlcdm])m{0,4}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/i.test(text)
}

/** Standalone page-number units in body/title text (e.g. "2", "iv", "· 4 ·"). */
export function isPageNumberUnit(unit) {
  if (!isBodyOrTitleUnit(unit)) return false
  const raw = collapse(String(unit?.text || ''))
  if (!raw || raw.length > 8) return false
  const trimmed = raw.replace(/^[\s\-–—.·•|:()\[\]\/]+|[\s\-–—.·•|:()\[\]\/]+$/g, '')
  if (!trimmed || trimmed.length > 6) return false
  return /^\d+$/.test(trimmed) || isRomanNumeral(trimmed)
}

export function sourceTextForHeuristics(text) {
  return decodeXmlEntities(String(text || '').replace(/<\/?f\b[^>]*>/gi, ' ')).replace(/\s+/g, '')
}

/**
 * Clean tags a small model may add to a plain translation while preserving
 * the actual Chinese/numbers. `<Link>`/`<Figure>` placeholders are deliberately
 * left alone; if stripping tags empties a non-empty answer we fall back to the
 * source text instead of deleting the unit.
 */
export function cleanPlainTranslation(raw, sourceText = '') {
  const original = String(raw ?? '')
  let text = original
  // Malformed citation markers such as
  // [Ef c="#0000ff" g="4" t="0.0,484.0">26 ] -> keep "26".
  text = text.replace(/\[Ef\b[^\]>]*>([^\]]*)\]/gi, '$1')
  text = text.replace(/\[Ef\b[^\]>]*>/gi, '')
  text = text.replace(/\[Ef\b[^\]]*\]/gi, '')
  text = text
    .replace(/<\/?f\b[^>]*>/gi, '')
    .replace(/<\/?Ef\b[^>]*>/gi, '')
    .replace(/<\/?(?:b|i|u|em|strong|sup|sub|span|div|p|translation)\b[^>]*>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
  text = decodeXmlEntities(text).trim()
  if (!text) {
    if (!original.trim()) return ''
    return decodeXmlEntities(String(sourceText ?? '').replace(/<\/?f\b[^>]*>/gi, '')).trim()
  }
  return text
}

/** Local jobs use a salted cache namespace; cloud cache keys stay unchanged. */
export function translationCacheHash(item, localFastMode = false) {
  const text = String(item?.text || '')
  return localFastMode ? sha256(`${LOCAL_CACHE_POLICY}\u0000${text}`) : sha256(text)
}

/**
 * Conservative batch-level anomaly detection: flag identical long prose
 * translations (or a longer translation containing another long one) from
 * different source items in one batch. OCR/figure labels are excluded because
 * repeated short labels are normal there.
 */
export function pruneAnomalousTranslations(items, accumulated, richAccepted = null) {
  if (!(accumulated instanceof Map)) return
  try {
    const entries = []
    for (const item of items || []) {
      if (!isProseTranslationUnit(item) || !accumulated.has(item.id)) continue
      const translation = String(accumulated.get(item.id) || '').trim()
      if (translation.length < 40) continue
      entries.push({ id: item.id, source: sourceTextForHeuristics(item.text), translation })
    }
    const bad = new Set()
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const a = entries[i]
        const b = entries[j]
        if (a.source && a.source === b.source) continue
        if (a.translation === b.translation) {
          bad.add(a.id)
          bad.add(b.id)
          continue
        }
        if (a.translation.includes(b.translation)) bad.add(a.id)
        else if (b.translation.includes(a.translation)) bad.add(b.id)
      }
    }
    for (const id of bad) {
      accumulated.delete(id)
      if (richAccepted && typeof richAccepted.delete === 'function') richAccepted.delete(id)
    }
  } catch {
    /* heuristics must never break translation */
  }
}

/** Fill page-number/title-number units from the source so render finds them. */
export function prefillPageNumberTranslations(doc, translations) {
  let count = 0
  for (const unit of doc?.textUnits || []) {
    if (!isPageNumberUnit(unit)) continue
    if (typeof translations[unit.id] !== 'string') translations[unit.id] = String(unit.text || '')
    count += 1
  }
  return count
}

export function translationLooksIncomplete(item, translation) {
  if (item.kind === 'figure-line') return false
  const rawTranslation = String(translation ?? '')
  if (!rawTranslation.trim()) return true
  const source = sourceTextForHeuristics(item.text)
  const translated = cleanPlainTranslation(rawTranslation, '').replace(/\s+/g, '')
  if (!translated) return true
  // A small model sometimes returns only a heading or opening fragment for a
  // long paragraph. Treat that as a miss so the smaller retry gets a chance.
  if (source.length >= 50 && translated.length < source.length * 0.15) return true
  // Conversely, a much longer answer for prose usually means the model merged
  // or duplicated items; only apply this to long body/title/caption units.
  if (isProseTranslationUnit(item) && source.length >= 100 && translated.length > source.length * 1.10) return true
  return false
}

function parseTaggedTranslations(raw, ids) {
  const found = new Map()
  const wanted = new Set(ids)
  const re = /<item\b[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/item>/gi
  let match
  while ((match = re.exec(String(raw || ''))) !== null) {
    const id = match[1].trim()
    if (!wanted.has(id)) continue
    let text = match[2]
    text = decodeXmlEntities(text).replace(/^\s*\n/, '').replace(/\n\s*$/, '').trim()
    found.set(id, text)
  }
  return found
}

const SYSTEM_PROMPT = [
  'You are a senior academic translator in biomedicine, biobanks, clinical epidemiology, and AI methods. Translate every target item into fluent, precise Simplified Chinese with full contextual understanding.',
  '',
  'Return ONLY the translated items in exactly this format, one per input id, with no commentary and no markdown fences:',
  '<item id="EXACT_ID">译文</item>',
  '',
  'Rules:',
  '1. Read all items in order as consecutive parts of one paper. Some items start or end mid-sentence because of PDF columns/pages; translate each item so it flows naturally with its neighbours. Never merge, split, omit, summarize, or explain items. Never add parenthetical notes of your own.',
  '2. Preserve exact numbers, statistics, p-values, confidence intervals, sample sizes, units, field IDs, drug/gene/sample names, abbreviations, URLs, code identifiers, citation author-year references, and inline markup such as <think>, <plan>, <execute>, <observation>, <summary>, <solution>. Do not translate text inside programming code or identifiers.',
  '3. Use established Chinese academic terminology consistently across the whole paper. Translate abbreviations as Chinese（ABBR） when helpful. Keep article titles, section headings, and captions concise and faithful.',
  '4. kind=title/heading/paragraph/caption: complete, natural translation. Keep existing paragraph/list punctuation structure.',
  '5. kind=table-cell: translate natural-language words only; keep numeric values, symbols, model IDs, field IDs, codes, and the ordering of enumerated items. Use spaces, not newlines, inside a table cell.',
  '6. kind=figure-text (selectable text in a figure): translate prose and explanatory labels; keep program code, variable names, URLs, numbers, axis ticks, and identifiers unchanged. Preserve line breaks that are present in the source.',
  '7. kind=figure-line (OCR text inside a raster figure): use the caption context and neighbouring lines to infer the intended phrase despite occasional OCR noise. Translate natural-language annotations/labels/comments concisely. If the line is programming code, a data row, a bare number/axis tick, or unintelligible garbage, return that line unchanged. Never invent content.',
  '8. Do not translate text that is already Chinese. Emit one item for every requested id, even if some translations equal the source.',
  '9. Some source items contain inline formatting tags <f b="1">, <f i="1">, <f c="#rrggbb">, <f u="URL">, or <f g="page" t="x,y"> around spans. Preserve every such tag and its attributes exactly inside your translated item, wrapping the corresponding translated phrase. Never translate attributes, invent tags, or drop tags. These <f> tags are part of the item text; the outer <item> output format is unchanged.'
].join('\n')

const LOCAL_SYSTEM_PROMPT = [
  '你是学术论文翻译，把输入的英文学术文本翻译成简体中文。',
  '',
  '规则：',
  '1. 忠实、完整翻译每个输入项；不概括、不遗漏、不合并不解释、不添加原文没有的内容。',
  '2. 保留数字、统计量、p 值、单位、缩写、基因/药物/样本名、引用编号和 URL；专名必要时写成“中文（English）”。',
  '3. 使用自然、严谨的中文学术表达；已经是中文的文字保持不变。',
  '4. 每个输入项必须对应且只对应一个输出项，id 原样保留：',
  '<item id="输入项ID">译文</item>',
  '5. 只输出这些 item，不要输出思考过程、说明或 Markdown 代码块。',
  '',
  '特殊类型：',
  '- kind="figure-text"：翻译可读的自然语言标签；代码、变量名、数字、轴刻度和标识符保持不变。',
  '- kind="figure-line"：图内 OCR 文本可能有噪声；只翻译有把握的自然语言，纯数字、代码、数据行或无法辨认的文字照抄原文，不要猜测。',
  '- kind="table-cell"：只翻译自然语言，数字、符号、代码和模型名保持不变，单元格内不要换行。',
].join('\n')

function buildUserPrompt(doc, batch, localFastMode = false) {
  if (localFastMode) {
    const parts = []
    parts.push(`论文题目（仅供参考）：${doc.title || ''}`)
    if (batch.kind === 'figure-line' || batch.kind === 'figure-text') {
      parts.push(`所在图：${batch.contextLabel || batch.figId || 'figure'}`)
      if (batch.caption) parts.push(`图注（仅供参考，不要翻译输出）：${batch.caption}`)
      parts.push('以下为图内文字，只翻译有把握的自然语言；代码、数字、坐标和无法辨认的内容保持原文。')
    } else if (batch.kind === 'table-cell') {
      parts.push(`所在表格：${batch.contextLabel || 'table'}`)
      if (batch.caption) parts.push(`表注（仅供参考，不要翻译输出）：${batch.caption}`)
      parts.push('以下为表格单元格，只翻译自然语言；数字、符号、代码和模型名保持不变。')
    } else {
      if (batch.contextBefore) parts.push(`上文参考（不要翻译输出）：${batch.contextBefore.slice(-300)}`)
      if (batch.contextAfter) parts.push(`下文参考（不要翻译输出）：${batch.contextAfter.slice(0, 300)}`)
      parts.push('请逐项翻译下面的内容，每个 id 只输出一个 <item>，不要合并或遗漏：')
    }
    parts.push('')
    for (const item of batch.items) {
      const attrs = [`id="${item.id}"`, `kind="${item.kind || 'paragraph'}"`]
      parts.push(`<item ${attrs.join(' ')}>${item.richMarkup || item.text}</item>`)
    }
    return parts.join('\n')
  }
  const parts = []
  parts.push(`Document context: ${doc.title}`)
  if (batch.kind === 'figure-line' || batch.kind === 'figure-text') {
    parts.push(`Target figure: ${batch.contextLabel || batch.figId || 'figure'}`)
    if (batch.caption) parts.push(`Figure caption (context only; do not output): ${batch.caption}`)
    parts.push('The following target items are figure-internal text. OCR may be imperfect; translate only confident natural-language annotations. Keep code and data unchanged.')
  } else if (batch.kind === 'table-cell') {
    parts.push(`Table context: ${batch.contextLabel || 'table'}`)
    if (batch.caption) parts.push(`Table caption (context only; do not output): ${batch.caption}`)
    parts.push('Translate only the natural-language table cells below. Keep codes, numeric values and model names intact.')
  } else {
    if (batch.contextBefore) parts.push(`Context immediately before (reference only; do not output): ${batch.contextBefore.slice(-300)}`)
    if (batch.contextAfter) parts.push(`Context immediately after (reference only; do not output): ${batch.contextAfter.slice(0, 300)}`)
    parts.push('Target items (translate each; output only the corresponding item tags):')
  }
  parts.push('')
  for (const item of batch.items) {
    const attrs = [`id="${item.id}"`, `kind="${item.kind || 'paragraph'}"`]
    // For formatted units, send the inline <f> markup in the same translation
    // request. The model translates and carries formatting once, instead of a
    // second full pass re-emitting the finished Chinese text just to add tags.
    parts.push(`<item ${attrs.join(' ')}>${item.richMarkup || item.text}</item>`)
  }
  return parts.join('\n')
}

const RICH_SYSTEM_PROMPT = [
  'You are a formatting-transfer editor. You NEVER retranslate, rewrite, condense, expand, or correct the supplied Chinese translation. Your only job is to insert inline formatting tags into it at the positions corresponding to the tags in the source.',
  '',
  'For each input unit you receive:',
  '- <source_markup>…</source_markup>: original English with inline tags of the form <f ...>…</f>.',
  '- <translation>…</translation>: the final plain Simplified Chinese translation of that same unit.',
  '',
  'Insert the same <f ...>…</f> tags into the translation:',
  '- Copy every tag and every attribute exactly (b="1" bold, i="1" italic, c="#rrggbb" original colour, u="URL" external hyperlink, g="page" t="x,y" internal citation link).',
  '- Wrap the corresponding translated Chinese phrase with the identical opening and closing tag. A tag may cover several words or a whole sentence. If one source span contains several tags, reproduce each tag around its corresponding part.',
  '- Keep every character of the supplied translation unchanged; the only permitted addition is the <f ...> and </f> tags. Whitespace outside words may be adjusted for clean tags.',
  '- Never translate or alter URLs, code identifiers, formulas, numbers, or citation author-year strings; when a tagged source fragment stays identical (an identifier or citation), wrap that same fragment in the translation.',
  '- Do not invent new tags, drop tags, merge tags, or move them to unrelated words.',
  '- A unit may contain code or OCR text; only transfer the formatting tags, never modify the code.',
  '',
  'Return ONLY one block per input unit, with no markdown fences and no commentary:',
  '<unit id="EXACT_ID">translation with <f ...>…</f> tags inserted</unit>'
].join('\n')

const LOCAL_RICH_SYSTEM_PROMPT = [
  '你是格式标签迁移器。只做一件事：把 <source_markup> 里的 <f ...>…</f> 标签复制到 <translation> 对应的中文位置上。',
  '',
  '严格规则：',
  '1. 禁止改写、增删、翻译或重排 <translation> 中的任何文字、数字或标点；只允许插入 <f ...> 和 </f> 标签。',
  '2. 原样复制每个标签及其全部属性（b、i、c、u、g、t 等）；不增加、删除、合并标签，不改变 URL 或跳转目标。',
  '3. 每个标签应包住译文中对应的那个词或短语；原文中整段被标签包住时，译文整段也用同一个标签包住。',
  '4. 不要翻译、解释或输出思考过程。',
  '5. 每个输入 unit 只输出一个结果，id 原样保留：',
  '<unit id="单元ID">已插入 <f ...>…</f> 标签的译文</unit>',
  '',
  '示例：',
  '<unit id="u1"><source_markup><f b="1">Methods</f> We studied ten patients.</source_markup><translation>方法 我们研究了十名患者。</translation></unit>',
  '应输出：',
  '<unit id="u1"><f b="1">方法</f> 我们研究了十名患者。</unit>',
].join('\n')

function parseRichUnits(raw, ids) {
  const found = new Map()
  const wanted = new Set(ids)
  const re = /<unit\b[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/unit>/gi
  let match
  while ((match = re.exec(String(raw || ''))) !== null) {
    const id = match[1].trim()
    if (!wanted.has(id)) continue
    found.set(id, match[2].trim())
  }
  return found
}

function richTagSignatures(markup) {
  const out = []
  const re = /<f\b([^>]*)>/gi
  let m
  while ((m = re.exec(String(markup || ''))) !== null) {
    const attrs = m[1]
    const get = (name) => {
      const hit = new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i').exec(attrs)
      return hit ? decodeXmlEntities(hit[1]) : ''
    }
    out.push(JSON.stringify([get('b'), get('i'), get('c').toLowerCase(), get('u'), get('g'), get('t').replace(/\s+/g, '')]))
  }
  return out.sort()
}

function richLinkSignatures(markup) {
  return richTagSignatures(markup).filter((sig) => {
    try {
      const a = JSON.parse(sig)
      return Boolean(a[3] || a[4])
    } catch { return false }
  })
}

function smallEditDistance(a, b, cutoff = 3) {
  const n = a.length
  const m = b.length
  if (Math.abs(n - m) > cutoff) return cutoff + 1
  let prev = Array.from({ length: m + 1 }, (_, j) => j)
  for (let i = 1; i <= n; i++) {
    const cur = [i]
    let rowMin = i
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
      cur.push(v)
      if (v < rowMin) rowMin = v
    }
    if (rowMin > cutoff) return cutoff + 1
    prev = cur
  }
  return prev[m]
}

export function validateRichMarkup(markup, plainTranslation, sourceMarkup = '', strict = false) {
  if (typeof markup !== 'string' || !markup.trim() || !plainTranslation) return false
  let depth = 0
  const tagRe = /<f\b[^>]*>|<\/f>/g
  let m
  while ((m = tagRe.exec(markup)) !== null) {
    if (m[0].startsWith('</')) {
      depth -= 1
      if (depth < 0) return false
    } else {
      if (!/\b(?:b|i|c|u|g)\s*=/.test(m[0])) return false
      depth += 1
    }
  }
  if (depth !== 0) return false
  if (strict && sourceMarkup) {
    // A "successful" local recovery must actually insert at least one tag when
    // the source had formatting; otherwise the plain text would be reported as
    // recovered without restoring any bold/color/link.
    const sourceTags = (sourceMarkup.match(/<f\b/gi) || []).length
    const actualTags = (markup.match(/<f\b/gi) || []).length
    if (sourceTags > 0 && actualTags === 0) return false
  }
  if (sourceMarkup) {
    // Hyperlink targets are strict: every original citation/URL link and its
    // destination must be present exactly. Purely visual tags are allowed to
    // merge/split during model output; otherwise one merged bold span would
    // discard ALL inline formatting in the paragraph.
    // A citation name and its year may use two separate annotation rects with
    // the same destination. Requiring the destination set (not every split
    // rectangle) keeps clickable citations robust when a model merges/omits a
    // duplicate on one half of the same reference highlight.
    const expectedLinks = [...new Set(richLinkSignatures(sourceMarkup))].sort()
    const actualLinks = [...new Set(richLinkSignatures(markup))].sort()
    if (expectedLinks.length !== actualLinks.length || expectedLinks.some((v, i) => v !== actualLinks[i])) return false
  }
  const stripped = decodeXmlEntities(markup.replace(/<\/?f\b[^>]*>/g, '')).replace(/\s+/g, '')
  const plain = String(plainTranslation).replace(/\s+/g, '')
  if (stripped === plain) return true
  if (strict) return false
  // The editor model occasionally changes one conjunction or punctuation mark.
  // Accept tiny edits (<= 1% and never more than 2 characters) when formatting
  // and all link targets are otherwise intact.
  const allowed = Math.min(2, Math.max(1, Math.floor(Math.max(stripped.length, plain.length) * 0.01)))
  return smallEditDistance(stripped, plain, allowed) <= allowed
}

function richCandidateItems(doc, translations) {
  return (doc.textUnits || [])
    .filter(u => !['heading', 'title', 'reference', 'frontmatter', 'static'].includes(u.role))
    .filter(u => !isPageNumberUnit(u))
    .filter(u => typeof u.richMarkup === 'string' && /<f\b/.test(u.richMarkup))
    .map(u => {
      const translation = String(translations[u.id] || u.text || '').trim()
      return { id: u.id, source: u.richMarkup, translation, text: u.richMarkup + '\n' + translation, role: u.role }
    })
    .filter(u => u.translation)
}

export function buildRichBatches(doc, translations, localFastMode = false) {
  const limits = batchLimitsFor(localFastMode).rich
  const candidates = richCandidateItems(doc, translations)
  if (!localFastMode) return batchesFor(candidates, limits[0], limits[1])
  // 1200 chars is the multi-item batch budget.  A longer single unit may run
  // alone (up to the 4000-char single-item safety ceiling); only units above
  // that ceiling stay plain.  Short units are packed independently so long
  // units do not fragment their multi-item batches.
  const eligible = candidates.filter(u => u.text.length <= LOCAL_RICH_SINGLE_ITEM_MAX_CHARS)
  const shortItems = eligible.filter(u => u.text.length <= limits[0])
  const longItems = eligible.filter(u => u.text.length > limits[0])
  return [...batchesFor(shortItems, limits[0], limits[1]), ...longItems.map(item => [item])]
}

/** Local rich units too large for the tiny prompt budget (kept plain). */
export function localOversizedRichUnits(doc, translations) {
  return richCandidateItems(doc, translations)
    .filter(u => u.text.length > LOCAL_RICH_SINGLE_ITEM_MAX_CHARS)
    .map(u => u.id)
}

export class ModelClient {
  constructor({ ctx, provider, model, mode, baseURL, apiKey, apiProtocol, signal, reasoningEffort, cachePrefix = '', cacheKey = '', sessionId = '', onUsage = null, onEvent = null }) {
    this.ctx = ctx
    this.provider = provider
    this.model = model
    this.mode = mode
    this.baseURL = baseURL
    this.apiKey = apiKey
    this.apiProtocol = apiProtocol === 'responses' ? 'responses' : 'chat'
    this.signal = signal
    this.reasoningEffort = reasoningEffort
    this.cachePrefix = cachePrefix
    this.cacheKey = cacheKey
    this.sessionId = sessionId
    this.onUsage = onUsage
    this.onEvent = typeof onEvent === 'function' ? onEvent : null
  }

  emitUsage(usage) {
    if (!usage || typeof this.onUsage !== 'function') return
    try { this.onUsage(usage) } catch { /* usage telemetry must never break a translation */ }
  }

  emitEvent(action, message, details) {
    if (typeof this.onEvent !== 'function') return
    try { this.onEvent({ action, message, details }) } catch { /* diagnostics must never break a model request */ }
  }

  fullSystem(system) {
    return this.cachePrefix ? `${this.cachePrefix}\n\n${system}` : system
  }

  async call(system, user, maxTokens) {
    if (this.signal?.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
    const fullSystem = this.fullSystem(system)
    const startedAt = Date.now()
    const request = {
      mode: this.mode,
      protocol: this.mode === 'api' ? this.apiProtocol : 'dsh',
      provider: this.provider || '',
      model: this.model || '',
      maxTokens: Number(maxTokens) || 0,
    }
    this.emitEvent('model_request_start', '模型请求开始', request)
    try {
      const result = await this.callOnce(fullSystem, user, maxTokens)
      this.emitEvent('model_request_end', '模型请求完成', {
        ...request,
        durationMs: Date.now() - startedAt,
        outputChars: typeof result.content === 'string' ? result.content.length : 0,
        hasOutput: Boolean(typeof result.content === 'string' && result.content.trim()),
        finishReason: String(result.finishReason || ''),
      })
      return result.content
    } catch (error) {
      this.emitEvent('model_request_fail', '模型请求失败', {
        ...request,
        durationMs: Date.now() - startedAt,
        error: String(error?.message || error),
      })
      throw error
    }
  }

  async callOnce(fullSystem, user, maxTokens) {
    if (this.mode === 'api') {
      return this.apiProtocol === 'responses'
        ? await this.callExternalResponses(fullSystem, user, maxTokens)
        : await this.callExternalChat(fullSystem, user, maxTokens)
    }
    const llm = this.ctx.get('llm')
    if (!llm || typeof llm.stream !== 'function') throw new Error('DSH 模型服务当前不可用')
    let raw = ''
    let finish = null
    let usage = null
    const options = {
      provider: this.provider,
      model: this.model,
      system: fullSystem,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens,
      signal: this.signal,
    }
    if (this.reasoningEffort) options.reasoningEffort = this.reasoningEffort
    // DSH's pi-ai adapter maps this to prompt_cache_key on OpenAI Responses,
    // enabling provider-side prompt-cache routing. Without it, one-shot
    // plugin calls share no cache identity and commonly report 0 cache hits.
    if (this.sessionId) options.sessionId = String(this.sessionId)
    try {
      for await (const chunk of llm.stream(options)) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        else if (chunk.type === 'finish') finish = chunk.reason
        else if (chunk.type === 'usage' && chunk.usage) usage = chunk.usage
      }
    } catch (error) {
      if (this.signal?.aborted || error?.name === 'AbortError') throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
      throw new Error(`模型请求失败：${error?.message || String(error)}`)
    }
    if (usage) {
      this.emitUsage({
        inputTokens: Number(usage.inputTokens || 0),
        outputTokens: Number(usage.outputTokens || 0),
        cacheReadTokens: Number(usage.cacheReadTokens || 0),
        cacheWriteTokens: Number(usage.cacheWriteTokens || 0),
        reasoningTokens: Number(usage.reasoningTokens || 0),
      })
    }
    if (finish?.kind === 'aborted' || finish?.kind === 'error') {
      throw new Error(`模型 ${this.provider}/${this.model} 返回失败：${finish.failure?.message || finish.kind}`)
    }
    if (!raw.trim()) throw new Error(`模型 ${this.provider}/${this.model} 返回了空文本`)
    return { content: raw, finishReason: finish?.kind || '' }
  }

  async requestJson(endpoint, headers, body) {
    let lastError = null
    for (let attempt = 0; attempt < 3; attempt++) {
      if (this.signal?.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
      const signals = [AbortSignal.timeout(240000)]
      if (this.signal) signals.push(this.signal)
      let res
      try {
        res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.any(signals) })
      } catch (error) {
        if (this.signal?.aborted || error?.name === 'AbortError') throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
        lastError = error
        if (attempt < 2) { await new Promise(r => setTimeout(r, 1200 * (attempt + 1))); continue }
        throw new Error(`外部 API 请求失败：${error?.message || String(error)}`)
      }
      const text = await res.text()
      let payload = null
      try { payload = JSON.parse(text) } catch { payload = null }
      if (res.ok) return { ok: true, status: res.status, payload, text }
      lastError = new Error(`外部 API 返回 HTTP ${res.status}：${payload?.error?.message || payload?.message || text.slice(0, 400)}`)
      if ([429, 500, 502, 503, 504].includes(res.status) && attempt < 2) {
        const retryAfter = Number(res.headers.get('retry-after'))
        const wait = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(20000, retryAfter * 1000) : 1500 * Math.pow(2, attempt)
        await new Promise(r => setTimeout(r, wait))
        continue
      }
      return { ok: false, status: res.status, payload, text, error: lastError }
    }
    throw lastError || new Error('外部 API 请求失败')
  }

  async callExternalChat(system, user, maxTokens) {
    let base = String(this.baseURL || '').trim().replace(/\/+$/, '')
    if (!base) throw new Error('外部 API 需要填写 Base URL（例如 https://api.deepseek.com/v1）')
    const endpoint = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`
    const key = this.apiKey || process.env.PDF_TRANSLATOR_API_KEY || ''
    const headers = { 'content-type': 'application/json' }
    if (key) headers.authorization = `Bearer ${key}`
    const body = {
      model: this.model,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      temperature: 0.2,
      max_tokens: maxTokens,
      stream: false,
    }
    // Ollama's OpenAI-compatible endpoint ignores top-level `think: false`;
    // it disables Qwen3.5 thinking with `reasoning_effort: "none"`.
    if (this.reasoningEffort === 'off') body.reasoning_effort = 'none'
    let result = await this.requestJson(endpoint, headers, body)
    // Keep older/non-reasoning providers working when they reject this field.
    if (!result.ok && body.reasoning_effort && [400, 422].includes(result.status)) {
      const { reasoning_effort: _ignored, ...fallbackBody } = body
      result = await this.requestJson(endpoint, headers, fallbackBody)
    }
    if (!result.ok) throw result.error
    const payload = result.payload
    if (!payload) throw new Error('外部 API 返回了非 JSON 响应')
    const msg = payload.choices?.[0]?.message
    let content = msg?.content
    if (Array.isArray(content)) content = content.map(x => typeof x === 'string' ? x : (x?.text || '')).join('')
    if (typeof content !== 'string' || !content.trim()) {
      const fin = payload.choices?.[0]?.finish_reason
      if (fin === 'length') throw new Error('外部 API 输出被长度限制截断，请减少批量大小或换用更长输出模型')
      throw new Error('外部 API 返回了空文本')
    }
    const u = payload.usage || {}
    const prompt = Number(u.prompt_tokens || 0)
    const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0)
    const uncached = u.prompt_cache_miss_tokens != null ? Number(u.prompt_cache_miss_tokens) : Math.max(0, prompt - cached)
    if (prompt || u.completion_tokens) {
      this.emitUsage({
        inputTokens: uncached,
        outputTokens: Number(u.completion_tokens || 0),
        cacheReadTokens: cached,
        cacheWriteTokens: Number(u.prompt_cache_write_tokens || 0),
        reasoningTokens: Number(u.completion_tokens_details?.reasoning_tokens || 0),
      })
    }
    return { content, finishReason: String(payload.choices?.[0]?.finish_reason || '') }
  }

  async callExternalResponses(system, user, maxTokens) {
    let base = String(this.baseURL || '').trim().replace(/\/+$/, '')
    if (!base) throw new Error('外部 API 需要填写 Base URL（例如 https://api.openai.com/v1）')
    const endpoint = /\/responses$/i.test(base) ? base : `${base}/responses`
    const key = this.apiKey || process.env.PDF_TRANSLATOR_API_KEY || ''
    const headers = { 'content-type': 'application/json' }
    if (key) headers.authorization = `Bearer ${key}`
    const baseBody = {
      model: this.model,
      instructions: system,
      input: [{ role: 'user', content: [{ type: 'input_text', text: user }] }],
      max_output_tokens: maxTokens,
      store: false,
    }
    // Prefer a large stable cached prefix and a stable routing key. Some
    // OpenAI-compatible gateways reject optional fields, so retry without
    // reasoning/prompt_cache_key on 400/422 instead of failing the task.
    const effort = this.reasoningEffort || 'low'
    const withExtras = { ...baseBody }
    if (effort !== 'off') withExtras.reasoning = { effort }
    if (this.cacheKey) withExtras.prompt_cache_key = this.cacheKey
    const variants = [withExtras]
    if (withExtras.reasoning) variants.push({ ...withExtras, reasoning: undefined })
    if (this.cacheKey) variants.push({ ...baseBody })
    let result = null
    let lastFailure = null
    for (const variant of variants) {
      const body = {}
      for (const [k, v] of Object.entries(variant)) if (v !== undefined) body[k] = v
      result = await this.requestJson(endpoint, headers, body)
      if (result.ok) break
      lastFailure = result
      if (![400, 404, 422].includes(result.status)) break
    }
    if (!result?.ok) throw (lastFailure?.error || new Error('外部 Responses API 请求失败'))
    const payload = result.payload
    if (!payload) throw new Error('外部 Responses API 返回了非 JSON 响应')
    let content = typeof payload.output_text === 'string' ? payload.output_text : ''
    if (!content) {
      for (const item of payload.output || []) {
        if (!item || item.type !== 'message' || !Array.isArray(item.content)) continue
        for (const part of item.content) {
          if (part && typeof part.text === 'string') content += part.text
        }
      }
    }
    if (!content.trim()) {
      if (payload.status === 'incomplete' && payload.incomplete_details?.reason === 'max_output_tokens') {
        throw new Error('外部 Responses API 输出被 max_output_tokens 截断，请减少批量大小或换用更长输出模型')
      }
      throw new Error('外部 Responses API 返回了空文本')
    }
    const u = payload.usage || {}
    const totalInput = Number(u.input_tokens || 0)
    const cached = Number(u.input_tokens_details?.cached_tokens || 0)
    if (totalInput || u.output_tokens) {
      this.emitUsage({
        inputTokens: Math.max(0, totalInput - cached),
        outputTokens: Number(u.output_tokens || 0),
        cacheReadTokens: cached,
        cacheWriteTokens: Number(u.input_tokens_details?.cache_creation_tokens || 0),
        reasoningTokens: Number(u.output_tokens_details?.reasoning_tokens || 0),
      })
    }
    const finishReason = payload.status === 'incomplete'
      ? `incomplete:${payload.incomplete_details?.reason || ''}`
      : String(payload.status || '')
    return { content, finishReason }
  }
}

/** A stable per-document prefix (> provider's usual 1024-token cache floor).
 * It is placed at the very start of every system prompt for both the main
 * translation pass and the formatting pass, so only the short task suffix and
 * user batch differ between requests. */
export function buildDocumentCachePrefix(doc, maxChars = DEFAULT_CACHE_PREFIX_CHARS) {
  const parts = []
  let used = 0
  for (const u of doc.textUnits || []) {
    const text = String(u.text || '').trim()
    if (!text) continue
    const piece = text + '\n'
    if (used + piece.length > maxChars) {
      const remaining = maxChars - used
      if (remaining > 200) parts.push(piece.slice(0, remaining))
      break
    }
    parts.push(piece)
    used += piece.length
  }
  return [
    '=== STABLE DOCUMENT CONTEXT (identical for every request in this job; reference only) ===',
    `Title: ${doc.title || ''}`,
    parts.join('').trim(),
    '=== END STABLE DOCUMENT CONTEXT ===',
  ].join('\n')
}

const batchSentText = (item) => String(item?.richMarkup || item?.text || '')

export function batchesFor(items, maxChars, maxItems) {
  const out = []
  let current = []
  let chars = 0
  const flush = () => {
    if (!current.length) return
    // Prefer ending a batch at a sentence boundary when one exists in the
    // latter half of the accumulated items. This keeps cross-column fragments
    // together as often as possible.
    let splitAt = current.length
    if (chars > maxChars && current.length > 2) {
      for (let i = current.length - 1; i >= Math.ceil(current.length * 0.4); i--) {
        const t = String(current[i].text || '').trim()
        if (/[.!?。！？:：]["')\]]?$/.test(t) || ['heading', 'caption', 'title'].includes(current[i].role)) {
          splitAt = i + 1
          break
        }
      }
    }
    out.push(current.slice(0, splitAt))
    current = current.slice(splitAt)
    chars = current.reduce((n, x) => n + batchSentText(x).length, 0)
  }
  for (const item of items) {
    const len = batchSentText(item).length
    if (current.length && (current.length >= maxItems || chars + len > maxChars)) flush()
    current.push(item)
    chars += len
    if (chars >= maxChars * 1.15 || current.length >= maxItems + 4) flush()
  }
  flush()
  return out.filter(b => b.length)
}

export function buildBatches(doc, localFastMode = false) {
  const limits = batchLimitsFor(localFastMode)
  const batches = []
  const textUnits = (doc.textUnits || []).filter(u => u.translate !== false && String(u.text || '').trim() && !isPageNumberUnit(u))
  const flat = textUnits.filter(u => u.kind !== 'figure-text').map(u => ({
    id: u.id, text: u.text, kind: u.kind || 'paragraph', role: u.role,
    richMarkup: localFastMode ? '' : (u.richMarkup || ''),
  }))
  const chunks = batchesFor(flat, limits.text[0], limits.text[1])
  for (const chunk of chunks) {
    const firstIdx = flat.findIndex(x => x.id === chunk[0].id)
    const lastIdx = flat.findIndex(x => x.id === chunk[chunk.length - 1].id)
    batches.push({
      kind: 'text',
      items: chunk,
      contextBefore: firstIdx > 0 ? flat[firstIdx - 1].text : '',
      contextAfter: lastIdx >= 0 && lastIdx + 1 < flat.length ? flat[lastIdx + 1].text : '',
      description: `正文 ${chunk[0].id}–${chunk[chunk.length - 1].id}`,
    })
  }
  // Tables: one table per context; small batches preserve long Items cells.
  for (const tb of doc.tables || []) {
    const capEl = (doc.elements || []).find(e => e.id === tb.captionId)
    const caption = capEl?.text || tb.captionText || ''
    const cells = []
    tb.rows.forEach((row, ri) => row.forEach((cell, ci) => {
      const text = collapse(cell)
      if (!text || !/[A-Za-z]{2,}/.test(text)) return
      // Do not waste a model call on opaque model IDs / pure codes.
      if (/^(?:gpt-[\w.\-]+|BFS-LLM|Embedded(?:-based)?|None|null|NaN)$/i.test(text)) return
      cells.push({ id: `${tb.id}:${ri}:${ci}`, text, kind: 'table-cell', role: 'table-cell' })
    }))
    for (const chunk of batchesFor(cells, limits.table[0], limits.table[1])) {
      batches.push({ kind: 'table-cell', items: chunk, contextLabel: tb.label || tb.id, caption, description: `${tb.label || tb.id} 表格` })
    }
  }
  // Selectable vector text inside figures, grouped with its caption context.
  for (const fig of doc.figures || []) {
    const capEl = (doc.elements || []).find(e => e.id === fig.captionId)
    const caption = capEl?.text || ''
    const units = textUnits.filter(u => u.kind === 'figure-text' && u.figId === fig.id)
      .map(u => ({ id: u.id, text: u.text, kind: 'figure-text', role: 'figure-text', richMarkup: localFastMode ? '' : (u.richMarkup || '') }))
    for (const chunk of batchesFor(units, limits.figureText[0], limits.figureText[1])) {
      batches.push({ kind: 'figure-text', items: chunk, figId: fig.id, contextLabel: fig.label || fig.id, caption, description: `${fig.label || fig.id} 图内矢量文字` })
    }
  }
  // OCR lines grouped per figure.
  for (const fig of doc.figures || []) {
    const capEl = (doc.elements || []).find(e => e.id === fig.captionId)
    const caption = capEl?.text || ''
    const lines = []
    for (const ln of fig.ocrLines || []) {
      const text = collapse(ln.text)
      if (text.length < 3 || !/[A-Za-z]{2,}/.test(text)) continue
      if (Number(ln.pixelHeight || 0) < 7.5) continue
      lines.push({ id: ln.id, text, kind: 'figure-line', role: 'figure-line' })
    }
    for (const chunk of batchesFor(lines, limits.figureLine[0], limits.figureLine[1])) {
      batches.push({ kind: 'figure-line', items: chunk, figId: fig.id, contextLabel: fig.label || fig.id, caption, description: `${fig.label || fig.id} 图内文字` })
    }
  }
  return batches
}

function planTableRedrawWarnings(doc, trans) {
  const warnings = []
  for (const u of doc.textUnits || []) {
    if (!String(trans[u.id] || '').trim()) warnings.push(`缺少译文：${u.id}`)
  }
  return warnings
}

export function apply(ctx, pluginConfig = {}) {
  const dataDir = dataHome()
  const uploadDir = join(dataDir, 'uploads')
  const jobsDir = join(dataDir, 'jobs')
  const settingsPath = join(dataDir, 'settings.json')
  const cacheRootsPath = join(dataDir, 'cache-roots.json')
  mkdirSync(uploadDir, { recursive: true })
  mkdirSync(jobsDir, { recursive: true })
  let settings = { ...DEFAULT_SETTINGS, ...(readJson(settingsPath, {}) || {}) }
  let externalApiKey = ''
  const jobs = new Map()
  let activeJobId = null
  let providerCache = null
  let providerCacheAt = 0

  const getService = (name) => {
    try {
      const get = ctx.get
      return typeof get === 'function' ? get.call(ctx, name) : undefined
    } catch {
      return undefined
    }
  }

  function directoryPickerCapability() {
    try {
      const capability = getService('directoryPicker')?.capability?.()
      return capability && typeof capability === 'object' && typeof capability.kind === 'string' ? capability : null
    } catch {
      return null
    }
  }

  function saveSettings() {
    writeJson(settingsPath, {
      engine: settings.engine,
      dshProvider: settings.dshProvider,
      dshModel: settings.dshModel,
      apiBase: settings.apiBase,
      apiModel: settings.apiModel,
      apiProtocol: settings.apiProtocol === 'responses' ? 'responses' : 'chat',
      concurrency: clampInt(settings.concurrency, 1, 8, 3),
      reasoningPreference: String(settings.reasoningPreference || 'auto'),
      outputDir: settings.outputDir,
    })
  }

  function loadCacheRoots() {
    const raw = readJson(cacheRootsPath, null)
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.roots) ? raw.roots : [])
    const roots = []
    for (const entry of list) {
      const root = normalizeOutputRoot(entry)
      if (root && !roots.some((item) => sameFsPath(item, root))) roots.push(root)
    }
    return roots
  }

  function rememberCacheRoot(rootRaw) {
    try {
      const root = normalizeOutputRoot(rootRaw)
      if (!root) return
      const roots = loadCacheRoots().filter((item) => {
        try {
          const st = lstatSync(item)
          return st.isDirectory() && !st.isSymbolicLink()
        } catch {
          return false
        }
      })
      if (!roots.some((item) => sameFsPath(item, root))) roots.push(root)
      if (roots.length > MAX_CACHE_ROOTS) roots.splice(0, roots.length - MAX_CACHE_ROOTS)
      writeJson(cacheRootsPath, { version: 1, roots })
    } catch {
      /* cache-root registry is best effort and must never break a job */
    }
  }

  function activeJobForCleanup() {
    if (activeJobId) {
      const active = jobs.get(activeJobId)
      if (!active || ['queued', 'running', 'cancelling'].includes(active.status)) return active || { id: activeJobId, status: 'running' }
    }
    for (const job of jobs.values()) {
      if (['queued', 'running', 'cancelling'].includes(job.status)) return job
    }
    return null
  }

  function newCleanupSummary() {
    return {
      removedFiles: 0,
      removedDirs: 0,
      freedBytes: 0,
      uploadsRemoved: 0,
      jobDirsRemoved: 0,
      workDirsRemoved: 0,
      uploadRemoved: false,
      skipped: [],
      errors: [],
      cleanedAt: Date.now(),
    }
  }

  function removeWorkCacheDir(workDir, summary, label) {
    if (basename(workDir) !== '.work') {
      summary.skipped.push(`${label}: 目标不是 .work 目录，未清理`)
      return false
    }
    if (!isPluginWorkDir(workDir)) {
      summary.skipped.push(`${label}: .work 缺少插件产物标记或不是普通目录，未清理`)
      return false
    }
    const stats = measureTree(workDir)
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch (error) {
      summary.errors.push(`${label}: 删除 .work 失败（${error?.code || error?.message || error}）`)
      return false
    }
    summary.removedFiles += stats.files
    summary.removedDirs += stats.dirs
    summary.freedBytes += stats.bytes
    summary.workDirsRemoved += 1
    return true
  }

  function removeUploadedFile(absPath, summary, label) {
    if (!pathWithin(uploadDir, absPath) || sameFsPath(uploadDir, absPath)) {
      summary.skipped.push(`${label}: 不在插件 uploads 目录内，未删除`)
      return false
    }
    let st
    try {
      st = lstatSync(absPath)
    } catch {
      summary.skipped.push(`${label}: 文件不存在`)
      return false
    }
    if (!st.isFile()) {
      summary.skipped.push(`${label}: 不是普通文件，未删除`)
      return false
    }
    try {
      rmSync(absPath, { force: true })
    } catch (error) {
      summary.errors.push(`${label}: 删除失败（${error?.code || error?.message || error}）`)
      return false
    }
    summary.removedFiles += 1
    summary.freedBytes += st.size
    summary.uploadsRemoved += 1
    return true
  }

  function clearCurrentCache(job) {
    const summary = newCleanupSummary()
    const pdfPath = String(job.pdfPath || '').trim()
    if (pdfPath) {
      const absPdf = resolve(pdfPath)
      if (pathWithin(uploadDir, absPdf) && !sameFsPath(uploadDir, absPdf)) {
        summary.uploadRemoved = removeUploadedFile(absPdf, summary, '本次任务上传的 PDF 副本')
      } else {
        summary.skipped.push('任务 PDF 为原始路径（不在插件 uploads 内），未删除原始 PDF')
      }
    }
    if (!job.outDir) {
      summary.skipped.push('任务尚未建立输出目录，没有 .work 缓存可清理')
      return summary
    }
    const outDir = resolve(job.outDir)
    const outRoot = job.outRoot ? resolve(job.outRoot) : ''
    if (!outRoot || !pathWithin(outRoot, outDir)) {
      summary.errors.push('输出目录不在任务输出根目录内，拒绝清理 .work')
      return summary
    }
    const workDir = join(outDir, '.work')
    if (!existsSync(workDir)) {
      summary.skipped.push('任务输出目录中没有 .work 缓存')
      return summary
    }
    removeWorkCacheDir(workDir, summary, `任务 ${job.id}`)
    return summary
  }

  function clearAllUploads(summary) {
    let entries = []
    try {
      entries = readdirSync(uploadDir, { withFileTypes: true })
    } catch (error) {
      if (existsSync(uploadDir)) summary.errors.push(`读取 uploads 目录失败（${error?.code || error?.message || error}）`)
      return
    }
    for (const entry of entries) {
      const absPath = join(uploadDir, entry.name)
      if (!/\.pdf$/i.test(entry.name)) {
        summary.skipped.push(`uploads 中非 PDF 文件保留：${entry.name}`)
        continue
      }
      if (!pathWithin(uploadDir, absPath) || sameFsPath(uploadDir, absPath)) {
        summary.errors.push(`拒绝清理 uploads 之外的路径：${absPath}`)
        continue
      }
      removeUploadedFile(absPath, summary, `uploads/${entry.name}`)
    }
  }

  function clearAllJobDirs(summary) {
    let entries = []
    try {
      entries = readdirSync(jobsDir, { withFileTypes: true })
    } catch (error) {
      if (existsSync(jobsDir)) summary.errors.push(`读取 jobs 目录失败（${error?.code || error?.message || error}）`)
      return
    }
    for (const entry of entries) {
      const absPath = join(jobsDir, entry.name)
      if (!pathWithin(jobsDir, absPath) || sameFsPath(jobsDir, absPath)) {
        summary.errors.push(`拒绝清理 jobs 之外的路径：${absPath}`)
        continue
      }
      const stats = measureTree(absPath)
      try {
        rmSync(absPath, { recursive: true, force: true })
      } catch (error) {
        summary.errors.push(`清理任务目录失败（${entry.name}）：${error?.code || error?.message || error}`)
        continue
      }
      summary.removedFiles += stats.files
      summary.removedDirs += stats.dirs
      summary.freedBytes += stats.bytes
      summary.jobDirsRemoved += 1
    }
  }

  function clearAllOutputWorkDirs(summary) {
    const roots = []
    const addRoot = (raw) => {
      const root = normalizeOutputRoot(raw)
      if (!root) {
        if (String(raw ?? '').trim()) summary.skipped.push(`忽略无效输出根：${String(raw).trim()}`)
        return
      }
      if (!roots.some((item) => sameFsPath(item, root))) roots.push(root)
    }
    for (const root of loadCacheRoots()) addRoot(root)
    addRoot(settings.outputDir)
    for (const job of jobs.values()) if (job.outRoot) addRoot(job.outRoot)
    for (const root of roots) {
      if (!existsSync(root)) continue
      let st
      try { st = lstatSync(root) } catch { continue }
      if (!st.isDirectory() || st.isSymbolicLink()) {
        summary.skipped.push(`输出根不是普通目录，跳过：${root}`)
        continue
      }
      let entries = []
      try {
        entries = readdirSync(root, { withFileTypes: true })
      } catch (error) {
        summary.errors.push(`读取输出根失败（${root}）：${error?.code || error?.message || error}`)
        continue
      }
      // Task output folders may be nested one or more levels below a known
      // root (for example `<output>/翻译成品/<paper>/.work`). Walk the known
      // root recursively, but never follow symlinks or descend into .work.
      const walk = (dir, depth) => {
        if (depth > 6) return
        let entries = []
        try {
          entries = readdirSync(dir, { withFileTypes: true })
        } catch (error) {
          summary.errors.push(`读取输出目录失败（${dir}）：${error?.code || error?.message || error}`)
          return
        }
        for (const entry of entries) {
          if (entry.isSymbolicLink()) continue
          if (entry.name === '.work') {
            if (entry.isDirectory()) {
              const workDir = join(dir, '.work')
              if (pathWithin(root, workDir) && !sameFsPath(root, workDir)) {
                removeWorkCacheDir(workDir, summary, `输出 ${dir}`)
              }
            }
            continue
          }
          if (!entry.isDirectory()) continue
          const child = join(dir, entry.name)
          if (!pathWithin(root, child) || sameFsPath(root, child)) continue
          walk(child, depth + 1)
        }
      }
      walk(root, 0)
    }
  }

  function clearAllCaches() {
    const summary = newCleanupSummary()
    try { clearAllOutputWorkDirs(summary) } catch (error) { summary.errors.push(`清理输出目录 .work 失败：${error?.message || error}`) }
    try { clearAllUploads(summary) } catch (error) { summary.errors.push(`清理 uploads 失败：${error?.message || error}`) }
    try { clearAllJobDirs(summary) } catch (error) { summary.errors.push(`清理 jobs 失败：${error?.message || error}`) }
    // A successful clear-all should not leave a growing historical root list.
    // Keep only the current output root and any root with a deletion error so a
    // failed cache can be retried later.
    try {
      const keep = []
      const current = normalizeOutputRoot(settings.outputDir)
      if (current) keep.push(current)
      for (const root of loadCacheRoots()) {
        if (summary.errors.some((message) => String(message).includes(root)) && !keep.some((item) => sameFsPath(item, root))) {
          keep.push(root)
        }
      }
      writeJson(cacheRootsPath, { version: 1, roots: keep.slice(-MAX_CACHE_ROOTS) })
    } catch {
      /* registry compaction is best effort and never changes cleanup results */
    }
    return summary
  }

  function currentSessionModel(sessionId) {
    const sessions = getService('sessions')
    const session = sessionId ? sessions?.get(sessionId) : undefined
    let cfg = null
    try { cfg = session?.requestHeader?.()?.config || null } catch { /* ignore */ }
    if (!cfg) {
      try {
        const selection = getService('agentDefaultModel')?.currentSelection?.()
        cfg = selection?.config || selection
      } catch { /* ignore */ }
    }
    if (!cfg?.provider || !cfg?.model) return null
    return {
      provider: String(cfg.provider),
      model: String(cfg.model),
      reasoningEffort: cfg.reasoningEffort || undefined,
    }
  }

  async function modelLabel(provider, model) {
    try {
      const list = await getService('llm')?.listModels?.(provider)
      const hit = Array.isArray(list) ? list.find(m => m.id === model) : null
      return hit?.name || `${provider} / ${model}`
    } catch {
      return `${provider} / ${model}`
    }
  }

  async function resolveReasoningEffort(provider, model, preference = 'auto', conversationEffort = '') {
    try {
      const info = await getService('llm')?.resolveModelInfo?.(provider, model)
      const ids = (Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []).map(e => String(e?.id || '')).filter(Boolean)
      if (!ids.length) return undefined
      const lower = ids.map(s => s.toLowerCase())
      const find = (...names) => {
        for (const n of names) {
          const i = lower.indexOf(n)
          if (i >= 0) return ids[i]
        }
        return undefined
      }
      if (preference === 'conversation') {
        const wanted = String(conversationEffort || '').toLowerCase()
        const i = lower.indexOf(wanted)
        if (i >= 0) return ids[i]
        return find('low', 'medium', 'minimal', 'off', 'high') || ids[0]
      }
      if (preference === 'auto') {
        // "auto" is a quality/speed balance for translation: low is enough
        // for most academic prose; models without low fall back gracefully.
        return find('low', 'medium', 'minimal', 'off', 'high') || ids[0]
      }
      const wanted = String(preference || '').toLowerCase()
      const exact = lower.indexOf(wanted)
      if (exact >= 0) return ids[exact]
      const rank = { off: 0, none: 0, minimal: 1, low: 2, medium: 3, high: 4, max: 5 }
      const target = rank[wanted]
      if (target === undefined) return find('low', 'medium', 'off', 'minimal', 'high') || ids[0]
      // Pick the supported level closest to the requested one; ties prefer
      // the lower effort (faster, cheaper).
      let best = ids[0]
      let bestDist = Infinity
      for (const id of ids) {
        const r = rank[id.toLowerCase()] ?? 2
        const d = Math.abs(r - target)
        if (d < bestDist) { best = id; bestDist = d }
      }
      return best
    } catch {
      /* provider may not expose reasoning metadata */
      return undefined
    }
  }

  function defaultOutputRoot(sessionId) {
    const sessions = getService('sessions')
    const session = sessionId ? sessions?.get(sessionId) : undefined
    let cwd = ''
    try { cwd = getService('workingDirectory')?.get?.(session) || session?.header?.cwd || '' } catch { /* ignore */ }
    if (!cwd) cwd = process.cwd()
    return join(cwd, '文献翻译输出')
  }

  async function listProviders() {
    const now = Date.now()
    if (providerCache && now - providerCacheAt < 60000) return providerCache
    const llm = getService('llm')
    if (!llm) return []
    const providers = (llm.listProviders?.() || []).map(p => ({ id: p.id, name: p.name || p.id, models: [] }))
    await Promise.all(providers.map(async (p) => {
      try {
        const models = await llm.listModels(p.id)
        p.models = (models || []).map(m => ({ id: m.id, name: m.name || m.id }))
      } catch { p.models = [] }
    }))
    providerCache = providers
    providerCacheAt = now
    return providers
  }

  async function modelClientFor(body, sessionId, signal, onEvent = null) {
    const mode = ['session', 'dsh', 'api'].includes(body.engine) ? body.engine : 'session'
    const preference = String(body.reasoningPreference || settings.reasoningPreference || 'auto').toLowerCase()
    if (mode === 'session') {
      const m = currentSessionModel(sessionId)
      if (!m) throw new Error('无法读取当前对话模型。请先在对话底部的模型菜单中选好模型，再打开翻译面板。')
      const resolved = await resolveReasoningEffort(m.provider, m.model, preference, m.reasoningEffort)
      const effort = resolved ?? (preference === 'conversation' ? m.reasoningEffort : (['off', 'minimal', 'low', 'medium', 'high'].includes(preference) ? preference : undefined))
      const localFastMode = isLocalProviderId(m.provider)
      return { client: new ModelClient({ ctx, provider: m.provider, model: m.model, mode: 'dsh', signal, reasoningEffort: effort, sessionId, onEvent }), label: await modelLabel(m.provider, m.model), provider: m.provider, model: m.model, engine: 'session', reasoningEffort: effort, localFastMode, localFastReason: localFastMode ? 'local-provider' : '' }
    }
    if (mode === 'dsh') {
      const provider = String(body.dshProvider || settings.dshProvider || '').trim()
      const model = String(body.dshModel || settings.dshModel || '').trim()
      if (!provider || !model) throw new Error('请选择“其他 DSH 模型”的 provider 与 model。')
      const resolved = await resolveReasoningEffort(provider, model, preference)
      const effort = resolved ?? (['off', 'minimal', 'low', 'medium', 'high'].includes(preference) ? preference : undefined)
      const localFastMode = isLocalProviderId(provider)
      return { client: new ModelClient({ ctx, provider, model, mode: 'dsh', signal, reasoningEffort: effort, sessionId, onEvent }), label: await modelLabel(provider, model), provider, model, engine: 'dsh', reasoningEffort: effort, localFastMode, localFastReason: localFastMode ? 'local-provider' : '' }
    }
    const baseURL = String(body.apiBase || settings.apiBase || '').trim()
    const model = String(body.apiModel || settings.apiModel || '').trim()
    const apiKey = String(body.apiKey || externalApiKey || process.env.PDF_TRANSLATOR_API_KEY || '').trim()
    const apiProtocol = (body.apiProtocol || settings.apiProtocol) === 'responses' ? 'responses' : 'chat'
    if (!baseURL || !model) throw new Error('请在“外部 API”中填写 Base URL 与模型名。')
    const apiEffort = apiProtocol === 'responses'
      ? ((['off', 'minimal', 'low', 'medium', 'high'].includes(preference)) ? preference : 'low')
      : (preference === 'off' ? 'off' : '')
    const localFastMode = isLocalBaseURL(baseURL)
    return { client: new ModelClient({ ctx, mode: 'api', provider: 'external-api', model, baseURL, apiKey, apiProtocol, signal, reasoningEffort: apiEffort, onEvent }), label: `外部 API（${apiProtocol === 'responses' ? 'Responses' : 'Chat Completions'}）· ${model}`, provider: 'external-api', model, engine: 'api', reasoningEffort: apiEffort, localFastMode, localFastReason: localFastMode ? 'local-api' : '' }
  }

  function summarize(job) {
    if (!job) return null
    return {
      id: job.id,
      status: job.status,
      stage: job.stage,
      message: job.message,
      progress: Math.round(job.progress || 0),
      title: job.title || '',
      safeTitle: job.safeTitle || '',
      pdfPath: job.pdfPath,
      outDir: job.outDir || '',
      engine: job.engine,
      modelLabel: job.modelLabel,
      concurrency: job.concurrency || 1,
      reasoningEffort: job.reasoningEffort || '',
      usage: job.usage || { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      totalItems: job.totalItems || 0,
      doneItems: job.doneItems || 0,
      totalBatches: job.totalBatches || 0,
      doneBatches: job.doneBatches || 0,
      warnings: job.warnings || [],
      error: job.error || '',
      result: job.result || null,
    }
  }

  function touch(job) {
    job.updatedAt = Date.now()
  }

  async function updateStage(job, stage, progress, message) {
    job.stage = stage
    job.progress = Math.max(job.progress || 0, progress)
    job.message = message
    touch(job)
    recordDiagnosticEvent(job, 'stage', message, { stage: job.stage, progress: Math.round(job.progress || 0) })
  }

  async function runOcr(doc, workdir, signal, warnings) {
    const ocrMap = {}
    for (const fig of doc.figures || []) {
      if (process.platform !== 'win32') {
        warnings.push(`${fig.label || fig.id} 位于位图中；非 Windows 环境无法使用内置 OCR，图内文字未识别。`)
        continue
      }
      if (!existsSync(OCR_PS1)) continue
      try {
        const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', OCR_PS1, '-Path', join(workdir, fig.image)], { signal, timeoutMs: 120000 })
        const raw = r.stdout.trim()
        if (!raw) continue
        const parsed = JSON.parse(raw)
        let lines = Array.isArray(parsed) ? parsed : (parsed?.value || [])
        // In a mixed figure (vector UI plus an embedded raster screenshot),
        // keep OCR only for raster portions. Lines already represented by
        // selectable vector text are excluded to avoid double translation.
        const vectorUnits = (doc.textUnits || []).filter(u => u.figId === fig.id)
        if (vectorUnits.length) {
          const clip = fig.clipBBox || fig.bbox
          const sx = (clip[2] - clip[0]) / Math.max(1, fig.imageWidth)
          const sy = (clip[3] - clip[1]) / Math.max(1, fig.imageHeight)
          const vectorBoxes = vectorUnits.map(u => u.bbox).filter(Boolean)
          lines = lines.filter((ln) => {
            const x0 = clip[0] + Number(ln.x || 0) * sx
            const y0 = clip[1] + Number(ln.y || 0) * sy
            const x1 = x0 + Number(ln.w || 0) * sx
            const y1 = y0 + Number(ln.h || 0) * sy
            const area = Math.max(0.01, (x1 - x0) * (y1 - y0))
            const cx = (x0 + x1) / 2
            const cy = (y0 + y1) / 2
            for (const b of vectorBoxes) {
              const ix = Math.max(0, Math.min(x1, b[2] + 1.5) - Math.max(x0, b[0] - 1.5))
              const iy = Math.max(0, Math.min(y1, b[3] + 1.5) - Math.max(y0, b[1] - 1.5))
              if ((ix * iy) / area > 0.12) return false
              if (cx >= b[0] - 2 && cx <= b[2] + 2 && cy >= b[1] - 2 && cy <= b[3] + 2) return false
            }
            return true
          })
        }
        ocrMap[fig.id] = lines
        fig.ocrLineCount = ocrMap[fig.id].length
      } catch (error) {
        if (error?.name === 'AbortError') throw error
        warnings.push(`${fig.label || fig.id} 图内 OCR 失败：${String(error.message || error).slice(0, 240)}`)
      }
    }
    return ocrMap
  }

  async function translateBatch(model, doc, batch, maxTokens, signal, localFastMode = false) {
    let lastError = null
    const accumulated = new Map()
    const richAccepted = new Map()
    let pending = batch.items.slice()
    const applyParsed = (raw, wanted) => {
      const parsed = parseTaggedTranslations(raw, wanted.map(x => x.id))
      for (const item of wanted) {
        const value = parsed.get(item.id)
        if (value === undefined) continue
        const sourceMarkup = typeof item.richMarkup === 'string' ? item.richMarkup : ''
        const plain = cleanPlainTranslation(value, item.text)
        if (item.kind !== 'figure-line' && !plain) continue
        if (translationLooksIncomplete(item, plain)) continue
        if (sourceMarkup && /<f\b/i.test(sourceMarkup)) {
          accumulated.set(item.id, plain)
          if (validateRichMarkup(value.trim(), plain, sourceMarkup)) richAccepted.set(item.id, value.trim())
          else richAccepted.delete(item.id)
        } else {
          accumulated.set(item.id, plain)
        }
      }
    }
    for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
      try {
        // Retry only the still-missing items. Resending the whole original
        // batch often reproduces the same omission in a small local model.
        const raw = await model.call(
          localFastMode ? LOCAL_SYSTEM_PROMPT : SYSTEM_PROMPT,
          buildUserPrompt(doc, { ...batch, items: pending }, localFastMode),
          maxTokens,
        )
        applyParsed(raw, pending)
        pruneAnomalousTranslations(batch.items, accumulated, richAccepted)
        pending = pending.filter(item => !accumulated.has(item.id))
        if (!pending.length) break
        lastError = new Error(`模型漏掉或返回了空译文：${pending.map(x => x.id).slice(0, 6).join(', ')}`)
      } catch (error) {
        if (signal.aborted || error?.name === 'AbortError') throw error
        lastError = error
      }
    }
    if (pending.length && !accumulated.size && lastError) throw lastError
    return { plain: accumulated, rich: richAccepted, missing: pending.map(x => x.id) }
  }

  async function annotateRichBatch(model, items, maxTokens, signal, strict = false) {
    const accepted = new Map()
    const invalid = new Map()
    let working = items.slice()
    let lastError = ''
    for (let attempt = 0; attempt < 2 && working.length; attempt++) {
      const prompt = working.map((it) =>
        `<unit id="${it.id}">\n<source_markup>${it.source}</source_markup>\n<translation>${it.translation}</translation>\n</unit>`
      ).join('\n\n')
      const raw = await model.call(strict ? LOCAL_RICH_SYSTEM_PROMPT : RICH_SYSTEM_PROMPT, prompt, maxTokens)
      const parsed = parseRichUnits(raw, working.map(x => x.id))
      const still = []
      for (const it of working) {
        const markup = parsed.get(it.id)
        if (validateRichMarkup(markup, it.translation, it.source, strict)) {
          accepted.set(it.id, markup)
          invalid.delete(it.id)
        } else {
          still.push(it)
          invalid.set(it.id, {
            markup: markup || '',
            expectedTags: richTagSignatures(it.source),
            actualTags: markup ? richTagSignatures(markup) : [],
            plainTextMatches: markup ? decodeXmlEntities(markup.replace(/<\/?f\b[^>]*>/g, '')).replace(/\s+/g, '') === it.translation.replace(/\s+/g, '') : false,
          })
        }
      }
      working = still
      if (working.length) lastError = `格式标签未能无损应用：${working.map(x => x.id).slice(0, 6).join(', ')}`
    }
    return { accepted, failed: working.map(x => x.id), invalid, error: lastError }
  }

  async function runJob(job) {
    try {
      touch(job)
      const signal = job.abort.signal
      await updateStage(job, 'extracting', 3, '解析 PDF：识别正文、标题、图、表与图注…')
      const tempDir = join(jobsDir, job.id, 'analysis')
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      await fsp.mkdir(tempDir, { recursive: true })
      const analysis = await runPython(ANALYZE, ['analyze', '--input', job.pdfPath, '--outdir', tempDir], signal, 180000)
      job.title = analysis.title
      job.safeTitle = analysis.safeTitle
      const outRoot = job.outRoot
      await fsp.mkdir(outRoot, { recursive: true })
      const finalDir = join(outRoot, analysis.safeTitle)
      let previousCache = {}
      try { previousCache = JSON.parse(await fsp.readFile(join(finalDir, '.work', 'cache.json'), 'utf8')) } catch { previousCache = {} }
      let previousRichCache = {}
      try { previousRichCache = JSON.parse(await fsp.readFile(join(finalDir, '.work', 'rich-cache.json'), 'utf8')) } catch { previousRichCache = {} }
      await fsp.mkdir(finalDir, { recursive: true })
      // Replace generated artifacts while keeping unrelated user files in the folder.
      await fsp.rm(join(finalDir, 'image'), { recursive: true, force: true }).catch(() => {})
      await fsp.rm(join(finalDir, '.work'), { recursive: true, force: true }).catch(() => {})
      await fsp.copyFile(join(tempDir, `${analysis.safeTitle}-文献解析.md`), join(finalDir, `${analysis.safeTitle}-文献解析.md`))
      await fsp.cp(join(tempDir, 'image'), join(finalDir, 'image'), { recursive: true })
      await fsp.cp(join(tempDir, '.work'), join(finalDir, '.work'), { recursive: true })
      await fsp.rm(tempDir, { recursive: true, force: true }).catch(() => {})
      job.outDir = finalDir
      const docPath = join(finalDir, '.work', 'document.json')
      const transPath = join(finalDir, '.work', 'translation.json')
      const cachePath = join(finalDir, '.work', 'cache.json')
      const richCachePath = join(finalDir, '.work', 'rich-cache.json')
      let doc = JSON.parse(await fsp.readFile(docPath, 'utf8'))
      doc.analysisMarkdown = join(finalDir, `${analysis.safeTitle}-文献解析.md`)
      await fsp.writeFile(docPath, JSON.stringify(doc, null, 2), 'utf8')
      job.warnings.push(...(analysis.warnings || []))
      await updateStage(job, 'ocr', 8, `已解析 ${analysis.pageCount} 页、${analysis.figures.length} 幅图、${analysis.tables.length} 个表格；识别图内文字…`)

      const ocrMap = await runOcr(doc, finalDir, signal, job.warnings)
      if (Object.keys(ocrMap).length) {
        const ocrPath = join(finalDir, '.work', 'ocr.json')
        await fsp.writeFile(ocrPath, JSON.stringify(ocrMap, null, 2), 'utf8')
        await runPython(ANALYZE, ['attach-ocr', '--doc', docPath, '--ocr', ocrPath], signal, 90000)
        doc = JSON.parse(await fsp.readFile(docPath, 'utf8'))
        doc.analysisMarkdown = join(finalDir, `${analysis.safeTitle}-文献解析.md`)
        await fsp.writeFile(docPath, JSON.stringify(doc, null, 2), 'utf8')
      }
      // Stable cached prefix and cache routing identity. The first request
      // warms the provider prefix cache; following requests and the formatting
      // pass reuse it instead of re-prefilling the full document context.
      // Local routes are charged per request and often use small context windows;
      // keep only a short document intro there. Cloud routes retain the long
      // cacheable prefix.
      job.modelClient.cachePrefix = buildDocumentCachePrefix(doc, job.localFastMode ? LOCAL_CACHE_PREFIX_CHARS : DEFAULT_CACHE_PREFIX_CHARS)
      if (job.modelClient.mode === 'api') {
        job.modelClient.cacheKey = 'pdftr-' + sha256(`${doc.sourcePdf || doc.title}\u0000${job.modelClient.model || ''}`).slice(0, 32)
      }
      await updateStage(job, 'translating', 12, '准备翻译批次…')
      const batches = buildBatches(doc, job.localFastMode)
      job.totalBatches = batches.length
      job.totalItems = batches.reduce((n, b) => n + b.items.length, 0)
      job.doneBatches = 0
      job.doneItems = 0
      const cache = { ...(previousCache || {}) }
      const translations = {}
      const richTranslations = {}
      const richCache = { ...(previousRichCache || {}) }
      // Standalone page numbers / numeric titles are not sent to the model.
      // Prefill them with the source text so the renderer finds a translation
      // and does not emit a missing-translation warning.
      const skippedPageNumbers = prefillPageNumberTranslations(doc, translations)
      if (skippedPageNumbers > 0) {
        recordDiagnosticEvent(job, 'page_numbers_skipped', `跳过纯数字/页码单元 ${skippedPageNumbers} 个`, { count: skippedPageNumbers })
      }
      const saveTranslations = async () => {
        await fsp.writeFile(transPath, JSON.stringify({ translations, richTranslations, meta: { jobId: job.id, model: job.modelLabel, updatedAt: Date.now() } }, null, 2), 'utf8')
      }
      // Serialise checkpoint writes while allowing model requests to run in
      // parallel. Concurrent direct writes to cache/translation files would
      // otherwise race and could corrupt the resume state.
      let ioChain = Promise.resolve()
      const queueIo = (task) => {
        const next = ioChain.then(task)
        ioChain = next.catch(() => {})
        return next
      }
      const pending = []
      for (let bi = 0; bi < batches.length; bi++) {
        const batch = batches[bi]
        const cacheHits = new Map()
        const missing = []
        for (const item of batch.items) {
          const hit = cache[item.id]
          const expectedHash = translationCacheHash(item, job.localFastMode)
          if (hit && hit.hash === expectedHash && typeof hit.translation === 'string') {
            let cleaned = cleanPlainTranslation(hit.translation, item.text)
            if (item.kind === 'figure-line' && !cleaned.trim()) cleaned = String(item.text || '')
            if ((item.kind === 'figure-line' || cleaned.trim()) && !translationLooksIncomplete(item, cleaned)) {
              cacheHits.set(item.id, cleaned)
              continue
            }
          }
          missing.push(item)
        }
        pruneAnomalousTranslations(batch.items, cacheHits)
        for (const item of batch.items) {
          if (!cacheHits.has(item.id)) continue
          const cleaned = cacheHits.get(item.id)
          translations[item.id] = cleaned
          cache[item.id] = { hash: translationCacheHash(item, job.localFastMode), translation: cleaned }
          job.doneItems += 1
        }
        for (const item of batch.items) {
          if (!cacheHits.has(item.id) && !missing.includes(item)) missing.push(item)
        }
        if (missing.length) pending.push({ index: bi, batch: { ...batch, items: missing } })
        else job.doneBatches += 1
      }
      await fsp.writeFile(cachePath, JSON.stringify(cache, null, 2), 'utf8')
      const maxTokens = clampInt(job.maxTokens, 1024, 32000, 8192)
      let processedBatches = batches.length - pending.length
      const concurrency = Math.max(1, Math.min(8, Number(job.concurrency) || 1))
      const processEntry = async (entry) => {
        if (signal.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
        const batch = entry.batch
        job.message = `翻译中（并发 ${concurrency}）：${batch.description || '文本批次'}（已完成 ${processedBatches}/${batches.length} 批）`
        job.progress = 12 + 80 * (job.doneItems / Math.max(1, job.totalItems))
        touch(job)
        recordDiagnosticEvent(job, 'batch_start', `开始翻译批次：${batch.description || '文本批次'}`, { kind: batch.kind || 'text', batchIndex: entry.index, items: batch.items.length })
        const parsed = await translateBatch(job.modelClient, doc, batch, maxTokens, signal, job.localFastMode)
        for (const item of batch.items) {
          let zh = parsed.plain.get(item.id)
          if (zh === undefined) continue
          if (item.kind === 'figure-line' && zh === '') zh = item.text // leave OCR original; renderer treats equal as keep
          translations[item.id] = zh
          cache[item.id] = { hash: translationCacheHash(item, job.localFastMode), translation: zh }
          const markup = parsed.rich.get(item.id)
          if (markup && !job.localFastMode) {
            richTranslations[item.id] = markup
            richCache[item.id] = { hash: sha256(`${item.richMarkup || ''}\u0000${zh}`), markup }
          }
          job.doneItems += 1
        }
        recordDiagnosticEvent(job, 'batch_end', `完成翻译批次：${batch.description || '文本批次'}`, {
          kind: batch.kind || 'text', batchIndex: entry.index, items: batch.items.length,
          translated: batch.items.length - (parsed.missing?.length || 0), missing: parsed.missing?.length || 0,
        })
        job.doneBatches += 1
        processedBatches += 1
        touch(job)
        await queueIo(async () => {
          await fsp.writeFile(cachePath, JSON.stringify(cache, null, 2), 'utf8')
          await fsp.writeFile(richCachePath, JSON.stringify(richCache, null, 2), 'utf8')
          await saveTranslations()
        })
      }
      const processEntrySafe = async (entry) => {
        try {
          await processEntry(entry)
        } catch (error) {
          if (error?.name === 'AbortError' || signal.aborted) throw error
          recordDiagnosticEvent(job, 'batch_fail', `批次失败：${entry.batch.description || '文本批次'}`, {
            kind: entry.batch.kind || 'text', batchIndex: entry.index, items: entry.batch.items.length,
            error: String(error?.message || error),
          })
          job.warnings.push(`${entry.batch.description || '文本批次'} 翻译失败，保留原文：${String(error?.message || error).slice(0, 200)}`)
          job.doneBatches += 1
          processedBatches += 1
          touch(job)
        }
      }
      if (pending.length) {
        // Warm the provider prefix cache with one request before fanning out.
        await processEntrySafe(pending[0])
        let nextPending = 1
        let poolError = null
        const worker = async () => {
          while (!poolError) {
            if (signal.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
            const i = nextPending++
            if (i >= pending.length) return
            try {
              await processEntrySafe(pending[i])
            } catch (error) {
              if (!poolError) poolError = error
              return
            }
          }
        }
        // The warm-up request above has already completed. Spawn workers for
        // every remaining batch; with concurrency=1 this must still be one
        // serial worker, otherwise only the first batch is ever processed.
        const workers = Array.from({ length: Math.min(concurrency, pending.length - 1) }, () => worker())
        await Promise.allSettled(workers)
        if (poolError) throw poolError
      }
      // Ensure every translatable item has an entry.
      for (const b of batches) for (const item of b.items) {
        if (typeof translations[item.id] !== 'string') {
          translations[item.id] = item.text
          job.warnings.push(`未取得译文，回退原文：${item.id}`)
        }
      }
      await saveTranslations()

      // Second pass: transfer inline bold/italic/colour/hyperlink formatting
      // into the existing plain translation without changing a single word.
      const richBatches = buildRichBatches(doc, translations, job.localFastMode)
      const richItems = richBatches.flat()
      const oversizedRichIds = job.localFastMode ? localOversizedRichUnits(doc, translations) : []
      job.richSkippedUnits = oversizedRichIds.length
      if (oversizedRichIds.length) {
        job.warnings.push(`本机格式恢复跳过超过单 item 上限（${LOCAL_RICH_SINGLE_ITEM_MAX_CHARS} 字符）的富文本单元（保留纯文本）：${oversizedRichIds.slice(0, 8).join(', ')}${oversizedRichIds.length > 8 ? ' 等' : ''}`)
        recordDiagnosticEvent(job, 'rich_recovery_skipped_large', `本机格式恢复跳过 ${oversizedRichIds.length} 个超过单 item 上限（${LOCAL_RICH_SINGLE_ITEM_MAX_CHARS} 字符）的富文本单元`, {
          count: oversizedRichIds.length, ids: oversizedRichIds.slice(0, 8),
        })
      }
      job.totalItems += richItems.length
      const richPending = []
      for (const batch of richBatches) {
        for (const item of batch) {
          const hash = sha256(item.source + '\u0000' + item.translation)
          item._hash = hash
          const hit = richCache[item.id]
          if (hit && hit.hash === hash && validateRichMarkup(hit.markup, item.translation, item.source, job.localFastMode)) {
            richTranslations[item.id] = hit.markup
            job.doneItems += 1
          } else {
            richPending.push(item)
          }
        }
      }
      await fsp.writeFile(richCachePath, JSON.stringify(richCache, null, 2), 'utf8')
      const richLimits = batchLimitsFor(job.localFastMode).rich
      const richPendingBatches = batchesFor(richPending, richLimits[0], richLimits[1])
      job.totalBatches += richPendingBatches.length
      if (richPending.length) {
        recordDiagnosticEvent(job, 'rich_recovery_start', job.localFastMode ? '本机极小批次严格格式恢复开始' : '云端格式恢复开始', {
          mode: job.richRecoveryMode, strict: job.richRecoveryStrict, candidates: richItems.length,
          pending: richPending.length, batches: richPendingBatches.length,
          maxItems: richLimits[1], maxChars: richLimits[0],
        })
      } else {
        recordDiagnosticEvent(job, 'rich_skipped', richItems.length ? '格式恢复无待处理单元（已缓存或首轮已完成）' : '没有可恢复的富文本单元', {
          mode: job.richRecoveryMode, strict: job.richRecoveryStrict, candidates: richItems.length, pending: 0,
        })
      }
      if (richPending.length) {
        job.stage = 'formatting'
        job.message = `恢复正文与图内文字的加粗、颜色、斜体、图标区与超链接（待处理 ${richPending.length} 个区块）…`
        job.progress = Math.max(job.progress, 12 + 80 * (job.doneItems / Math.max(1, job.totalItems)))
        touch(job)
        recordDiagnosticEvent(job, 'stage', job.message, { stage: 'formatting', pending: richPending.length, progress: Math.round(job.progress || 0) })
      }
      let richBatchesDone = 0
      const richFailures = {}
      const processRichBatch = async (batch) => {
        if (signal.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
        job.message = `保留格式（并发 ${concurrency}）：加粗、颜色、斜体与超链接（已完成 ${richBatchesDone}/${richPendingBatches.length} 批）`
        job.progress = 12 + 80 * (job.doneItems / Math.max(1, job.totalItems))
        touch(job)
        recordDiagnosticEvent(job, 'batch_start', `开始格式恢复批次（${batch.length} 项）`, { kind: 'rich', items: batch.length })
        let result
        try {
          result = await annotateRichBatch(job.modelClient, batch, maxTokens, signal, job.localFastMode)
        } catch (error) {
          if (signal.aborted || error?.name === 'AbortError') throw error
          result = { accepted: new Map(), failed: batch.map(x => x.id), invalid: new Map(), error: String(error?.message || error) }
        }
        for (const item of batch) {
          const markup = result.accepted.get(item.id)
          if (markup) {
            richTranslations[item.id] = markup
            richCache[item.id] = { hash: item._hash, markup }
          } else {
            job.warnings.push(`格式标签未能无损应用，保留纯文本：${item.id}`)
            const detail = result.invalid?.get(item.id) || { error: result.error || 'unknown' }
            richFailures[item.id] = { ...detail, source: item.source, translation: item.translation }
          }
          job.doneItems += 1
        }
        const acceptedCount = result.accepted?.size || 0
        if (acceptedCount === batch.length) {
          recordDiagnosticEvent(job, 'batch_end', `完成格式恢复批次（${batch.length} 项）`, { kind: 'rich', items: batch.length, accepted: acceptedCount })
        } else {
          recordDiagnosticEvent(job, 'batch_fail', `格式恢复批次未全部成功（${batch.length} 项）`, {
            kind: 'rich', items: batch.length, accepted: acceptedCount, failed: batch.length - acceptedCount,
            error: result.error || '',
          })
        }
        job.doneBatches += 1
        richBatchesDone += 1
        await queueIo(async () => {
          await fsp.writeFile(richCachePath, JSON.stringify(richCache, null, 2), 'utf8')
          await saveTranslations()
        })
        touch(job)
      }
      if (richPendingBatches.length) {
        // Warm the cache prefix on the first request if the plain pass was
        // fully served from the local resume cache.
        await processRichBatch(richPendingBatches[0])
        let nextRich = 1
        let richPoolError = null
        const richWorker = async () => {
          while (!richPoolError) {
            if (signal.aborted) throw Object.assign(new Error('操作已取消'), { name: 'AbortError' })
            const i = nextRich++
            if (i >= richPendingBatches.length) return
            try {
              await processRichBatch(richPendingBatches[i])
            } catch (error) {
              if (!richPoolError) richPoolError = error
              return
            }
          }
        }
        const richWorkers = Array.from({ length: Math.min(concurrency, richPendingBatches.length - 1) }, () => richWorker())
        await Promise.allSettled(richWorkers)
        if (richPoolError) throw richPoolError
      }
      if (Object.keys(richFailures).length) {
        try { await fsp.writeFile(join(finalDir, '.work', 'rich-failures.json'), JSON.stringify(richFailures, null, 2), 'utf8') } catch { /* diagnostic only */ }
      }
      job.richRecoveredUnits = Object.keys(richTranslations).length
      job.richFailedUnits = Object.keys(richFailures).length
      if (richItems.length) {
        recordDiagnosticEvent(job, 'rich_recovery_end', '格式恢复结束', {
          mode: job.richRecoveryMode, strict: job.richRecoveryStrict,
          recovered: job.richRecoveredUnits, failed: job.richFailedUnits,
        })
      }
      await saveTranslations()
      doc = JSON.parse(await fsp.readFile(docPath, 'utf8'))
      doc.analysisMarkdown = join(finalDir, `${analysis.safeTitle}-文献解析.md`)
      await fsp.writeFile(docPath, JSON.stringify(doc, null, 2), 'utf8')
      await updateStage(job, 'rendering', 94, '回填译文，生成忠实排版 PDF…')
      const render = await runPython(RENDER, ['render', '--doc', docPath, '--translations', transPath, '--outdir', finalDir], signal, 300000)
      job.warnings.push(...(render.warnings || []))
      job.result = {
        title: analysis.title,
        outDir: finalDir,
        analysisMarkdown: join(finalDir, `${analysis.safeTitle}-文献解析.md`),
        translatedMarkdown: render.translatedMarkdown,
        translatedPdf: render.translatedPdf,
        imageDir: join(finalDir, 'image'),
        pdfPageCount: render.pdfPageCount,
        pdfBytes: render.pdfBytes,
        totalTextUnits: render.totalTextUnits,
        translatedUnitCount: render.translatedUnitCount,
        richTranslatedUnitCount: render.richTranslatedUnitCount || 0,
        usage: job.usage,
        modelLabel: job.modelLabel,
        reasoningEffort: job.reasoningEffort || '',
        warnings: job.warnings,
      }
      const usageSummary = {
        ...job.usage,
        engine: job.engine,
        modelLabel: job.modelLabel,
        reasoningEffort: job.reasoningEffort || '',
        concurrency: job.concurrency,
        localFastMode: Boolean(job.localFastMode),
        localFastReason: job.localFastReason || '',
        plainTextOnly: Boolean(job.plainTextOnly),
        cachePolicy: job.cachePolicy || 'default',
        richRecoveryMode: job.richRecoveryMode || (job.localFastMode ? 'local-tiny' : 'cloud'),
        richRecoveryStrict: Boolean(job.richRecoveryStrict),
        richBatchMaxChars: Number(job.richBatchMaxChars) || 0,
        richBatchMaxItems: Number(job.richBatchMaxItems) || 0,
        richSingleItemMaxChars: Number(job.richSingleItemMaxChars) || 0,
        richRecoveredUnits: Number(job.richRecoveredUnits) || 0,
        richFailedUnits: Number(job.richFailedUnits) || 0,
        richSkippedUnits: Number(job.richSkippedUnits) || 0,
        cachePrefixChars: job.modelClient.cachePrefix ? job.modelClient.cachePrefix.length : 0,
        startedAt: job.createdAt,
        completedAt: Date.now(),
        elapsedMs: Date.now() - job.createdAt,
      }
      job.result.usage = usageSummary
      try {
        await fsp.writeFile(join(finalDir, '.work', 'usage.json'), JSON.stringify(usageSummary, null, 2), 'utf8')
      } catch { /* usage report is diagnostic only */ }
      job.status = 'completed'
      job.progress = 100
      job.stage = 'completed'
      job.message = '翻译完成'
      touch(job)
      recordDiagnosticEvent(job, 'job_complete', '翻译完成', { progress: 100 })
    } catch (error) {
      if (error?.name === 'AbortError' || job.abort.signal.aborted) {
        job.status = 'cancelled'
        job.stage = 'cancelled'
        job.message = '已取消；已完成的译文缓存会保留，可重新开始继续。'
        touch(job)
        recordDiagnosticEvent(job, 'job_cancel', job.message, {})
      } else {
        job.status = 'failed'
        job.stage = 'failed'
        job.message = '翻译失败'
        job.error = String(error?.message || error)
        job.errorStack = String(error?.stack || '')
        touch(job)
        recordDiagnosticEvent(job, 'job_fail', '翻译失败', { error: job.error })
      }
    } finally {
      job.finishedAt = Date.now()
      job.updatedAt = job.finishedAt
      try { rememberCacheRoot(job.outRoot) } catch { /* registry must never affect the job */ }
      try { writeJobDiagnostics(job, jobsDir) } catch { /* diagnostics must never affect the job */ }
      if (activeJobId === job.id) activeJobId = null
    }
  }

  async function startJob(body, sessionId) {
    if (activeJobId) {
      const prev = jobs.get(activeJobId)
      if (prev && ['queued', 'running', 'cancelling'].includes(prev.status)) throw new Error('已有一个 PDF 翻译任务正在运行或停止中，请等待其结束后再开始。')
    }
    const pdfPath = resolve(String(body.pdfPath || '').trim())
    if (!pdfPath || !existsSync(pdfPath)) throw new Error('找不到 PDF 文件，请检查路径或重新选择文件。')
    if (extname(pdfPath).toLowerCase() !== '.pdf') throw new Error('只能选择 PDF 文件。')
    const st = await fsp.stat(pdfPath)
    if (!st.isFile()) throw new Error('输入路径不是文件。')
    if (st.size > 200 * 1024 * 1024) throw new Error('PDF 超过 200 MB，暂不支持。')
    const engine = ['session', 'dsh', 'api'].includes(body.engine) ? body.engine : settings.engine
    const apiProtocol = (body.apiProtocol || settings.apiProtocol) === 'responses' ? 'responses' : 'chat'
    const concurrency = clampInt(body.concurrency ?? settings.concurrency, 1, 8, 3)
    const reasoningPreference = ['auto', 'conversation', 'off', 'minimal', 'low', 'medium', 'high'].includes(String(body.reasoningPreference || settings.reasoningPreference || 'auto'))
      ? String(body.reasoningPreference || settings.reasoningPreference || 'auto') : 'auto'
    if (engine === 'api' && body.apiKey) externalApiKey = String(body.apiKey).trim()
    // Persist non-secret preferences with each start.
    settings = { ...settings, engine, dshProvider: body.dshProvider ?? settings.dshProvider, dshModel: body.dshModel ?? settings.dshModel, apiBase: body.apiBase ?? settings.apiBase, apiModel: body.apiModel ?? settings.apiModel, apiProtocol, concurrency, reasoningPreference, outputDir: body.outputDir ?? settings.outputDir }
    saveSettings()
    const job = {
      id: randomUUID(),
      status: 'queued',
      stage: 'queued',
      message: '准备任务…',
      progress: 0,
      pdfPath,
      title: '',
      safeTitle: '',
      outDir: '',
      outRoot: String(body.outputDir || settings.outputDir || '').trim() ? resolve(String(body.outputDir || settings.outputDir).trim()) : defaultOutputRoot(sessionId),
      createdAt: Date.now(),
      updatedAt: Date.now(),
      warnings: [],
      totalItems: 0,
      doneItems: 0,
      totalBatches: 0,
      doneBatches: 0,
      abort: new AbortController(),
      maxTokens: clampInt(body.maxTokens, 1024, 32000, 8192),
      engine,
      modelLabel: '',
      sessionId,
      concurrency,
      reasoningPreference,
      usage: { requests: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      result: null,
      error: '',
      errorStack: '',
      finishedAt: 0,
      provider: '',
      model: '',
      localFastMode: false,
      localFastReason: '',
      plainTextOnly: false,
      cachePolicy: 'default',
      richRecoveryMode: 'cloud',
      richRecoveryStrict: false,
      richBatchMaxChars: 0,
      richBatchMaxItems: 0,
      richSingleItemMaxChars: 0,
      richRecoveredUnits: 0,
      richFailedUnits: 0,
      richSkippedUnits: 0,
      events: [],
      eventsDropped: 0,
    }
    rememberCacheRoot(job.outRoot)
    recordDiagnosticEvent(job, 'job_created', '任务已创建', {
      engine: job.engine, concurrency: job.concurrency, maxTokens: job.maxTokens, reasoningPreference: job.reasoningPreference,
    })
    try {
      const m = await modelClientFor({ ...body, engine, reasoningPreference }, sessionId, job.abort.signal, (event) => {
        recordDiagnosticEvent(job, event?.action, event?.message, event?.details)
      })
      job.modelClient = m.client
      job.modelLabel = m.label
      job.engine = m.engine
      job.provider = m.provider || ''
      job.model = m.model || ''
      job.localFastMode = m.localFastMode === true
      job.localFastReason = m.localFastReason || ''
      job.plainTextOnly = job.localFastMode
      job.cachePolicy = job.localFastMode ? LOCAL_CACHE_POLICY : 'default'
      job.richRecoveryMode = job.localFastMode ? 'local-tiny' : 'cloud'
      job.richRecoveryStrict = job.localFastMode
      const richProfile = batchLimitsFor(job.localFastMode).rich
      job.richBatchMaxChars = richProfile[0]
      job.richBatchMaxItems = richProfile[1]
      job.richSingleItemMaxChars = job.localFastMode ? LOCAL_RICH_SINGLE_ITEM_MAX_CHARS : 0
      job.reasoningEffort = m.reasoningEffort || ''
      job.modelClient.onUsage = (usage) => {
        const u = job.usage
        u.requests += 1
        for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
          u[k] += Number(usage[k] || 0)
        }
      }
      recordDiagnosticEvent(job, 'job_start', '任务开始', {
        engine: job.engine, provider: job.provider, model: job.model,
        reasoningEffort: job.reasoningEffort, concurrency: job.concurrency, maxTokens: job.maxTokens,
        localFastMode: job.localFastMode, localFastReason: job.localFastReason,
        plainTextOnly: job.plainTextOnly, cachePolicy: job.cachePolicy,
        richRecoveryMode: job.richRecoveryMode, richRecoveryStrict: job.richRecoveryStrict,
        richBatchMaxChars: job.richBatchMaxChars, richBatchMaxItems: job.richBatchMaxItems,
        richSingleItemMaxChars: job.richSingleItemMaxChars,
      })
    } catch (error) {
      job.status = 'failed'
      job.stage = 'failed'
      job.message = '翻译失败'
      job.error = String(error?.message || error)
      job.errorStack = String(error?.stack || '')
      job.finishedAt = Date.now()
      job.updatedAt = job.finishedAt
      recordDiagnosticEvent(job, 'job_fail', '任务启动失败', { error: job.error })
      writeJobDiagnostics(job, jobsDir)
      throw error
    }
    jobs.set(job.id, job)
    activeJobId = job.id
    job.status = 'running'
    void runJob(job)
    return summarize(job)
  }

  function isTrusted(req) {
    const host = String(req.headers.host || '').replace(/:\d+$/u, '').toLowerCase()
    const okHost = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase()
    return okHost && site !== 'cross-site'
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }
  const ok = (res, data, status = 200) => sendJson(res, status, { ok: true, data })
  const fail = (res, status, message, code = 'error') => sendJson(res, status, { ok: false, error: { code, message } })

  async function readBody(req, maxBytes = MAX_BODY) {
    return await new Promise((resolvePromise, reject) => {
      const chunks = []
      let size = 0
      req.on('data', chunk => {
        size += chunk.length
        if (size > maxBytes) {
          reject(new Error('请求体过大'))
          try { req.destroy() } catch { /* ignore */ }
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolvePromise(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  async function readJsonBody(req) {
    const buf = await readBody(req, 2 * 1024 * 1024)
    try { return JSON.parse(buf.toString('utf8') || '{}') } catch { throw new Error('请求 JSON 格式无效') }
  }

  async function handleUpload(req, res, url) {
    const name = safeName(url.searchParams.get('name') || 'upload.pdf')
    if (extname(name).toLowerCase() !== '.pdf') throw new Error('只能上传 PDF 文件')
    const type = String(req.headers['content-type'] || '').toLowerCase()
    if (!type.includes('application/pdf') && !type.includes('application/octet-stream')) throw new Error('上传内容类型必须是 PDF')
    const buf = await readBody(req, MAX_BODY)
    if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') throw new Error('文件内容不是有效的 PDF')
    const target = join(uploadDir, `${Date.now()}-${randomUUID().slice(0, 8)}-${name}`)
    await fsp.writeFile(target, buf)
    return target
  }

  async function reveal(jobId, target) {
    const job = jobs.get(jobId)
    if (!job?.outDir) throw new Error('任务还没有输出目录')
    const file = target === 'pdf' ? job.result?.translatedPdf : target === 'markdown' ? job.result?.translatedMarkdown : target === 'analysis' ? job.result?.analysisMarkdown : job.outDir
    if (!file) throw new Error('目标文件尚不存在')
    const abs = resolve(file)
    if (!(abs === resolve(job.outDir) || abs.startsWith(resolve(job.outDir) + sep))) throw new Error('只能打开该任务的输出目录')
    if (!existsSync(abs)) throw new Error('目标文件不存在')
    const isDir = (await fsp.stat(abs)).isDirectory()
    if (process.platform === 'win32') {
      const args = isDir ? [abs] : ['/select,', abs]
      const child = spawn('explorer.exe', args, { detached: true, stdio: 'ignore', windowsHide: false })
      child.unref()
    } else if (process.platform === 'darwin') {
      const child = spawn('open', [isDir ? abs : dirname(abs)], { detached: true, stdio: 'ignore' })
      child.unref()
    } else {
      const child = spawn('xdg-open', [isDir ? abs : dirname(abs)], { detached: true, stdio: 'ignore' })
      child.unref()
    }
    return { path: abs }
  }

  async function handle(req, res) {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (!url.pathname.startsWith(ROUTE_PREFIX)) return fail(res, 404, '未知路由', 'not_found')
    if (!isTrusted(req)) return fail(res, 403, '仅允许本机回环来源请求', 'forbidden')
    const sub = url.pathname.slice(ROUTE_PREFIX.length).replace(/\/+$/, '') || '/'
    const write = req.method !== 'GET' && req.method !== 'HEAD'
    if (write) {
      const type = String(req.headers['content-type'] || '').toLowerCase()
      const isUpload = sub === '/upload'
      const intentOk = req.headers[WRITE_HEADER] === '1'
      const typeOk = isUpload ? (type.includes('application/pdf') || type.includes('application/octet-stream')) : type.includes('application/json')
      if (!intentOk || !typeOk) return fail(res, 403, '写请求缺少本地界面标识头或内容类型', 'forbidden')
    }
    const sessionId = String(req.headers[SESSION_HEADER] || url.searchParams.get('session') || '').trim()
    try {
      if (req.method === 'GET' && (sub === '/' || sub === '/health')) {
        return ok(res, { name: 'reinventing-the-translation-wheel', version: '0.3.0', activeJob: activeJobId ? summarize(jobs.get(activeJobId)) : null, recentJobs: [...jobs.values()].slice(-8).reverse().map(summarize) })
      }
      if (req.method === 'GET' && sub === '/bootstrap') {
        const m = currentSessionModel(sessionId)
        const pickerCapability = directoryPickerCapability()
        return ok(res, {
          settings: { ...settings, hasApiKey: Boolean(externalApiKey || process.env.PDF_TRANSLATOR_API_KEY) },
          currentModel: m ? { provider: m.provider, model: m.model, label: await modelLabel(m.provider, m.model) } : null,
          defaultOutputRoot: defaultOutputRoot(sessionId),
          activeJob: activeJobId ? summarize(jobs.get(activeJobId)) : null,
          recentJobs: [...jobs.values()].slice(-8).reverse().map(summarize),
          platform: process.platform,
          ocrAvailable: process.platform === 'win32' && existsSync(OCR_PS1),
          python: PYTHON,
          // DSH's directoryPicker capability: only a native backend can open
          // the OS folder dialog; browse (remote) backends cannot.
          directoryPicker: pickerCapability?.kind || '',
          canPickFolder: pickerCapability?.kind === 'native' && typeof pickerCapability.pick === 'function',
        })
      }
      if (req.method === 'GET' && sub === '/providers') {
        return ok(res, { providers: await listProviders(), current: currentSessionModel(sessionId) })
      }
      if (req.method === 'GET' && sub === '/models') {
        const provider = String(url.searchParams.get('provider') || '')
        const llm = getService('llm')
        const models = provider && llm ? await llm.listModels(provider).catch(() => []) : []
        return ok(res, { provider, models: (models || []).map(m => ({ id: m.id, name: m.name || m.id })) })
      }
      if (req.method === 'POST' && sub === '/settings') {
        const body = await readJsonBody(req)
        for (const key of Object.keys(DEFAULT_SETTINGS)) {
          if (typeof body[key] === 'string') settings[key] = body[key]
        }
        if (Number.isFinite(Number(body.concurrency))) settings.concurrency = clampInt(body.concurrency, 1, 8, 3)
        if (!['chat', 'responses'].includes(settings.apiProtocol)) settings.apiProtocol = 'chat'
        if (!['auto', 'conversation', 'off', 'minimal', 'low', 'medium', 'high'].includes(settings.reasoningPreference)) settings.reasoningPreference = 'auto'
        if (typeof body.apiKey === 'string' && body.apiKey.trim()) externalApiKey = body.apiKey.trim()
        if (body.clearApiKey === true) externalApiKey = ''
        if (!['session', 'dsh', 'api'].includes(settings.engine)) settings.engine = 'session'
        saveSettings()
        return ok(res, { settings: { ...settings, hasApiKey: Boolean(externalApiKey || process.env.PDF_TRANSLATOR_API_KEY) } })
      }
      if (req.method === 'POST' && sub === '/pick') {
        // The payload is unused, but the body is consumed before a modal
        // chooser opens so the client connection stays idle and reusable.
        try { await readJsonBody(req) } catch { /* ignore malformed/empty body */ }
        if (res.destroyed || res.writableEnded) return
        const pickerCapability = directoryPickerCapability()
        if (pickerCapability?.kind !== 'native' || typeof pickerCapability.pick !== 'function') {
          return fail(res, 409, pickerCapability
            ? `当前 DSH 的目录选择器为「${pickerCapability.kind}」模式，不是本机原生模式，无法打开系统文件夹对话框，请手动填写输出目录。`
            : '当前 DSH 未提供目录选择服务（directoryPicker），无法打开系统文件夹对话框，请手动填写输出目录。', 'picker_unavailable')
        }
        // Abort the chooser when the caller disconnects (fetch aborted or the
        // page/panel closed). res 'close' fires before our response on a
        // dropped connection, so writableEnded distinguishes that from a
        // normal completed response.
        const pickAbort = new AbortController()
        const abortPick = () => { try { pickAbort.abort() } catch { /* ignore */ } }
        const onReqAborted = () => abortPick()
        const onResClose = () => { if (!res.writableEnded) abortPick() }
        req.once('aborted', onReqAborted)
        res.once('close', onResClose)
        try {
          const picked = await pickerCapability.pick(pickAbort.signal)
          if (pickAbort.signal.aborted || res.destroyed || res.writableEnded) return
          return ok(res, { path: typeof picked === 'string' ? picked : '', cancelled: !picked })
        } catch (error) {
          if (pickAbort.signal.aborted || error?.name === 'AbortError') {
            if (!res.writableEnded && !res.destroyed) return fail(res, 409, '已取消选择文件夹', 'picker_cancelled')
            return
          }
          throw error
        } finally {
          req.removeListener('aborted', onReqAborted)
          res.removeListener('close', onResClose)
        }
      }
      if (req.method === 'POST' && sub === '/upload') {
        const path = await handleUpload(req, res, url)
        return ok(res, { path, name: basename(path) })
      }
      if (req.method === 'POST' && sub === '/start') {
        const body = await readJsonBody(req)
        return ok(res, await startJob(body, sessionId), 202)
      }
      if (req.method === 'POST' && sub === '/cache/clear-current') {
        const body = await readJsonBody(req)
        const jobId = String(body.jobId || '').trim()
        if (!jobId) return fail(res, 400, '缺少任务 ID（jobId）。', 'job_required')
        const active = activeJobForCleanup()
        if (active) return fail(res, 409, `有翻译任务正在运行或停止中（${active.id}），请等待结束后再清理缓存。`, 'job_running')
        const job = jobs.get(jobId)
        if (!job) return fail(res, 404, '找不到该任务；如需清理历史缓存，请使用“清理既往所有翻译缓存”。', 'job_not_found')
        return ok(res, clearCurrentCache(job))
      }
      if (req.method === 'POST' && sub === '/cache/clear-all') {
        await readJsonBody(req)
        const active = activeJobForCleanup()
        if (active) return fail(res, 409, `有翻译任务正在运行或停止中（${active.id}），请等待结束后再清理缓存。`, 'job_running')
        return ok(res, clearAllCaches())
      }
      if (req.method === 'GET' && /^\/jobs\/[^/]+\/report$/.test(sub)) {
        const id = decodeURIComponent(sub.split('/')[2])
        const job = jobs.get(id)
        if (!job) return fail(res, 404, '找不到任务', 'not_found')
        return ok(res, buildJobDiagnostics(job))
      }
      if (req.method === 'GET' && /^\/jobs\/[^/]+$/.test(sub)) {
        const id = decodeURIComponent(sub.split('/')[2])
        const job = jobs.get(id)
        if (!job) return fail(res, 404, '找不到任务', 'not_found')
        return ok(res, summarize(job))
      }
      if (req.method === 'POST' && sub === '/cancel') {
        const body = await readJsonBody(req)
        const job = jobs.get(String(body.jobId || activeJobId || ''))
        if (!job) return fail(res, 404, '找不到任务', 'not_found')
        if (['queued', 'running'].includes(job.status)) {
          job.abort.abort()
          job.status = 'cancelling'
          job.stage = 'cancelling'
          job.message = '已请求取消，正在停止…'
          touch(job)
          recordDiagnosticEvent(job, 'cancel_requested', '已请求取消', {})
        }
        return ok(res, summarize(job))
      }
      if (req.method === 'POST' && sub === '/reveal') {
        const body = await readJsonBody(req)
        return ok(res, await reveal(String(body.jobId || ''), String(body.target || 'folder')))
      }
      return fail(res, 404, `未知接口 ${req.method} ${sub}`, 'not_found')
    } catch (error) {
      const status = error?.name === 'AbortError' ? 409 : 400
      return fail(res, status, String(error?.message || error), 'request_failed')
    }
  }

  ctx.inject(['webServer'], (webCtx) => {
    const off = webCtx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler: handle })
    webCtx.effect(() => () => {
      try { off?.() } catch { /* ignore */ }
      for (const job of jobs.values()) {
        if (['queued', 'running'].includes(job.status)) {
          try { job.abort.abort() } catch { /* ignore */ }
        }
      }
    }, 'dsh-pdf-translator: http route + jobs')
  })

}
