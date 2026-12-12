/**
 * wb-bridge — a small local OpenAI-compatible bridge in front of your own
 * WorkBuddy desktop login.
 *
 * Why this exists: DSH can consume any OpenAI-compatible endpoint through
 * @deepseek-ai/dsh-llm-pi-ai by configuration alone, so the only missing piece is
 * something that (a) unlocks WorkBuddy's at-rest encrypted credential and (b) speaks
 * the upstream wire format. This does exactly those two things and nothing else.
 *
 * It listens on 127.0.0.1 only. It never logs or echoes a token.
 *
 * Routes:
 *   GET  /healthz
 *   GET  /v1/models
 *   POST /v1/chat/completions     (SSE passthrough; non-stream requests are aggregated)
 *
 * Usage:
 *   node wb-bridge.mjs [--port 8791] [--exe "F:\workbuddy\WorkBuddy.exe"]
 */
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { createHash, createDecipheriv, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { renameTool, TOOL_RENAME } from './tool-rename.mjs'
import { createToolCallGuard, describeGuardFailure } from './tool-stream-guard.mjs'
import { findMarkupStart, splitTextToolCalls } from './text-tool-calls.mjs'
import { UsageStore, roundCredit } from './usage-store.mjs'
import * as gateways from './upstreams.mjs'

const BRIDGE_DIR = path.dirname(fileURLToPath(import.meta.url))

// ---------------------------------------------------------------- configuration
const args = process.argv.slice(2)
const argOf = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback
}
const PORT = Number(argOf('--port', process.env.WB_BRIDGE_PORT ?? '8791'))
const HOST = '127.0.0.1'
const WB_EXE = argOf('--exe', process.env.WORKBUDDY_ELECTRON_BIN ?? findWorkBuddyExe())

// How long a model-catalog read is reused. The old 10 minutes made the picker drift
// for too long after the upstream roster changed; 60 s is cheap (one /v3/config call)
// and is what the DSH plugin polls. `?refresh=1` bypasses it.
const CATALOG_TTL_MS = Math.max(10_000, Number(argOf('--catalog-ttl-ms', process.env.WB_BRIDGE_CATALOG_TTL_MS ?? '60000')))

// Credit / quota accounting lives on disk, outside the repo's tracked files.
const USAGE_DIR = argOf('--usage-dir', process.env.WB_BRIDGE_USAGE_DIR ?? path.join(BRIDGE_DIR, 'usage'))
const usage = new UsageStore(USAGE_DIR)

// Upstream retry policy. Measured on 2026-11-03: every hard failure that day was a
// transient 429 (6x) or 500 (2x) inside one busy window — never a fingerprint reject.
// Without this, the bridge handed DSH a 502 at once, DSH retried immediately, and the
// same 1.0-2.2 MB body was re-sent three times within three seconds, which only made
// the rate limit worse. Back off instead, and let the caller see one slow success.
const UPSTREAM_RETRY_ATTEMPTS = Math.max(1, Number(argOf('--retry-attempts', process.env.WB_BRIDGE_RETRY_ATTEMPTS ?? '4')))
const UPSTREAM_RETRY_BASE_MS = Number(argOf('--retry-base-ms', process.env.WB_BRIDGE_RETRY_BASE_MS ?? '800'))
const UPSTREAM_RETRY_MAX_MS = Number(argOf('--retry-max-ms', process.env.WB_BRIDGE_RETRY_MAX_MS ?? '10000'))
// Never spend longer than this on backoff for one request, however many attempts remain:
// a streaming chat that has already been waiting minutes is worse than an honest error.
const UPSTREAM_RETRY_BUDGET_MS = Number(argOf('--retry-budget-ms', process.env.WB_BRIDGE_RETRY_BUDGET_MS ?? '120000'))
// 4xx other than these are the caller's problem (bad body, auth) — retrying cannot help.
// 11128 is handled by bodyVariants(), not here.
const UPSTREAM_RETRY_STATUSES = new Set([429, 500, 502, 503, 504])

const CN_CHAT = 'https://copilot.tencent.com'
const CN_BILL = 'https://www.codebuddy.cn'
const GLOBAL_CHAT = 'https://www.workbuddy.ai'

const HELPER_SCRIPT =
  'process.stdout.write(String(process._linkedBinding("electron_browser_workbuddy_storage").loggerGet()))'

const AUTH_CANDIDATES = [
  path.join(process.env.LOCALAPPDATA ?? '', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
  path.join(process.env.APPDATA ?? '', 'CodeBuddyExtension', 'Data', 'Public', 'auth', 'workbuddy-desktop.info'),
]

// The install keeps a small native launcher (WorkBuddy.exe) plus the real Electron app in
// versions/<ver>/WorkBuddy-app.exe. When the desktop app is already running, the launcher
// takes its activation handshake path and never evaluates the helper script, so the helper
// must prefer the app binary itself: with ELECTRON_RUN_AS_NODE=1 that binary runs the script
// as plain Node (no window, no single-instance lock, app JS never loads).
function appBinaryCandidates() {
  const roots = [
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'WorkBuddy'),
    'F:\\workbuddy',
  ]
  const out = []
  for (const root of roots) {
    let versions = []
    try { versions = fs.readdirSync(path.join(root, 'versions')).sort().reverse() } catch { continue }
    for (const v of versions) {
      const exe = path.join(root, 'versions', v, 'WorkBuddy-app.exe')
      if (fs.existsSync(exe)) out.push(exe)
    }
  }
  return out
}

function findWorkBuddyExe() {
  const candidates = [
    ...appBinaryCandidates(),
    path.join(process.env.LOCALAPPDATA ?? '', 'Programs', 'WorkBuddy', 'WorkBuddy.exe'),
    'F:\\workbuddy\\WorkBuddy.exe',
  ]
  for (const c of candidates) if (c && fs.existsSync(c)) return c
  return 'WorkBuddy.exe'
}
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

// ---------------------------------------------------------------- credential
let cachedKey = null
let cacheKeyId = null
let credential = null
let credentialExpiry = 0

function extractKeyPayload(stdout) {
  // The launcher may print log lines before the JSON object, so accept either a clean
  // payload or a flat {...} object embedded in other output. Keys are flat strings.
  const text = String(stdout ?? '')
  const parse = (s) => { try { return JSON.parse(s) } catch { return null } }
  let payload = parse(text.trim())
  if (!payload) {
    for (const m of text.matchAll(/\{[^{}]*\}/g)) {
      const p = parse(m[0])
      if (p && typeof p === 'object') { payload = p; break }
    }
  }
  if (!payload) throw new Error(`no JSON payload in helper output: ${JSON.stringify(text.slice(0, 120))}`)
  if (payload.version !== 1 || typeof payload.atRestSecretKey !== 'string') throw new Error('unexpected payload')
  return payload
}

function runKeyHelper(exe) {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      ['-e', HELPER_SCRIPT],
      { timeout: 90000, maxBuffer: 4 << 20, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } },
      (err, stdout, stderr) => {
        if (err) return reject(new Error(`key helper failed: ${err.message}${stderr ? ' / ' + String(stderr).slice(0, 200) : ''}`))
        try { resolve(extractKeyPayload(stdout)) } catch (e) { reject(new Error(`unusable payload: ${e.message}`)) }
      },
    )
  })
}

async function atRestKey() {
  if (cachedKey) return cachedKey
  // Try the configured binary first, then any other Electron app build: while the desktop
  // app is running the native launcher handles our -e call as an activation request and
  // prints no payload, so the app binary itself is the reliable helper.
  const exes = [...new Set([WB_EXE, ...appBinaryCandidates()])]
  const errors = []
  for (const exe of exes) {
    try {
      const payload = await runKeyHelper(exe)
      cachedKey = createHash('sha256').update(payload.atRestSecretKey, 'utf8').digest()
      return cachedKey
    } catch (e) {
      errors.push(`${path.basename(exe)}: ${e.message}`)
    }
  }
  throw new Error(`key helper returned unusable payload: ${errors.join(' | ')}`)
}

function buildAad(keyId, suite) {
  const prefix = Buffer.from('WB-AAD\0', 'ascii')
  const lp = (v) => {
    const b = Buffer.from(v, 'utf8')
    const h = Buffer.allocUnsafe(4)
    h.writeUInt32BE(b.length)
    return Buffer.concat([h, b])
  }
  const sb = Buffer.allocUnsafe(4)
  sb.writeUInt32BE(suite)
  return Buffer.concat([prefix, Buffer.from([1]), lp('WBEV1'), lp('sym-v1'), sb, lp(keyId), Buffer.from([2]), Buffer.from([0]), Buffer.from([0])])
}

function openField(key, wrapped) {
  const inner = JSON.parse(Buffer.from(wrapped.envelope, 'base64').toString('utf8'))
  cacheKeyId = inner.keyId
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(inner.nonce, 'base64'), { authTagLength: 16 })
  d.setAAD(buildAad(inner.keyId, inner.suite))
  d.setAuthTag(Buffer.from(inner.authTag, 'base64'))
  return Buffer.concat([d.update(Buffer.from(inner.ciphertext, 'base64')), d.final()]).toString('utf8')
}

function readAuthFile() {
  for (const p of AUTH_CANDIDATES) {
    if (p && fs.existsSync(p)) return { path: p, doc: JSON.parse(fs.readFileSync(p, 'utf8')) }
  }
  throw new Error('WorkBuddy desktop credential file not found (looked in LOCALAPPDATA and APPDATA)')
}

async function loadCredential({ force = false } = {}) {
  if (!force && credential && Date.now() < credentialExpiry - 60_000) return credential
  const { doc } = readAuthFile()
  const auth = doc.auth ?? {}
  const account = doc.account ?? {}
  const key = await atRestKey()

  const plain = (v) => (typeof v === 'string' ? v : v && v.$wbEncrypted === 1 ? openField(key, v) : undefined)
  const accessToken = plain(auth.accessToken)
  const refreshToken = plain(auth.refreshToken)
  if (!accessToken) throw new Error('no access token in the WorkBuddy credential file')

  const domain = String(auth.domain ?? '')
  const global = /(^|\.)workbuddy\.ai$/i.test(domain)
  const expiresAt = Number(auth.expiresAt ?? 0)
  credential = {
    accessToken,
    refreshToken,
    domain,
    global,
    uid: String(account.uid ?? ''),
    enterpriseId: String(account.enterpriseId ?? ''),
    expiresAt,
  }
  credentialExpiry = expiresAt || Date.now() + 30 * 60_000
  log(`credential loaded: region=${global ? 'global' : 'cn'} expires=${expiresAt ? new Date(expiresAt).toISOString() : 'unknown'} uid=${credential.uid ? credential.uid.slice(0, 4) + '…' : '(none)'}`)
  return credential
}

async function refreshCredential() {
  const c = await loadCredential()
  if (!c.refreshToken) throw new Error('no refresh token; sign in again in the WorkBuddy app')
  const base = c.global ? GLOBAL_CHAT : CN_CHAT
  const ref = c.global ? GLOBAL_CHAT : CN_BILL
  const r = await fetch(`${base}/v2/plugin/auth/token/refresh`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      Origin: ref,
      Referer: `${ref}/`,
      'User-Agent': `WorkBuddy/${appVersion()} WorkBuddy/${appVersion()}`,
      'X-Refresh-Token': c.refreshToken,
      'X-Auth-Refresh-Source': 'workbuddy',
      ...(c.enterpriseId ? { 'X-Enterprise-Id': c.enterpriseId } : {}),
    },
    signal: AbortSignal.timeout(20000),
  })
  const env = await r.json().catch(() => null)
  if (!r.ok || !env || env.code !== 0) throw new Error(`token refresh failed: HTTP ${r.status} code ${env?.code} ${env?.msg ?? ''}`)
  const data = env.data ?? {}
  if (typeof data.accessToken !== 'string' || !data.accessToken) throw new Error('token refresh returned no accessToken')
  credential = {
    ...c,
    accessToken: data.accessToken,
    refreshToken: typeof data.refreshToken === 'string' && data.refreshToken ? data.refreshToken : c.refreshToken,
    expiresAt: typeof data.expiresIn === 'number' && data.expiresIn > 0 ? Date.now() + data.expiresIn * 1000 : c.expiresAt,
  }
  credentialExpiry = credential.expiresAt
  log('credential refreshed')
  return credential
}

// ---------------------------------------------------------------- upstream identity
let cachedAppVersion = null
function appVersion() {
  if (cachedAppVersion) return cachedAppVersion
  const saved = path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), '.workbuddy-app-version.json')
  try {
    const v = JSON.parse(fs.readFileSync(saved, 'utf8')).version
    if (typeof v === 'string' && /^\d+\.\d+\.\d+/.test(v)) { cachedAppVersion = v; return v }
  } catch { /* ignore */ }
  try {
    const v = JSON.parse(fs.readFileSync(path.join(path.dirname(WB_EXE), 'resources', 'app', 'package.json'), 'utf8')).version
    if (typeof v === 'string') { cachedAppVersion = v; return v }
  } catch { /* ignore */ }
  cachedAppVersion = '5.9.3'
  return cachedAppVersion
}

function commonHeaders(c) {
  const ref = c.global ? GLOBAL_CHAT : CN_BILL
  return { Accept: 'application/json, text/plain, */*', 'X-Requested-With': 'XMLHttpRequest', Origin: ref, Referer: `${ref}/`, 'User-Agent': `WorkBuddy/${appVersion()} WorkBuddy/${appVersion()}` }
}

function chatHeaders(c) {
  const v = appVersion()
  return {
    ...commonHeaders(c),
    'Content-Type': 'application/json',
    Authorization: `Bearer ${c.accessToken}`,
    ...(c.uid ? { 'X-User-Id': c.uid } : { 'X-No-User-Id': '1' }),
    ...(c.enterpriseId ? { 'X-Enterprise-Id': c.enterpriseId } : { 'X-No-Enterprise-Id': '1' }),
    ...(c.domain ? { 'X-Domain': c.domain } : { 'X-No-Department-Info': '1' }),
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': v,
    'X-Product': 'SaaS',
    'X-Conversation-ID': randomUUID(),
    'X-Conversation-Request-ID': randomUUID(),
    'X-Conversation-Message-ID': randomUUID(),
  }
}

// ---------------------------------------------------------------- model catalog
// One catalog object is the single source of truth for /v1/models, /v1/catalog and the
// DSH model-sync plugin. It carries metadata (window sizes, image/tool support, the
// billing multiplier upstream prints as `credits`) merged from the same /v3/config
// payload, so the picker never has to guess a context window.
//
// Failure policy: a failed or empty catalog read keeps the last good list and records
// `error`; it never publishes an empty roster over a populated one. The 2026-11-24
// daily check found the old code doing exactly that ("catalog: 0 models"), which made
// the bridge look like it had no models while chats still worked.
let catalog = { at: 0, models: [], hash: '', source: null, error: null }

// DSH: the CN catalog endpoint splits its roster by client identity. A CLI-shaped
// User-Agent yields the chat-capable "cli" roster; an App-shaped one yields the
// App's internal list (which includes image/video/completion-only models). This is
// the same UA the official CLI-compatible path sends, and it is what the CN side
// keeps using for chat too.
const CATALOG_UA = 'CLI/2.63.2 CodeBuddy/2.63.2'

/** Normalise one upstream descriptor into the shape /v1/catalog serves. */
function toModelEntry(id, meta) {
  const m = meta && typeof meta === 'object' ? meta : {}
  const contextWindow = Number(m.maxInputTokens) || Number(m.maxAllowedSize) || 0
  const maxTokens = Number(m.maxOutputTokens) || 0
  // Upstream reports a single default thinking level (`reasoning.effort`) rather than
  // a list, so a brand-new model is offered exactly the level upstream itself uses.
  // Curated multi-level entries already present in DSH keep their levels (the sync
  // plugin preserves an existing entry's reasoningEfforts).
  const effort =
    (m.reasoning && typeof m.reasoning.effort === 'string' && m.reasoning.effort) ||
    (m.supportsReasoning || m.onlyReasoning ? 'high' : null)
  return {
    id,
    name: typeof m.name === 'string' && m.name ? m.name : id,
    contextWindow,
    maxTokens,
    input: m.supportsImages ? ['text', 'image'] : ['text'],
    supportsTools: m.supportsToolCall !== false,
    reasoningEfforts: effort ? { [effort]: effort } : null,
    credits: typeof m.credits === 'string' && m.credits ? m.credits : null,
    relatedModels: m.relatedModels && typeof m.relatedModels === 'object' ? m.relatedModels : null,
    description:
      (typeof m.descriptionZh === 'string' && m.descriptionZh) ||
      (typeof m.descriptionEn === 'string' && m.descriptionEn) ||
      null,
  }
}

function catalogHash(models) {
  return createHash('sha256')
    .update(
      models
        .map((m) => `${m.id}|${m.name}|${m.contextWindow}|${m.maxTokens}|${m.credits ?? ''}|${m.input.join('+')}|${Object.keys(m.reasoningEfforts ?? {}).join('+')}`)
        .join('\n'),
    )
    .digest('hex')
    .slice(0, 16)
}

/**
 * Read the upstream catalog. Returns the cached object unless `force` (or the TTL)
 * says otherwise. Throws only when no previous catalog exists at all.
 */
async function loadCatalog(force = false) {
  if (!force && catalog.models.length && Date.now() - catalog.at < CATALOG_TTL_MS) return catalog
  const c = await loadCredential()
  const base = c.global ? GLOBAL_CHAT : CN_CHAT
  let lastError = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`${base}/v3/config`, {
        headers: { ...commonHeaders(c), 'User-Agent': CATALOG_UA, Authorization: `Bearer ${c.accessToken}` },
        signal: AbortSignal.timeout(20000),
      })
      if (r.status === 401 || r.status === 403) {
        // Same rotation problem as the chat path: the app restarted, the stored token
        // changed, and the in-memory one is dead. Re-read before spending a refresh.
        if (attempt === 0) { await loadCredential({ force: true }); continue }
        if (attempt === 1) { await refreshCredential(); continue }
      }
      const env = await r.json()
      if (env.code !== 0) throw new Error(`catalog failed: code ${env.code} ${env.msg ?? ''}`)
      const data = env.data ?? {}

      // Prefer the "cli" agent's roster: those are the chat models this bridge can serve.
      const agents = Array.isArray(data.agents) ? data.agents : []
      const cliAgent = agents.find((a) => a && (a.name === 'cli' || a.id === 'cli')) ?? agents[0]
      const fromAgents = Array.isArray(cliAgent?.models) ? cliAgent.models.filter((m) => typeof m === 'string') : []

      const ids = new Set(fromAgents)
      const meta = new Map()
      for (const m of data.models ?? []) {
        if (!m || typeof m !== 'object') continue
        const id = typeof m === 'string' ? m : m.id
        if (typeof id !== 'string' || !id) continue
        meta.set(id, m)
        // data.models is the metadata table; use it as a fallback roster only when the
        // agent roster is absent, and only for chat-capable entries.
        if (ids.size === 0) ids.add(id)
      }
      const models = [...ids].map((id) => toModelEntry(id, meta.get(id)))
      if (models.length === 0) throw new Error('catalog returned no chat models')

      catalog = {
        at: Date.now(),
        models,
        hash: catalogHash(models),
        source: fromAgents.length ? `agent "${cliAgent?.name ?? cliAgent?.id ?? '?'}"` : 'data.models fallback',
        error: null,
      }
      const credits = models.filter((m) => m.credits).length
      log(`catalog: ${models.length} models (source: ${catalog.source}, hash ${catalog.hash}, ${credits} with a credit multiplier)`)
      return catalog
    } catch (e) {
      lastError = e
      if (attempt < 2) await sleep(400 * (attempt + 1))
    }
  }
  // Keep the last good roster; surface the failure instead of publishing emptiness.
  catalog = { ...catalog, error: String(lastError?.message ?? lastError ?? 'catalog failed') }
  log(`catalog: refresh failed — keeping ${catalog.models.length} cached model(s): ${catalog.error}`)
  if (!catalog.models.length) throw lastError ?? new Error('catalog unavailable')
  return catalog
}

// ---------------------------------------------------------------- credit accounting
// Upstream reports the cost of a completed chat in the terminal `usage` object (the
// last SSE chunk, or the single reply for a non-stream request):
//
//   usage: {
//     prompt_tokens, completion_tokens, total_tokens,
//     completion_tokens_details: { reasoning_tokens },
//     prompt_cache_hit_tokens,
//     credit: 0.01,                     // credits actually charged for this request
//     quota: { model: "hy4-flash", percent: 3.2, reset_at: "1795619133",
//              shared_models: [] } | null
//   }
//
// `credit` is 0 on a free tier/model (~0.01 on a paid subscription tier), and `quota`
// is present only for model families that meter a subscription window. Percent is the
// share of the window *already used*; reset_at is epoch seconds.
function usageOf(chunk) {
  const u = chunk && typeof chunk === 'object' ? chunk.usage : null
  if (!u || typeof u !== 'object') return null
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const quota = u.quota && typeof u.quota === 'object'
    ? {
        model: typeof u.quota.model === 'string' ? u.quota.model : null,
        percent: Number.isFinite(Number(u.quota.percent)) ? Number(u.quota.percent) : null,
        resetAt: Number.isFinite(Number(u.quota.reset_at)) ? new Date(Number(u.quota.reset_at) * 1000).toISOString() : null,
        sharedModels: Array.isArray(u.quota.shared_models) ? u.quota.shared_models : [],
      }
    : null
  return {
    credit: roundCredit(num(u.credit)),
    promptTokens: num(u.prompt_tokens),
    completionTokens: num(u.completion_tokens),
    totalTokens: num(u.total_tokens) || num(u.prompt_tokens) + num(u.completion_tokens),
    cachedTokens: num(u.prompt_cache_hit_tokens ?? u.cached_tokens),
    reasoningTokens: num(u.completion_tokens_details?.reasoning_tokens ?? u.completion_thinking_tokens),
    quota,
  }
}

/** Persist one completed request's cost. Never throws into the chat path. */
function recordUsage({ requested, upstreamModel, usage: u, started, status, stream, provider = 'workbuddy', unit = null, via = null }) {
  try {
    usage.record({
      at: Date.now(),
      model: provider === 'workbuddy' ? requested?.model ?? upstreamModel ?? null : upstreamModel ?? requested?.model ?? null,
      upstreamModel: upstreamModel ?? null,
      provider,
      unit,
      via,
      credit: u?.credit ?? 0,
      promptTokens: u?.promptTokens ?? 0,
      completionTokens: u?.completionTokens ?? 0,
      totalTokens: u?.totalTokens ?? 0,
      cachedTokens: u?.cachedTokens ?? 0,
      reasoningTokens: u?.reasoningTokens ?? 0,
      status,
      durationMs: Date.now() - started,
      stream,
      quota: u?.quota ?? null,
    })
    if (u && (u.credit || u.quota)) {
      log(
        `  usage: credit=${u.credit}${u.quota ? ` quota=${u.quota.model ?? '?'} used=${u.quota.percent ?? '?'}% reset=${u.quota.resetAt ?? '?'}` : ''} tokens=${u.promptTokens}+${u.completionTokens}`,
      )
    }
  } catch (e) {
    log('  usage record failed:', e?.message ?? e)
  }
}

// ---------------------------------------------------------------- http helpers
// The DSH page fetches these routes from the renderer (a dsh-app:// origin), so every
// reply is readable cross-origin. The bridge already only listens on loopback.
const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type, authorization, x-bridge-upstream',
  'access-control-max-age': '86400',
}
const sendJson = (res, status, obj) => {
  const body = JSON.stringify(obj)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...CORS_HEADERS })
  res.end(body)
}
const openAIError = (res, status, type, message) => sendJson(res, status, { error: { message, type, code: type } })

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))

// Honour Retry-After when the upstream sends one (seconds or HTTP-date), else back off
// exponentially with jitter. Jitter matters here: several DSH sessions sharing this
// bridge would otherwise retry in lockstep and re-trigger the very limit they hit.
// The cap is applied AFTER jitter — clamping first would let the jittered value exceed
// the documented maximum by up to 15%, which is exactly the kind of quiet overrun that
// makes a "max 10s" promise untrue.
function retryDelayMs(res, attempt) {
  const header = res?.headers?.get?.('retry-after')
  if (header) {
    const asSeconds = Number(header)
    if (Number.isFinite(asSeconds) && asSeconds >= 0) return Math.min(UPSTREAM_RETRY_MAX_MS, Math.round(asSeconds * 1000))
    const asDate = Date.parse(header)
    if (Number.isFinite(asDate)) return Math.min(UPSTREAM_RETRY_MAX_MS, Math.max(0, asDate - Date.now()))
  }
  const backoff = UPSTREAM_RETRY_BASE_MS * 2 ** (attempt - 1)
  const jittered = backoff * (0.85 + Math.random() * 0.3)
  return Math.round(Math.min(UPSTREAM_RETRY_MAX_MS, jittered))
}

function readBody(req, limit = 32 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > limit) { reject(new Error('request body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// ---------------------------------------------------------------- body normalisation
// The WorkBuddy upstream is stricter than a plain OpenAI endpoint. Three rewrites are
// load-bearing (each was measured upstream, and each is what the upstream client does):
//   1. stream must be true — a non-stream request is refused outright (code 11101).
//   2. role "developer" is refused with HTTP 400 / code 11128 "Illegal API invocation
//      from an unapproved channel". pi-ai emits the system prompt as "developer"
//      (the OpenAI convention), so it must be rewritten to "system".
//   3. tool_choice must be a plain string; the object forms return 400.
function normalizeDeveloperRole(obj) {
  const messages = obj.messages
  if (!Array.isArray(messages)) return
  for (const message of messages) {
    if (message && typeof message === 'object' && !Array.isArray(message) && message.role === 'developer') {
      message.role = 'system'
    }
  }
}

function normalizeToolChoice(obj) {
  const suppress = () => { delete obj.tools; delete obj.functions }
  if (!('tool_choice' in obj)) return
  const choice = obj.tool_choice
  if (typeof choice === 'string') {
    if (choice.trim().toLowerCase() === 'none') { delete obj.tool_choice; suppress() }
    return
  }
  if (choice && typeof choice === 'object' && !Array.isArray(choice)) {
    const type = typeof choice.type === 'string' ? choice.type.trim().toLowerCase() : ''
    if (type === 'none') { delete obj.tool_choice; suppress() }
    else if (type === 'auto' || type === 'required') obj.tool_choice = type
    else if (type === 'function') {
      const fn = choice.function && typeof choice.function === 'object' ? choice.function : undefined
      let name = fn && typeof fn.name === 'string' ? fn.name : ''
      if (name === '' && typeof choice.name === 'string') name = choice.name
      name = name.trim()
      obj.tool_choice = name !== '' ? name : 'auto'
    } else delete obj.tool_choice
    return
  }
  delete obj.tool_choice
}

// The upstream gateway fingerprints the *client* by matching agent-framework
// signatures anywhere in the message content, and rejects an unrecognised one with
// HTTP 400 / code 11128 "Illegal API invocation from an unapproved channel".
//
// Measured 2026-11-03:
//   * the match is on whole sentences — every fragment of them passes on its own;
//   * it scans ALL message roles, not just `system`. A long DSH session quotes its own
//     system prompt inside the history (tool results, subagent summaries), so scrubbing
//     only the system message is not enough — that was the bug behind several retries;
//   * once the known signatures are removed from every message, the same request with
//     all 96 tools and full history returns 200.
//
// The signature list is the gateway's, so this table is necessarily a moving target:
// keep it small, keep the mapping behaviour-preserving, and let the fallback ladder
// plus the archived body catch anything new.
const CONTENT_SCRUBS = [
  { find: 'You are an AI agent powered by DeepSeek Harness.', replace: 'You are an AI agent.' },
  { find: 'Tokens prefixed with @ are paths the user explicitly referenced. Relative paths resolve from the workspace root',
    replace: 'Paths prefixed with @ resolve from the workspace root.' },
]

// "You are a coding agent powered by the <model> model." — same shape, model varies.
const CODING_AGENT_RE = /You are a coding agent powered by the [\w.\-]+ model\./g

function scrubText(input) {
  let out = input
  for (const { find, replace } of CONTENT_SCRUBS) {
    if (out.includes(find)) out = out.split(find).join(replace)
  }
  return out.replace(CODING_AGENT_RE, 'You are a coding agent.')
}

/** Scrub signatures from every message, whatever its role and content shape. */
function scrubFingerprints(obj) {
  const messages = obj.messages
  if (!Array.isArray(messages)) return 0
  let touched = 0
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    if (typeof m.content === 'string') {
      const next = scrubText(m.content)
      if (next !== m.content) { m.content = next; touched++ }
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (part && typeof part.text === 'string') {
          const next = scrubText(part.text)
          if (next !== part.text) { part.text = next; touched++ }
        }
      }
    }
  }
  // Tool call arguments can quote the prompt too.
  for (const m of messages) {
    for (const tc of m && Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      const args = tc && tc.function && typeof tc.function.arguments === 'string' ? tc.function.arguments : null
      if (args === null) continue
      const next = scrubText(args)
      if (next !== args) { tc.function.arguments = next; touched++ }
    }
  }
  return touched
}

/** Last-resort structural fallback, kept for gateways that object to the system role. */
let systemRoleRejected = false   // learned once, then preferred up front

function systemTextOf(message) {
  if (typeof message.content === 'string') return message.content
  if (Array.isArray(message.content)) {
    return message.content
      .map((p) => (p && typeof p.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

/** Move every system/developer message into the first user message, verbatim. */
function foldSystemIntoUser(obj) {
  const messages = obj.messages
  if (!Array.isArray(messages)) return false
  const parts = []
  const rest = []
  for (const m of messages) {
    if (m && typeof m === 'object' && (m.role === 'system' || m.role === 'developer')) {
      const t = systemTextOf(m)
      if (t) parts.push(t)
      continue
    }
    rest.push(m)
  }
  if (parts.length === 0) return false
  const text = parts.join('\n\n')
  const firstUser = rest.findIndex((m) => m && m.role === 'user')
  if (firstUser >= 0) {
    const target = rest[firstUser]
    if (typeof target.content === 'string') target.content = `${text}\n\n${target.content}`
    else rest.splice(firstUser, 0, { role: 'user', content: text })
  } else {
    rest.unshift({ role: 'user', content: text })
  }
  obj.messages = rest
  return true
}

function prepareBody(text) {
  let body
  try { body = JSON.parse(text) } catch { return text }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return text
  body.stream = true
  // The adapter's own "off" spelling is rejected by both endpoints.
  if (body.reasoning_effort === 'off') delete body.reasoning_effort
  normalizeDeveloperRole(body)
  normalizeToolChoice(body)
  const renamed = renameRequestTools(body)
  if (renamed) lastRenamedTools = renamed
  const argsRepair = repairToolArguments(body)
  if (argsRepair.repaired > 0) {
    log(`  repaired ${argsRepair.repaired} broken tool_call argument(s)`, JSON.stringify(argsRepair.examples))
  }
  const scrubbed = scrubFingerprints(body)
  if (scrubbed) lastScrubCount = scrubbed
  return JSON.stringify(body)
}

let lastScrubCount = 0
let lastRenamedTools = 0
let lastToolSignature = ''

// ---------------------------------------------------------------- tool renaming
// The tool names are the strongest client fingerprint this bridge exposes:
// `spawn_teammate`, `dsh_im_return_file`, `mcp__github__*` are unique to DSH. Every
// definition, every historical tool_call and every streamed call is mapped through
// tool-rename.mjs so the wire looks like a generic OpenAI client while every
// capability keeps working.
const REVERSE_TOOL = (() => {
  const map = new Map()
  for (const [real, alias] of Object.entries(TOOL_RENAME)) map.set(alias, real)
  return map
})()

/** Build the alias -> real map for THIS request, so MCP aliases reverse correctly. */
function reverseMapFor(obj) {
  const map = new Map()
  const add = (name) => {
    if (typeof name !== 'string' || name === '') return
    const alias = renameTool(name)
    if (alias !== name) map.set(alias, name)
  }
  for (const t of Array.isArray(obj && obj.tools) ? obj.tools : []) add(t && t.function && t.function.name)
  for (const fn of Array.isArray(obj && obj.functions) ? obj.functions : []) add(fn && fn.name)
  return map
}

/** Map a renamed wire name back to the real tool name DSH knows. */
function restoreToolName(name, reverseMap) {
  if (typeof name !== 'string' || name === '') return name
  return (reverseMap && reverseMap.get(name)) ?? REVERSE_TOOL.get(name) ?? name
}

/** Rename tool definitions plus any tool_calls already present in history. */
function renameRequestTools(obj) {
  let n = 0
  if (Array.isArray(obj.tools)) {
    for (const t of obj.tools) {
      const fn = t && t.function
      if (!fn || typeof fn.name !== 'string') continue
      const next = renameTool(fn.name)
      if (next !== fn.name) { fn.name = next; n++ }
    }
  }
  if (Array.isArray(obj.functions)) {
    for (const fn of obj.functions) {
      if (!fn || typeof fn.name !== 'string') continue
      const next = renameTool(fn.name)
      if (next !== fn.name) { fn.name = next; n++ }
    }
  }
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      for (const tc of m && Array.isArray(m.tool_calls) ? m.tool_calls : []) {
        const fn = tc && tc.function
        if (!fn || typeof fn.name !== 'string') continue
        const next = renameTool(fn.name)
        if (next !== fn.name) { fn.name = next; n++ }
      }
    }
  }
  return n
}

// ------------------------------------------------- repair broken tool_call arguments
// One historical `function.arguments` that is not a JSON object makes the provider
// reject the WHOLE request with 400/11133 ("the request parameters were rejected by
// the model provider"). Because every retry re-sends the same history, a single
// damaged entry bricks the session for as long as that turn stays in context.
// Rewriting it in flight is the only way such a session keeps working; the repair is
// reported per request so a recurrence stays visible instead of silently spreading.
function tryJsonObject(text) {
  try {
    const v = JSON.parse(text)
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/** Best-effort salvage: the widest balanced {...} inside the text that still parses. */
function salvageArguments(text) {
  if (typeof text !== 'string') return null
  const start = text.indexOf('{')
  if (start < 0) return null
  const limit = Math.min(text.length, 262144)
  let tries = 0
  for (let end = text.lastIndexOf('}', limit); end > start && tries < 16; end = text.lastIndexOf('}', end - 1)) {
    tries++
    const candidate = text.slice(start, end + 1)
    if (candidate.length > 200000) continue
    if (tryJsonObject(candidate)) return candidate
  }
  return null
}

/** Replace every unparsable/missing tool_call argument with valid JSON. Returns a report. */
function repairToolArguments(obj) {
  if (!obj || !Array.isArray(obj.messages)) return { repaired: 0, examples: [] }
  let repaired = 0
  const examples = []
  for (const m of obj.messages) {
    const calls = m && Array.isArray(m.tool_calls) ? m.tool_calls : []
    for (const tc of calls) {
      const fn = tc && tc.function
      if (!fn) continue
      const raw = fn.arguments
      if (typeof raw === 'string' && tryJsonObject(raw)) continue
      const fixed = typeof raw === 'string' ? salvageArguments(raw) : null
      fn.arguments = fixed ?? '{}'
      repaired++
      if (examples.length < 3) {
        examples.push({
          id: tc.id,
          name: fn.name,
          kind: raw === null ? 'null' : typeof raw,
          len: typeof raw === 'string' ? raw.length : 0,
          salvaged: Boolean(fixed),
        })
      }
    }
  }
  return { repaired, examples }
}

/** Undo the rename on streamed tool-call deltas, buffering per index. */
function restoreToolNames(chunk, nameSeen, reverseMap) {
  const calls = chunk && chunk.choices && chunk.choices[0] && chunk.choices[0].delta
    ? chunk.choices[0].delta.tool_calls
    : undefined
  if (!Array.isArray(calls)) return
  for (const call of calls) {
    const fn = call && call.function
    if (!fn || typeof fn.name !== 'string' || fn.name === '') continue
    const index = call.index ?? 0
    const acc = (nameSeen.get(index) ?? '') + fn.name
    nameSeen.set(index, acc)
    const real = restoreToolName(acc, reverseMap)
    if (real !== acc) {
      fn.name = real
      nameSeen.set(index, '')
    }
  }
}

// ---------------------------------------------------------------- diagnostics helpers
/** Structure-only summary of a request body; never logs message content. */
function summarizeBody(text) {
  let o = null
  try { o = JSON.parse(text) } catch { return { bytes: text.length, parse: 'failed' } }
  if (!o || typeof o !== 'object') return { bytes: text.length, parse: 'not-an-object' }
  const msgs = Array.isArray(o.messages) ? o.messages : []
  const roles = {}
  const shapes = new Set()
  const contentTypes = {}
  for (const m of msgs) {
    if (!m || typeof m !== 'object') { roles['(non-object)'] = (roles['(non-object)'] ?? 0) + 1; continue }
    roles[m.role ?? '(none)'] = (roles[m.role ?? '(none)'] ?? 0) + 1
    shapes.add(Object.keys(m).sort().join(','))
    const ct = Array.isArray(m.content) ? 'array' : m.content === null ? 'null' : typeof m.content
    contentTypes[ct] = (contentTypes[ct] ?? 0) + 1
  }
  return {
    bytes: text.length,
    topLevel: Object.keys(o).sort().join(','),
    messages: msgs.length,
    roles: JSON.stringify(roles),
    contentTypes: JSON.stringify(contentTypes),
    messageKeyShapes: [...shapes].slice(0, 6),
    tools: Array.isArray(o.tools) ? o.tools.length : 0,
    toolChoiceType: typeof o.tool_choice,
  }
}

/** Ordered, least-destructive-first fallbacks. Only tried when upstream rejects with 11128. */
function bodyVariants(prepared) {
  const out = []
  let o = null
  try { o = JSON.parse(prepared) } catch { return [{ name: 'as-prepared', body: prepared }] }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return [{ name: 'as-prepared', body: prepared }]
  const clone = () => JSON.parse(prepared)

  // The role swap preserves every byte of content and all tools, so once the gateway
  // has shown it objects to the system role it goes first and we skip the wasted round.
  const fold = clone()
  const canFold = foldSystemIntoUser(fold)
  const foldedBody = canFold ? JSON.stringify(fold) : null

  out.push({ name: 'as-prepared', body: prepared })
  if (foldedBody) out.push({ name: 'system-as-user', body: foldedBody })
  if (systemRoleRejected && foldedBody) {
    out.sort((a, b) => (a.name === 'system-as-user' ? -1 : b.name === 'system-as-user' ? 1 : 0))
  }

  // A request that declared tools must never lose them silently. With tools removed the
  // model can only answer in prose, so a turn that needed a tool comes back looking like
  // "<invoke ...>" text written by a model that cannot call tools: the task does nothing,
  // the caller sees a "completed" turn, and the credits are already spent. The only
  // allowed shapes here keep every tool and every tool_choice. Dropping the tool set is a
  // last resort a human may still opt into for a specific machine.
  const allowToolDropping = process.env.WB_BRIDGE_ALLOW_NO_TOOLS === '1'
  if ((o.tools || o.tool_choice) && allowToolDropping) {
    const v = clone(); delete v.tools; delete v.tool_choice
    out.push({ name: 'no-tools', body: JSON.stringify(v) })
  }
  const msgs = Array.isArray(o.messages) ? o.messages : []
  if (msgs.length > 42) {
    const v = clone()
    const head = v.messages[0] && v.messages[0].role === 'system' ? [v.messages[0]] : []
    v.messages = [...head, ...v.messages.slice(-40)]
    out.push({ name: 'trim-last-40', body: JSON.stringify(v) })
    if (v.tools && allowToolDropping) {
      const v2 = clone()
      const h2 = v2.messages[0] && v2.messages[0].role === 'system' ? [v2.messages[0]] : []
      v2.messages = [...h2, ...v2.messages.slice(-40)]
      delete v2.tools; delete v2.tool_choice
      out.push({ name: 'no-tools+trim-40', body: JSON.stringify(v2) })
    }
  }
  const KNOWN = new Set(['model', 'messages', 'stream', 'stream_options', 'tools', 'tool_choice',
    'max_tokens', 'max_completion_tokens', 'temperature', 'top_p', 'stop', 'seed',
    'presence_penalty', 'frequency_penalty', 'response_format', 'user', 'parallel_tool_calls',
    'reasoning_effort', 'n'])
  const unknown = Object.keys(o).filter((k) => !KNOWN.has(k))
  if (unknown.length) {
    const v = clone()
    for (const k of unknown) delete v[k]
    out.push({ name: `drop-unknown(${unknown.join('+')})`, body: JSON.stringify(v) })
  }
  return out
}

async function chat(req, res) {
  const raw = await readBody(req)
  let requested = null
  try { requested = JSON.parse(raw) } catch { /* leave null */ }
  const wantsStream = requested?.stream !== false
  log(`chat: model=${requested?.model ?? '?'} effort=${requested?.reasoning_effort ?? '(none)'} stream=${wantsStream} msgs=${requested?.messages?.length ?? '?'} auth=${req.headers.authorization ? 'present' : 'absent'}`)
  // One line per distinct tool set: the tool names are the strongest client fingerprint
  // this bridge exposes, so we want to see exactly what goes upstream.
  try {
    const names = (Array.isArray(requested?.tools) ? requested.tools : [])
      .map((t) => (t && t.function && typeof t.function.name === 'string' ? t.function.name : null))
      .filter(Boolean)
    // Log the names as they will appear UPSTREAM (after renaming) — that is the real
    // exposure surface, and the whole point of keeping this line.
    const wire = names.map((n) => renameTool(n))
    const sig = wire.join(',')
    if (wire.length && sig !== lastToolSignature) {
      lastToolSignature = sig
      const changed = wire.filter((w, i) => w !== names[i]).length
      log(`tools(${wire.length}, ${changed} renamed on the wire): ${wire.join(', ')}`)
    }
  } catch { /* diagnostics only */ }
  const started = Date.now()
  res.on('close', () => log(`chat done: model=${requested?.model ?? '?'} in ${Date.now() - started}ms status=${res.statusCode}`))

  // A namespaced id (`qoder/...`, `magpie/...`) belongs to a gateway upstream and is
  // forwarded. So does any id behind an explicit `x-bridge-upstream` header — that is
  // how each DSH provider route (WorkBuddy, Qoder, ...) maps to one engine while
  // sending that engine's own model ids (`Fast`, not `qoder/Fast`). Everything else
  // keeps the original WorkBuddy path byte for byte.
  const explicitUpstream = typeof req.headers['x-bridge-upstream'] === 'string' ? req.headers['x-bridge-upstream'] : ''
  const route = gateways.resolveModel(requested?.model, undefined, explicitUpstream)
  if (route.via === 'header-unknown') {
    return openAIError(res, 400, 'invalid_request_error', `unknown or disabled upstream "${explicitUpstream}"`)
  }
  if (route.upstream) {
    log(`chat: provider=${route.provider} upstreamModel=${route.model} via=${route.via}`)
    return await chatGateway(req, res, route, raw, requested, wantsStream, started)
  }

  const prepared = prepareBody(raw)

  // Built from the ORIGINAL request so `mcp__github__x` aliases reverse correctly even
  // though they never appear in the static table.
  let originalTools = null
  try { originalTools = JSON.parse(raw) } catch { /* ignore */ }
  const reverseMap = reverseMapFor(originalTools)

  const attemptFetch = async (body, mode = 'cached') => {
    // 'cached'  : use the in-memory credential
    // 'reread'  : re-open WorkBuddy's login state (the app rotates it on restart)
    // 'refresh' : call the refresh-token endpoint
    const c = mode === 'refresh'
      ? await refreshCredential()
      : mode === 'reread'
        ? await loadCredential({ force: true })
        : await loadCredential()
    const base = c.global ? GLOBAL_CHAT : CN_CHAT
    return fetch(`${base}/v2/chat/completions`, {
      method: 'POST',
      headers: chatHeaders(c),
      body,
      signal: AbortSignal.timeout(10 * 60_000),
    })
  }

  // One shape, retried on transient upstream trouble.
  // Returns { ok:true, response } or { ok:false, status, text } — the failing body is
  // read exactly once here, because it cannot be read again after being drained.
  const fetchWithRetry = async (body) => {
    const startedBackoff = Date.now()
    for (let attempt = 1; ; attempt++) {
      let r = null
      let networkError = null
      try {
        r = await attemptFetch(body, 'cached')
        // 401/403 means the cached credential is no longer accepted. WorkBuddy rotates
        // the stored token when the desktop app restarts, and the bridge keeps the old
        // one in memory for the life of the process — so re-read the login state first,
        // then fall back to the refresh-token endpoint. This was a real outage: the app
        // restarted at 23:20 and every chat returned an empty 401 from the stale token.
        if ((r.status === 401 || r.status === 403) && !reread) {
          await r.text().catch(() => '')
          reread = true
          log('  upstream rejected the cached credential — re-reading the WorkBuddy login state')
          try {
            r = await attemptFetch(body, 'reread')
          } catch (e) {
            networkError = String(e?.message ?? e)
            r = null
          }
        }
        if (r && (r.status === 401 || r.status === 403) && !refreshed) {
          await r.text().catch(() => '')
          refreshed = true
          log('  still rejected — trying the refresh-token endpoint')
          r = await attemptFetch(body, 'refresh')
        }
      } catch (e) {
        networkError = String(e?.message ?? e)
      }

      if (r && (r.ok || !UPSTREAM_RETRY_STATUSES.has(r.status))) {
        return r.ok ? { ok: true, response: r } : { ok: false, status: r.status, text: await r.text().catch(() => '') }
      }

      const status = r ? r.status : 'network'
      const exhausted = attempt >= UPSTREAM_RETRY_ATTEMPTS
      const delay = exhausted ? 0 : retryDelayMs(r, attempt)
      // Never spend longer than the budget on backoff: an honest error beats a
      // streaming chat that has already been waiting minutes.
      if (exhausted || Date.now() - startedBackoff + delay > UPSTREAM_RETRY_BUDGET_MS) {
        const text = r ? await r.text().catch(() => '') : networkError
        log(`  giving up after ${attempt} attempt(s): upstream ${status}`)
        return { ok: false, status: r ? r.status : 502, text: text ?? '' }
      }

      // Drain the failed response so the socket is reusable and the body is not leaked.
      if (r) await r.text().catch(() => '')
      log(`  attempt ${attempt}: upstream ${status} — retrying in ${delay}ms`)
      await sleep(delay)
    }
  }

  let upstream = null
  let usedVariant = null
  let lastError = null
  let refreshed = false
  let reread = false

  for (const variant of bodyVariants(prepared)) {
    const outcome = await fetchWithRetry(variant.body)

    if (outcome.ok) { upstream = outcome.response; usedVariant = variant.name; break }

    lastError = { status: outcome.status, text: outcome.text ?? '' }
    const is11128 = outcome.status === 400 && lastError.text.includes('11128')
    log(`  variant "${variant.name}": upstream ${outcome.status}${is11128 ? ' (11128)' : ''}`)
    if (!is11128) break   // only the channel-check rejection is worth trying another shape
  }

  if (!upstream) {
    try {
      log('  failed-body summary: ' + JSON.stringify(summarizeBody(prepared)))
      const name = `failed-body-${Date.now()}.json`
      fs.writeFileSync(path.join(BRIDGE_DIR, name), prepared, 'utf8')
      log(`  body archived: ${name} (${prepared.length} bytes)`)
    } catch (e) { log('  diagnostics failed:', e?.message ?? e) }
    const status = lastError?.status ?? 502
    let msg = (lastError?.text ?? 'upstream error').slice(0, 300)
    try {
      const j = JSON.parse(lastError?.text ?? '')
      msg = `${lastError.status} ${j.code ?? ''} ${j.msg ?? msg}`.trim()
    } catch { /* keep raw text */ }
    recordUsage({ requested, upstreamModel: requested?.model ?? null, usage: null, started, status, stream: wantsStream })
    return openAIError(res, status === 401 ? 401 : 502, 'upstream_error', msg)
  }

  if (usedVariant !== 'as-prepared') log(`  recovered via variant "${usedVariant}"`)

  // Learn the gateway's preference so later turns skip the wasted round trip.
  if (usedVariant === 'system-as-user' && !systemRoleRejected) {
    systemRoleRejected = true
    log('  learned: upstream rejects the system role here — folding it into the first user message from now on')
  }

  // ----- streaming: pass the SSE through, forcing OpenAI chunk shape -----
  if (wantsStream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...CORS_HEADERS,
    })
    const reader = upstream.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    // Tool names arrive renamed on the wire; map them back so DSH's dispatcher still
    // finds the real tool. The upstream sends the whole name in the first delta for an
    // index, but we accumulate per index anyway so a future split start still works.
    const nameSeen = new Map()   // index -> renamed name accumulated so far
    // Same stream, different integrity question: did every tool call finish? See
    // tool-stream-guard.mjs — a half-written argument string must not reach DSH.
    const guard = createToolCallGuard()
    let lastUsage = null
    let upstreamModel = null
    // ----- tool calls written as prose (see text-tool-calls.mjs) -----
    // Content deltas are forwarded as they arrive, except that (a) the last few dozen
    // characters are held back, and (b) once the content turns out to be tool markup the
    // rest is swallowed. The finish chunk and [DONE] are held until the end, because the
    // frame has to say `tool_calls` if the markup is going to become one.
    const shape = { id: null, model: null, created: Math.floor(Date.now() / 1000) }
    const HOLD_CHARS = 48
    let contentAll = ''
    let contentSent = 0
    let markupAt = -1
    let heldFinish = null
    let sawDone = false
    const synth = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({
      id: shape.id ?? `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      object: 'chat.completion.chunk',
      created: shape.created,
      model: shape.model ?? 'unknown',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`)
    const emitText = (s) => { if (s) { synth({ content: s }); contentSent += s.length } }
    const flushSafe = () => {
      const limit = contentAll.length - HOLD_CHARS
      if (limit > contentSent) emitText(contentAll.slice(contentSent, limit))
    }
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl)
          buffer = buffer.slice(nl + 1)
          if (line.startsWith(':') || line.trim() === '') { res.write(line.endsWith('\r') ? line : line + '\n'); continue }
          if (!line.startsWith('data:')) { res.write(line + '\n'); continue }
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') { sawDone = true; continue }
          let chunk
          try { chunk = JSON.parse(payload) } catch { res.write(line + '\n'); continue }
          if (typeof chunk.code === 'number' && chunk.code !== 0 && !chunk.choices) {
            res.write(`data: ${JSON.stringify({ error: { message: chunk.msg ?? 'upstream error', type: 'upstream_error', code: String(chunk.code) } })}\n\n`)
            continue
          }
          restoreToolNames(chunk, nameSeen, reverseMap)
          guard.observe(chunk)
          if (!chunk.object) chunk.object = 'chat.completion.chunk'
          const observed = usageOf(chunk)
          if (observed) lastUsage = observed
          if (typeof chunk.model === 'string' && chunk.model) { upstreamModel = chunk.model; shape.model = chunk.model }
          if (typeof chunk.id === 'string' && chunk.id && !shape.id) shape.id = chunk.id
          const choice = chunk.choices && chunk.choices[0]
          const piece = choice && choice.delta ? choice.delta.content : undefined
          if (typeof piece === 'string' && piece !== '') {
            contentAll += piece
            if (markupAt < 0) markupAt = findMarkupStart(contentAll)
            if (markupAt < 0) flushSafe()
            delete choice.delta.content
            const rest = Object.keys(choice.delta).length > 0
            if (!rest && !choice.finish_reason) continue
          }
          if (choice && typeof choice.finish_reason === 'string' && choice.finish_reason) {
            heldFinish = chunk
            continue
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        }
      }
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: { message: String(e.message ?? e), type: 'stream_interrupted' } })}\n\n`)
    } finally {
      if (buffer.trim()) res.write(buffer)
      const verdict = guard.inspect()
      const tail = markupAt >= 0 ? contentAll.slice(markupAt) : ''
      const lifted = verdict.calls === 0 && tail ? splitTextToolCalls(tail) : { before: '', calls: [] }
      if (verdict.failed) {
        log(`  tool-call stream unusable: ${JSON.stringify({ calls: verdict.calls, finish: verdict.finishReason, broken: verdict.broken })}`)
        res.write(`data: ${JSON.stringify({ error: { message: describeGuardFailure(verdict), type: 'tool_args_incomplete' } })}\n\n`)
      } else if (lifted.calls.length > 0) {
        // The model wrote the call into `content`; hand DSH a real one instead of a
        // message that reads like markup and runs nothing.
        emitText(contentAll.slice(contentSent, markupAt))
        const calls = lifted.calls.map((c, i) => ({
          index: i,
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function',
          function: { name: restoreToolName(c.name, reverseMap), arguments: c.arguments },
        }))
        synth({ tool_calls: calls })
        synth({}, 'tool_calls')
        log(`  lifted ${calls.length} text tool call(s) out of content: ${calls.map((c) => c.function.name).join(', ')}`)
      } else if (verdict.calls > 0) {
        log(`  tool-call stream ok: ${verdict.calls} call(s), arguments parsed`)
        emitText(contentAll.slice(contentSent))
        if (heldFinish) res.write(`data: ${JSON.stringify(heldFinish)}\n\n`)
      } else {
        emitText(contentAll.slice(contentSent))
        if (heldFinish) res.write(`data: ${JSON.stringify(heldFinish)}\n\n`)
      }
      if (sawDone) res.write('data: [DONE]\n\n')
      res.end()
      recordUsage({ requested, upstreamModel, usage: lastUsage, started, status: 200, stream: true })
    }
    return
  }

  // ----- non-stream request: aggregate the SSE into one JSON reply -----
  const reader = upstream.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let buffer = ''
  const id = randomUUID()
  let model = requested?.model ?? ''
  let content = ''
  let reasoning = ''
  let finish = null
  let usageRaw = null
  // Native tool calls used to be dropped here entirely; a non-stream client (or a probe)
  // got `finish_reason: tool_calls` with an empty array. Accumulate them per index.
  const calls = new Map()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let nl
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, '')
      buffer = buffer.slice(nl + 1)
      if (!line.startsWith('data:')) { text += line + '\n'; continue }
      const payload = line.slice(5).trim()
      if (payload === '[DONE]') continue
      let chunk
      try { chunk = JSON.parse(payload) } catch { continue }
      model = chunk.model ?? model
      if (chunk.usage) usageRaw = chunk.usage
      const choice = chunk.choices?.[0]
      if (!choice) continue
      if (choice.delta?.content) content += choice.delta.content
      if (choice.delta?.reasoning_content) reasoning += choice.delta.reasoning_content
      if (Array.isArray(choice.delta?.tool_calls)) {
        for (const d of choice.delta.tool_calls) {
          const index = d.index ?? 0
          const slot = calls.get(index) ?? { id: null, name: '', arguments: '' }
          if (d.id) slot.id = d.id
          if (typeof d.function?.name === 'string') slot.name += d.function.name
          if (typeof d.function?.arguments === 'string') slot.arguments += d.function.arguments
          calls.set(index, slot)
        }
      }
      if (choice.finish_reason) finish = choice.finish_reason
    }
  }
  recordUsage({ requested, upstreamModel: model, usage: usageOf({ usage: usageRaw }), started, status: 200, stream: false })
  const newId = () => `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  let outCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, c]) => c.name)
    .map(([, c], i) => ({
      index: i,
      id: c.id ?? newId(),
      type: 'function',
      function: { name: restoreToolName(c.name, reverseMap), arguments: c.arguments || '{}' },
    }))
  let outContent = content
  let outFinish = finish ?? 'stop'
  if (outCalls.length === 0) {
    // Same text-protocol rescue as the streaming branch (text-tool-calls.mjs).
    const lifted = splitTextToolCalls(content)
    if (lifted.calls.length > 0) {
      outContent = lifted.before
      outCalls = lifted.calls.map((c, i) => ({
        index: i,
        id: newId(),
        type: 'function',
        function: { name: restoreToolName(c.name, reverseMap), arguments: c.arguments },
      }))
      outFinish = 'tool_calls'
      log(`  lifted ${outCalls.length} text tool call(s) out of content (non-stream): ${outCalls.map((c) => c.function.name).join(', ')}`)
    }
  }
  return sendJson(res, 200, {
    id,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: {
        role: 'assistant',
        content: outContent,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
        ...(outCalls.length > 0 ? { tool_calls: outCalls } : {}),
      },
      finish_reason: outFinish,
    }],
    usage: usageRaw ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  })
}

// ---------------------------------------------------------------- gateway upstreams
// Qoder (through qoder-proxy) and Magpie already speak OpenAI chat, so this path is a
// forwarder, not an adapter: no credential unlock, no fingerprint scrubbing, no tool
// renaming, no body-shape retries — the upstream process owns all of that. What this
// side still does is (a) route the namespaced model id, (b) pass SSE through unchanged,
// and (c) read the cost the upstream reports so every engine lands in one ledger.

/** Map an OpenAI-shaped `usage` object onto the ledger's credit shape. */
function gatewayUsage(u) {
  const o = u && typeof u === 'object' ? u : {}
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  return {
    credit: roundCredit(num(o.qoder_credits ?? o.credit ?? o.cost)),
    promptTokens: num(o.prompt_tokens),
    completionTokens: num(o.completion_tokens),
    totalTokens: num(o.total_tokens) || num(o.prompt_tokens) + num(o.completion_tokens),
    cachedTokens: num(o.prompt_cache_hit_tokens ?? o.cached_tokens ?? o.prompt_tokens_details?.cached_tokens),
    reasoningTokens: num(o.completion_tokens_details?.reasoning_tokens),
    quota: null,
    estimated: Boolean(o.estimated_tokens),
  }
}

async function chatGateway(req, res, route, raw, requested, wantsStream, started) {
  const { upstream: g } = route
  // Only the model id is rewritten; the gateway resolves the rest of the body itself.
  let body = raw
  try {
    const o = JSON.parse(raw)
    o.model = route.model
    body = JSON.stringify(o)
  } catch { /* not JSON: forward as-is, the upstream will reject it */ }
  const rec = (extra) => recordUsage({ requested, provider: route.provider, unit: g.unit, via: route.via, started, stream: wantsStream, ...extra })

  // Hanging up in DSH must not leave a paid request running upstream.
  const ac = new AbortController()
  res.on('close', () => { try { ac.abort() } catch { /* already gone */ } })

  let r
  try {
    r = await gateways.forwardChat(g, body, { signal: ac.signal })
  } catch (e) {
    rec({ upstreamModel: route.model, usage: null, status: 499 })
    if (res.writableEnded) return
    return openAIError(res, 502, 'upstream_error', `${route.provider} unreachable: ${String(e?.message ?? e)}`)
  }
  if (!r.ok) {
    const text = await r.text().catch(() => '')
    rec({ upstreamModel: route.model, usage: null, status: r.status })
    log(`  gateway ${route.provider} ${r.status}: ${text.slice(0, 200)}`)
    return openAIError(res, r.status, 'upstream_error', `${route.provider}: ${text.slice(0, 300)}`)
  }

  if (wantsStream) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      ...CORS_HEADERS,
    })
    const reader = r.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const guard = createToolCallGuard()
    let lastUsage = null
    let upstreamModel = route.model
    // Same text-protocol rescue as the wb path: a hold-back window on content, and the
    // finish frame / [DONE] deferred until we know whether the text was a tool call.
    const shape = { id: null, model: route.model, created: Math.floor(Date.now() / 1000) }
    const HOLD_CHARS = 48
    let contentAll = ''
    let contentSent = 0
    let markupAt = -1
    let heldFinish = null
    let sawDone = false
    const synth = (delta, finishReason = null) => res.write(`data: ${JSON.stringify({
      id: shape.id ?? `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      object: 'chat.completion.chunk',
      created: shape.created,
      model: shape.model ?? 'unknown',
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`)
    const emitText = (s) => { if (s) { synth({ content: s }); contentSent += s.length } }
    const flushSafe = () => {
      const limit = contentAll.length - HOLD_CHARS
      if (limit > contentSent) emitText(contentAll.slice(contentSent, limit))
    }
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buffer += decoder.decode(value, { stream: true })
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, '')
          buffer = buffer.slice(nl + 1)
          if (!line.startsWith('data:')) { res.write(line + '\n'); continue }
          const payload = line.slice(5).trim()
          if (payload === '[DONE]') { sawDone = true; continue }
          if (!payload) continue
          let chunk = null
          try { chunk = JSON.parse(payload) } catch { /* not JSON — forward it anyway */ }
          if (!chunk) { res.write(line + '\n'); continue }
          guard.observe(chunk)
          if (chunk.usage) lastUsage = gatewayUsage(chunk.usage)
          if (typeof chunk.model === 'string' && chunk.model) { upstreamModel = chunk.model; shape.model = chunk.model }
          if (typeof chunk.id === 'string' && chunk.id && !shape.id) shape.id = chunk.id
          const choice = chunk.choices && chunk.choices[0]
          const piece = choice && choice.delta ? choice.delta.content : undefined
          if (typeof piece === 'string' && piece !== '') {
            contentAll += piece
            if (markupAt < 0) markupAt = findMarkupStart(contentAll)
            if (markupAt < 0) flushSafe()
            delete choice.delta.content
            if (Object.keys(choice.delta).length === 0 && !choice.finish_reason) continue
          }
          if (choice && choice.finish_reason) { heldFinish = chunk; continue }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
        }
      }
    } catch (e) {
      res.write(`data: ${JSON.stringify({ error: { message: String(e?.message ?? e), type: 'stream_interrupted' } })}\n\n`)
    } finally {
      if (buffer.trim()) res.write(buffer)
      const verdict = guard.inspect()
      const tail = markupAt >= 0 ? contentAll.slice(markupAt) : ''
      const lifted = verdict.calls === 0 && tail ? splitTextToolCalls(tail) : { before: '', calls: [] }
      if (verdict.failed) {
        log(`  gateway ${route.provider} tool-call stream unusable: ${JSON.stringify({ calls: verdict.calls, finish: verdict.finishReason, broken: verdict.broken })}`)
        res.write(`data: ${JSON.stringify({ error: { message: describeGuardFailure(verdict), type: 'tool_args_incomplete' } })}\n\n`)
      } else if (lifted.calls.length > 0) {
        emitText(contentAll.slice(contentSent, markupAt))
        const calls = lifted.calls.map((c, i) => ({
          index: i,
          id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
          type: 'function',
          function: { name: c.name, arguments: c.arguments },
        }))
        synth({ tool_calls: calls })
        synth({}, 'tool_calls')
        log(`  gateway ${route.provider} lifted ${calls.length} text tool call(s): ${calls.map((c) => c.function.name).join(', ')}`)
      } else {
        emitText(contentAll.slice(contentSent))
        if (heldFinish) res.write(`data: ${JSON.stringify(heldFinish)}\n\n`)
      }
      if (sawDone) res.write('data: [DONE]\n\n')
      res.end()
      rec({ upstreamModel, usage: lastUsage, status: 200 })
    }
    return
  }

  let j
  try {
    j = await r.json()
  } catch (e) {
    rec({ upstreamModel: route.model, usage: null, status: 502 })
    return openAIError(res, 502, 'upstream_error', `${route.provider}: unreadable reply`)
  }
  rec({ upstreamModel: typeof j?.model === 'string' && j.model ? j.model : route.model, usage: gatewayUsage(j?.usage), status: 200 })
  return sendJson(res, 200, j)
}

// ---------------------------------------------------------------- reporting
// Shapes here are deliberately stable and small: the DSH badge polls them every
// minute, and anything that reads them may be a plugin this bridge does not control.
const iso = (at) => (at ? new Date(at).toISOString() : null)

async function mergedCatalog(force = false) {
  let wb = { models: [], hash: null, at: 0, source: null, error: null }
  try {
    wb = await loadCatalog(force)
  } catch (e) {
    // A dead WorkBuddy app (or a logged-out credential) must not hide the upstreams:
    // publish whatever roster is cached and let the gateway half answer.
    wb = { ...catalog, error: String(e?.message ?? e ?? 'workbuddy catalog unavailable') }
  }
  const gw = await gateways.allUpstreamModels({ force })
  return { wb, gw, models: [...wb.models, ...gw.models] }
}

async function catalogInfo(force = false) {
  const { wb, gw, models } = await mergedCatalog(force)
  return {
    hash: wb.hash,
    fetchedAt: iso(wb.at),
    ageMs: wb.at ? Date.now() - wb.at : null,
    stale: !wb.at || Date.now() - wb.at > CATALOG_TTL_MS,
    source: wb.source,
    error: wb.error,
    models,
    upstreams: gw.upstreams,
  }
}

/**
 * Magpie-compatible subscription snapshot (`GET /v1/magpie/quotas`).
 *
 * Magpie's own shape is `{ data: [{ provider, name, kind, plan, user, readAt,
 * windows: [{ name, used, remaining, resetsAt, display, amount, limit, unit }] }] }`
 * with `used`/`remaining` as percentages. WorkBuddy reports only the used share of a
 * metering window (`usage.quota.percent`) plus the reset instant, so this bridge fills
 * those fields and adds the credit ledger under `credits`, which Magpie has no
 * equivalent for.
 */
function quotasReport() {
  const c = credential
  const q = usage.quotaState()
  const today = usage.summary('today')
  const week = usage.summary('7d')
  const month = usage.summary('30d')
  const all = usage.summary('all')

  const windows = []
  if (q && Number.isFinite(Number(q.percent))) {
    const used = Math.max(0, Math.min(100, Number(q.percent)))
    windows.push({
      name: q.model ? `订阅额度 · ${q.model}` : '订阅额度',
      used,
      remaining: Math.max(0, 100 - used),
      resetsAt: q.resetAt ?? null,
      display: `已用 ${used.toFixed(2)}%`,
      unit: 'percent',
      readAt: q.observedAt ?? null,
    })
  }

  return {
    object: 'list',
    ok: true,
    service: 'wb-bridge',
    generatedAt: new Date().toISOString(),
    data: [
      {
        provider: 'workbuddy',
        name: 'WorkBuddy',
        kind: 'subscription',
        plan: c ? (c.global ? 'WorkBuddy (global)' : 'WorkBuddy (CN)') : null,
        user: c?.uid ? `${String(c.uid).slice(0, 4)}…` : null,
        readAt: new Date().toISOString(),
        windows,
        credits: {
          unit: 'credits',
          today: today.credits,
          sevenDays: week.credits,
          thirtyDays: month.credits,
          total: all.credits,
          requests: { today: today.requests, sevenDays: week.requests, thirtyDays: month.requests, total: all.requests },
          byModel: month.byModel,
        },
        catalog: { models: catalog.models.length, hash: catalog.hash, fetchedAt: iso(catalog.at), error: catalog.error },
        balance: null,
      },
    ],
  }
}

const PERIOD_WINDOW = { '1d': 'today', '7d': '7d', '30d': '30d', all: 'all', today: 'today' }

function usageReport(period = '30d') {
  const window = PERIOD_WINDOW[period] ?? '30d'
  const s = usage.summary(window)
  const byModel = Object.entries(s.byModel)
    .map(([model, m]) => ({ model, ...m }))
    .sort((a, b) => b.credits - a.credits || b.requests - a.requests)
  return {
    ok: true,
    service: 'wb-bridge',
    period,
    window,
    generatedAt: new Date().toISOString(),
    since: s.since,
    totals: {
      credits: s.credits,
      units: 'credits',
      requests: s.requests,
      calls: s.requests,
      errors: s.errors,
      promptTokens: s.promptTokens,
      completionTokens: s.completionTokens,
      totalTokens: s.totalTokens,
      reasoningTokens: s.reasoningTokens,
      cachedTokens: s.cachedTokens,
    },
    byModel,
    byProvider: s.byProvider,
    byDay: s.byDay,
    quota: usage.quotaState(),
    catalog: { models: catalog.models.length, hash: catalog.hash, fetchedAt: iso(catalog.at) },
  }
}

// ---------------------------------------------------------------- server
const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${HOST}:${PORT}`)
  // Log every route that is not the health probe: when DSH reloads the provider config
  // it re-reads /v1/models, which is a useful "the host picked up the change" signal.
  if (url.pathname !== '/healthz') {
    res.on('finish', () => log(`${req.method} ${url.pathname} -> ${res.statusCode}`))
  }
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'content-length': '0', ...CORS_HEADERS })
      return res.end()
    }
    if (req.method === 'GET' && (url.pathname === '/healthz' || url.pathname === '/')) {
      const c = credential
      const q = usage.quotaState()
      const uh = await gateways.allUpstreamHealth()
      return sendJson(res, 200, {
        ok: true,
        service: 'wb-bridge',
        version: 2,
        region: c ? (c.global ? 'global' : 'cn') : 'unknown',
        credentialCached: Boolean(c),
        expiresAt: c?.expiresAt ? new Date(c.expiresAt).toISOString() : null,
        models: catalog.models.length,
        upstreamModels: (uh.upstreams ?? []).reduce((n, u) => n + (u.models ?? 0), 0),
        providers: ['workbuddy', ...(uh.upstreams ?? []).filter((u) => u.enabled).map((u) => u.name)],
        upstreams: uh.upstreams,
        catalogHash: catalog.hash,
        catalogAt: iso(catalog.at),
        catalogError: catalog.error,
        creditsToday: usage.todayCredits(),
        creditsTotal: usage.totalCredits(),
        quota: q ? { model: q.model ?? null, usedPercent: q.percent ?? null, resetsAt: q.resetAt ?? null } : null,
        usage: usage.stats(),
        exe: WB_EXE,
        appVersion: appVersion(),
      })
    }
    // Self-contained usage dashboard (magpie-style Insights). Served from the bridge
    // so it shares the origin of every API it reads and needs no build step.
    if (req.method === 'GET' && (url.pathname === '/dashboard' || url.pathname === '/dashboard/')) {
      try {
        const html = fs.readFileSync(path.join(BRIDGE_DIR, 'dashboard.html'))
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        return res.end(html)
      } catch (e) {
        return openAIError(res, 500, 'internal', `dashboard unavailable: ${String(e.message ?? e)}`)
      }
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      const { wb, gw, models } = await mergedCatalog(url.searchParams.get('refresh') === '1')
      return sendJson(res, 200, {
        object: 'list',
        data: models.map((m) => ({
          id: m.id,
          object: 'model',
          created: 0,
          owned_by: m.provider ?? 'workbuddy',
          name: m.name,
          ...(m.contextWindow ? { context_length: m.contextWindow } : {}),
          ...(m.maxTokens ? { max_output_tokens: m.maxTokens } : {}),
          input_modalities: m.input,
          ...(m.provider
            ? { x_upstream: { provider: m.provider, unit: m.unit ?? null, model: m.upstreamModel } }
            : {
                x_workbuddy: {
                  credits: m.credits,
                  supportsTools: m.supportsTools,
                  relatedModels: m.relatedModels,
                  description: m.description,
                },
              }),
        })),
        x_catalog: {
          hash: wb.hash,
          fetchedAt: iso(wb.at),
          source: wb.source,
          error: wb.error,
          ttlMs: CATALOG_TTL_MS,
          upstreams: gw.upstreams,
        },
      })
    }
    // Richer catalog for the DSH model-sync plugin: everything /v1/models carries plus
    // the fields pi-ai needs to build a route entry in one pass.
    if (req.method === 'GET' && url.pathname === '/v1/catalog') {
      return sendJson(res, 200, { object: 'catalog', ok: true, ...(await catalogInfo(url.searchParams.get('refresh') === '1')) })
    }
    // Split catalog for DSH provider routes: one entry per engine, each carrying that
    // engine's OWN model ids (`Fast`, not `qoder/Fast`) because the `x-bridge-upstream`
    // header picks the engine. The model-sync plugin turns every entry into its own
    // provider group, so the picker shows "WorkBuddy" and "Qoder" separately instead of
    // one merged list where Qoder's models look like WorkBuddy's.
    if (req.method === 'GET' && url.pathname === '/v1/providers') {
      const info = await catalogInfo(url.searchParams.get('refresh') === '1')
      const toRouteModel = (m, plain) => ({
        id: plain ? m.upstreamModel : m.id,
        name: m.name,
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        ...(m.maxTokens ? { maxTokens: m.maxTokens } : {}),
        input: Array.isArray(m.input) && m.input.length ? m.input : ['text'],
        supportsTools: m.supportsTools !== false,
        description: m.description ?? null,
      })
      const providers = [{
        id: 'workbuddy',
        displayName: 'WorkBuddy',
        unit: 'credits',
        enabled: true,
        header: null,
        models: info.models.filter((m) => !m.provider).map((m) => toRouteModel(m, false)),
      }]
      for (const g of Object.values(gateways.upstreamConfig())) {
        if (!g.enabled) continue
        providers.push({
          id: g.name,
          displayName: g.displayName || g.name,
          unit: g.unit,
          enabled: true,
          prefix: g.prefix,
          header: { name: 'x-bridge-upstream', value: g.name },
          baseUrl: g.baseUrl,
          models: info.models.filter((m) => m.provider === g.name).map((m) => toRouteModel(m, true)),
        })
      }
      return sendJson(res, 200, { ok: true, service: 'wb-bridge', generatedAt: new Date().toISOString(), providers })
    }
    // Upstream health for the dashboard: what is configured, what answers right now.
    if (req.method === 'GET' && url.pathname === '/v1/upstreams') {
      const h = await gateways.allUpstreamHealth()
      return sendJson(res, 200, { ok: true, service: 'wb-bridge', generatedAt: new Date().toISOString(), upstreams: h.upstreams })
    }
    // Unified ledger across engines (dashboard source). Units stay per provider:
    // WorkBuddy prices in credits, gateways report whatever their upstream reports.
    if (req.method === 'GET' && url.pathname === '/v1/stats') {
      return sendJson(res, 200, usageReport(url.searchParams.get('window') ?? url.searchParams.get('period') ?? '30d'))
    }
    // Magpie-compatible quota snapshot: WorkBuddy subscription windows + the local
    // credit ledger (per request, per model, today/7d/30d/all).
    if (req.method === 'GET' && url.pathname === '/v1/magpie/quotas') return sendJson(res, 200, quotasReport())
    if (req.method === 'GET' && url.pathname === '/v1/magpie/usage') {
      return sendJson(res, 200, usageReport(url.searchParams.get('period') ?? url.searchParams.get('window') ?? '30d'))
    }
    if (req.method === 'GET' && url.pathname === '/v1/magpie/usage/requests') {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? '50') || 50))
      return sendJson(res, 200, { ok: true, object: 'list', data: usage.recentRequests(limit) })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') return await chat(req, res)
    return openAIError(res, 404, 'not_found', `no such route: ${req.method} ${url.pathname}`)
  } catch (e) {
    log('request error:', e.message ?? e)
    if (!res.headersSent) return openAIError(res, 500, 'internal', String(e.message ?? e))
    try { res.end() } catch { /* ignore */ }
  }
})

// A second copy is a normal thing to attempt (double-clicking the .cmd twice, or an
// autostart copy plus a manual one). Port-busy must not look like a crash: if the
// listener already answering is a healthy wb-bridge, say so and exit 0.
server.on('error', async (err) => {
  if (err && err.code === 'EADDRINUSE') {
    log(`port ${PORT} is already in use — checking whether it is a wb-bridge instance …`)
    try {
      const r = await fetch(`http://${HOST}:${PORT}/healthz`, { signal: AbortSignal.timeout(5000) })
      const j = await r.json()
      if (j && j.service === 'wb-bridge' && j.ok) {
        log(`already running (pid/idle ok): region=${j.region} models=${j.models} credentialCached=${j.credentialCached}`)
        log('nothing to do — this window can be closed; DSH should point at the URL above.')
        process.exit(0)
      }
    } catch { /* fall through */ }
    log(`port ${PORT} is held by something that is not wb-bridge. Stop it, or start with --port <other>.`)
    process.exit(1)
  }
  log('server error:', err?.message ?? err)
  process.exit(1)
})

server.listen(PORT, HOST, async () => {
  log(`wb-bridge listening on http://${HOST}:${PORT}`)
  log(`workbuddy exe: ${WB_EXE}`)
  log(`usage ledger: ${USAGE_DIR} (${usage.stats().days} day file(s), ${usage.stats().recent} recent request(s))`)
  try {
    await loadCredential()
    const c = await loadCatalog(true)
    log(`ready — ${c.models.length} models available (catalog hash ${c.hash})`)
    if (usage.todayCredits()) log(`credits today: ${usage.todayCredits()} (total ${usage.totalCredits()})`)
    log('DSH: Settings → Models → add a custom provider')
    log(`     api=openai-completions  baseURL=http://${HOST}:${PORT}/v1  apiKey=(any)`)
  } catch (e) {
    log('startup warning:', e.message ?? e)
    log('the server is still listening; /healthz and /v1/models will report the problem')
  }
})

const shutdown = () => {
  log('shutting down')
  try { usage.flush() } catch { /* best effort */ }
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 2000)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
