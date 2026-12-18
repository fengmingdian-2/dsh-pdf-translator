/**
 * reinventing-the-translation-wheel — per-job diagnostics.
 *
 * Builds the JSON written to `<outDir>/.work/diagnostics.json` (and
 * `<jobsDir>/<jobId>/diagnostics.json` as a fallback) plus the payload served
 * by `GET /jobs/:id/report`.  This module is intentionally self-contained and
 * has no model or engine access: diagnostics must never contain prompts,
 * source/translated text, API keys, request headers, settings or environment
 * variables.  Numeric metadata and short, redacted events only.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const DIAGNOSTICS_SCHEMA = 'dsh-pdf-translator/diagnostics'
export const DIAGNOSTICS_VERSION = 1
export const DIAGNOSTICS_EVENT_LIMIT = 150

const REDACTED = '[REDACTED]'
const ERROR_MESSAGE_LIMIT = 2000
const ERROR_STACK_LIMIT = 8000
const WARNING_LIMIT = 1000
const EVENT_MESSAGE_LIMIT = 500
const EVENT_DETAIL_LIMIT = 300

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const SK_PATTERN = /\bsk-[A-Za-z0-9._-]{3,}/g
const KEY_VALUE_PATTERN = /\b(x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|authorization|token|password|secret|client[_-]?secret)\b(\\?["']?\s*[:=]\s*)(\\?["']?)(?:Bearer\s+)?[^\s"',;&\\]+/gi

/**
 * Redact credentials from a diagnostic string and optionally bound its length.
 * @param {unknown} value - text to scrub.
 * @param {number} [maxLength] - maximum characters to keep; 0 means unbounded.
 * @returns {string} redacted, optionally truncated text.
 */
export function redactDiagnosticText(value, maxLength = 0) {
  let text = String(value ?? '')
  text = text
    .replace(BEARER_PATTERN, `Bearer ${REDACTED}`)
    .replace(SK_PATTERN, `sk-${REDACTED}`)
    .replace(KEY_VALUE_PATTERN, (_match, key, separator, quote) => `${key}${separator}${quote}${REDACTED}`)
  if (maxLength > 0 && text.length > maxLength) text = `${text.slice(0, maxLength)}…[truncated]`
  return text
}

function sanitizeEventDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return null
  const out = {}
  let count = 0
  for (const [rawKey, rawValue] of Object.entries(details)) {
    if (count >= 24) break
    const key = String(rawKey)
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key) || key in out) continue
    if (rawValue === null || typeof rawValue === 'boolean') out[key] = rawValue
    else if (typeof rawValue === 'number') out[key] = Number.isFinite(rawValue) ? rawValue : null
    else if (typeof rawValue === 'string') out[key] = redactDiagnosticText(rawValue, EVENT_DETAIL_LIMIT)
    else if (Array.isArray(rawValue)) out[key] = rawValue.slice(0, 20).map(v => typeof v === 'string' ? redactDiagnosticText(v, 120) : (typeof v === 'number' ? v : null))
    else out[key] = redactDiagnosticText(JSON.stringify(rawValue), EVENT_DETAIL_LIMIT)
    count += 1
  }
  return count ? out : null
}

/**
 * Append one event to a job's bounded event ring buffer.
 * Events are redacted and length-bounded when recorded, so a job that runs
 * long (or fails repeatedly) cannot grow its in-memory diagnostics without
 * bound.  Failures here are swallowed: diagnostics must never break a job.
 * @param {object} job - in-memory job record.
 * @param {string} action - short event kind (e.g. `stage`, `model_request_end`).
 * @param {unknown} message - short human-readable description.
 * @param {object|null} [details] - small structured metadata (no prompt/text).
 */
export function recordDiagnosticEvent(job, action, message, details = null) {
  if (!job || typeof job !== 'object') return
  try {
    if (!Array.isArray(job.events)) job.events = []
    const event = {
      timestamp: Date.now(),
      stage: String(job.stage || '').slice(0, 80),
      action: String(action || '').slice(0, 64),
      message: redactDiagnosticText(message, EVENT_MESSAGE_LIMIT),
      details: sanitizeEventDetails(details),
    }
    job.events.push(event)
    if (job.events.length > DIAGNOSTICS_EVENT_LIMIT) {
      const overflow = job.events.length - DIAGNOSTICS_EVENT_LIMIT
      job.events.splice(0, overflow)
      job.eventsDropped = (Number(job.eventsDropped) || 0) + overflow
    }
  } catch {
    /* diagnostics must never affect the job */
  }
}

/**
 * Snapshot one job as the persisted/reportable diagnostics document.
 * @param {object} job - in-memory job record.
 * @returns {object} plain JSON-serializable diagnostics document.
 */
export function buildJobDiagnostics(job) {
  const createdAt = Number(job?.createdAt) || 0
  const finishedAt = Number(job?.finishedAt) || 0
  const now = Date.now()
  const endAt = finishedAt || now
  const usageSource = job?.usage && typeof job.usage === 'object' ? job.usage : {}
  const usage = {}
  for (const key of ['requests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
    usage[key] = Number(usageSource[key]) || 0
  }
  const events = Array.isArray(job?.events)
    ? job.events.slice(-DIAGNOSTICS_EVENT_LIMIT).map(event => ({
      timestamp: Number(event?.timestamp) || 0,
      stage: String(event?.stage || ''),
      action: String(event?.action || ''),
      message: redactDiagnosticText(event?.message, EVENT_MESSAGE_LIMIT),
      details: sanitizeEventDetails(event?.details),
    }))
    : []
  return {
    schema: DIAGNOSTICS_SCHEMA,
    version: DIAGNOSTICS_VERSION,
    jobId: String(job?.id || ''),
    status: String(job?.status || ''),
    stage: String(job?.stage || ''),
    message: redactDiagnosticText(job?.message, ERROR_MESSAGE_LIMIT),
    error: job?.error ? {
      message: redactDiagnosticText(job.error, ERROR_MESSAGE_LIMIT),
      stack: redactDiagnosticText(job?.errorStack, ERROR_STACK_LIMIT),
    } : null,
    createdAt,
    updatedAt: Number(job?.updatedAt) || createdAt,
    finishedAt: finishedAt || null,
    elapsedMs: Math.max(0, endAt - createdAt),
    progress: Math.round(Number(job?.progress) || 0),
    doneItems: Number(job?.doneItems) || 0,
    totalItems: Number(job?.totalItems) || 0,
    doneBatches: Number(job?.doneBatches) || 0,
    totalBatches: Number(job?.totalBatches) || 0,
    engine: String(job?.engine || ''),
    localFastMode: Boolean(job?.localFastMode),
    localFastReason: String(job?.localFastReason || ''),
    plainTextOnly: Boolean(job?.plainTextOnly),
    cachePolicy: String(job?.cachePolicy || 'default'),
    richRecoveryMode: String(job?.richRecoveryMode || (job?.localFastMode ? 'local-tiny' : 'cloud')),
    richRecoveryStrict: Boolean(job?.richRecoveryStrict),
    richBatchMaxChars: Number(job?.richBatchMaxChars) || 0,
    richBatchMaxItems: Number(job?.richBatchMaxItems) || 0,
    richSingleItemMaxChars: Number(job?.richSingleItemMaxChars) || 0,
    richRecoveredUnits: Number(job?.richRecoveredUnits) || 0,
    richFailedUnits: Number(job?.richFailedUnits) || 0,
    richSkippedUnits: Number(job?.richSkippedUnits) || 0,
    provider: String(job?.provider || ''),
    model: String(job?.model || ''),
    reasoningEffort: String(job?.reasoningEffort || ''),
    concurrency: Number(job?.concurrency) || 0,
    maxTokens: Number(job?.maxTokens) || 0,
    usage,
    warnings: (Array.isArray(job?.warnings) ? job.warnings : []).map(w => redactDiagnosticText(w, WARNING_LIMIT)),
    events,
    eventsDropped: Number(job?.eventsDropped) || 0,
  }
}

function writeJsonAtomic(path, value) {
  const body = JSON.stringify(value, null, 2)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, body, 'utf8')
  try {
    renameSync(tmp, path)
  } catch {
    writeFileSync(path, body, 'utf8')
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
  }
}

/**
 * Best-effort diagnostics persistence.  Always attempts the plugin jobs
 * directory, and also the job's output directory when it exists.  Every write
 * failure is swallowed, so a diagnostics problem can never change a job's
 * success/failure outcome or overwrite its real error.
 * @param {object} job - in-memory job record (uses `job.id` and `job.outDir`).
 * @param {string} jobsDir - plugin jobs directory (`<dataHome>/jobs`).
 */
export function writeJobDiagnostics(job, jobsDir) {
  try {
    const snapshot = buildJobDiagnostics(job)
    const targets = []
    if (job?.outDir) targets.push(join(String(job.outDir), '.work', 'diagnostics.json'))
    if (job?.id && jobsDir) targets.push(join(String(jobsDir), String(job.id), 'diagnostics.json'))
    for (const target of targets) {
      try {
        writeJsonAtomic(target, snapshot)
      } catch {
        /* diagnostics must never affect the job */
      }
    }
  } catch {
    /* diagnostics must never affect the job */
  }
}
