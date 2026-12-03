/**
 * upstreams — the registry of OpenAI-compatible engines this bridge can forward to.
 *
 * The bridge started as a single-upstream adapter (WorkBuddy only). It now fronts
 * several engines: WorkBuddy itself, a Qoder credit proxy, and Magpie when it is
 * running. Keeping the registry in its own module means the chat path can ask one
 * question — "which upstream owns this model id, and what is that upstream's own
 * model name?" — without knowing how any of them authenticate.
 *
 * Model ids are namespaced with a prefix (`qoder/Fast`, `magpie/deepseek-official/...`).
 * An id without a known prefix stays WorkBuddy's, so every existing DSH route keeps
 * working unchanged. The prefix is stripped before forwarding; only the registry's
 * model name reaches the upstream.
 *
 * Configuration is optional and lives in bridge/config.json under `upstreams`:
 *
 *   "upstreams": {
 *     "qoder":  { "baseUrl": "http://127.0.0.1:8317/v1", "enabled": true },
 *     "magpie": { "baseUrl": "http://127.0.0.1:3425/v1", "enabled": false }
 *   }
 *
 * Only the keys present in a config entry override the defaults below. `enabled:false`
 * keeps an entry out of the catalog and the router without deleting its settings.
 */
import { fileConfig } from './config.mjs'

const DEFAULT_UPSTREAMS = {
  // Qoder CN credits through qoder-proxy. That proxy is itself a separate process
  // (127.0.0.1:8317) which drives Qoder's official SDK, so this side only forwards
  // OpenAI chat and reads the per-request credit number it returns.
  qoder: {
    kind: 'openai',
    displayName: 'Qoder',
    baseUrl: 'http://127.0.0.1:8317/v1',
    prefix: 'qoder/',
    unit: 'credits',
    enabled: true,
  },
  // Magpie's gateway. Off by default: it is a separate install, and a stale 3425 that
  // is not Magpie must not be mistaken for one (health reports what answered).
  magpie: {
    kind: 'openai',
    displayName: 'Magpie',
    baseUrl: 'http://127.0.0.1:3425/v1',
    prefix: 'magpie/',
    unit: 'usd',
    enabled: false,
  },
}

const MODELS_TTL_MS = 60_000
const HEALTH_TTL_MS = 15_000
const FETCH_TIMEOUT_MS = 8_000

const trimBase = (s) => String(s ?? '').replace(/\/+$/, '')

/** Enabled upstreams, config merged over defaults. */
export function upstreamConfig() {
  const fromFile = fileConfig().upstreams
  const out = {}
  for (const [name, def] of Object.entries(DEFAULT_UPSTREAMS)) {
    const over = fromFile && typeof fromFile === 'object' ? fromFile[name] : null
    const merged = { ...def, ...(over && typeof over === 'object' ? over : {}) }
    merged.name = name
    merged.baseUrl = trimBase(merged.baseUrl)
    merged.prefix = String(merged.prefix ?? `${name}/`)
    out[name] = merged
  }
  return out
}

/**
 * Which upstream owns a model id, and the id that upstream expects.
 *
 * Two ways to choose. An explicit upstream id (the `x-bridge-upstream` header, used
 * when every DSH provider route maps to one engine and sends raw model ids) wins;
 * otherwise the id's prefix decides (`qoder/Fast`). An id with no known prefix stays
 * WorkBuddy's, so every older DSH route keeps working unchanged.
 *
 * `via` records why the route was chosen, so the dashboard can show the real path
 * (`header` / `prefix` / `default`) instead of guessing from the model name.
 */
export function resolveModel(modelId, upstreams = upstreamConfig(), explicitId = '') {
  const id = typeof modelId === 'string' ? modelId.trim() : ''
  const explicit = typeof explicitId === 'string' ? explicitId.trim() : ''
  if (explicit) {
    const g = upstreams[explicit]
    if (g && g.enabled) {
      const model = g.prefix && id.startsWith(g.prefix) ? id.slice(g.prefix.length) : id
      return { provider: g.name, upstream: g, model, via: 'header' }
    }
    // An explicit engine that is missing or switched off must not fall back to
    // WorkBuddy: that would spend the wrong account for a silently wrong request.
    return { provider: explicit, upstream: null, model: id, via: 'header-unknown' }
  }
  let best = null
  for (const g of Object.values(upstreams)) {
    if (!g.enabled) continue
    if (!g.prefix) continue
    if (!id.startsWith(g.prefix)) continue
    if (!best || g.prefix.length > best.prefix.length) best = g
  }
  if (!best) return { provider: 'workbuddy', upstream: null, model: id, via: 'default' }
  return { provider: best.name, upstream: best, model: id.slice(best.prefix.length), via: 'prefix' }
}

const modelCache = new Map() // name -> { at, models, error }
const healthCache = new Map() // name -> { at, health }

async function fetchJson(url, headers = {}, timeout = FETCH_TIMEOUT_MS) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(timeout) })
  const text = await r.text()
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 160)}`)
  return JSON.parse(text)
}

/**
 * Live model list of one upstream, namespaced with its prefix. A failed read returns
 * the last good list (and the error) rather than an empty one: the picker must not
 * lose models because an engine was asleep for a second.
 */
export async function upstreamModels(g, { force = false } = {}) {
  const cached = modelCache.get(g.name)
  if (!force && cached && Date.now() - cached.at < MODELS_TTL_MS) return cached
  try {
    const j = await fetchJson(`${g.baseUrl}/models`)
    const data = Array.isArray(j?.data) ? j.data : []
    const models = data
      .filter((m) => m && typeof m.id === 'string' && m.id)
      .map((m) => ({
        id: `${g.prefix}${m.id}`,
        name: typeof m.name === 'string' && m.name ? m.name : m.id,
        // Qoder and Magpie do not publish context windows on /models; 0 lets the DSH
        // sync keep whatever a curated entry already declared.
        contextWindow: Number(m.context_length ?? m.context_window ?? 0) || 0,
        maxTokens: Number(m.max_output_tokens ?? 0) || 0,
        input: Array.isArray(m.input_modalities) && m.input_modalities.length ? m.input_modalities : ['text'],
        supportsTools: m.supports_tools !== false && m.supportsTools !== false,
        reasoningEfforts: null,
        credits: null,
        relatedModels: null,
        description: null,
        provider: g.name,
        upstreamModel: m.id,
        unit: g.unit,
      }))
    const entry = { at: Date.now(), models, error: null }
    modelCache.set(g.name, entry)
    return entry
  } catch (e) {
    const entry = { at: Date.now(), models: cached?.models ?? [], error: String(e?.message ?? e) }
    modelCache.set(g.name, entry)
    return entry
  }
}

/** All enabled upstreams' models, flattened. Errors are reported per upstream. */
export async function allUpstreamModels({ force = false } = {}) {
  const cfg = upstreamConfig()
  const entries = await Promise.all(
    Object.values(cfg)
      .filter((g) => g.enabled)
      .map(async (g) => ({ name: g.name, ...(await upstreamModels(g, { force })) })),
  )
  return { models: entries.flatMap((e) => e.models), upstreams: entries.map(({ models, ...rest }) => ({ ...rest, count: models.length })) }
}

/** Forward one chat body to an upstream, preserving stream/non-stream. */
export async function forwardChat(g, body, { signal } = {}) {
  return fetch(`${g.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(g.apiKey ? { authorization: `Bearer ${g.apiKey}` } : {}),
    },
    body,
    signal: signal ?? AbortSignal.timeout(10 * 60_000),
  })
}

/**
 * Read one upstream's health. The probe is its model list: an engine that cannot list
 * models cannot chat either, and every upstream here exposes /models.
 */
export async function upstreamHealth(g, { force = false } = {}) {
  const cached = healthCache.get(g.name)
  if (!force && cached && Date.now() - cached.at < HEALTH_TTL_MS) return cached.health
  const started = Date.now()
  let health
  try {
    const j = await fetchJson(`${g.baseUrl}/models`, {}, 4000)
    const n = Array.isArray(j?.data) ? j.data.length : 0
    health = { name: g.name, ok: true, models: n, latencyMs: Date.now() - started, error: null, checkedAt: new Date().toISOString() }
  } catch (e) {
    health = { name: g.name, ok: false, models: 0, latencyMs: Date.now() - started, error: String(e?.message ?? e), checkedAt: new Date().toISOString() }
  }
  healthCache.set(g.name, { at: Date.now(), health })
  return health
}

export async function allUpstreamHealth({ force = false } = {}) {
  const cfg = upstreamConfig()
  const list = await Promise.all(
    Object.values(cfg).map(async (g) => {
      // A disabled upstream is still part of the picture ("configured, currently off"):
      // it is not probed, but reporting it beats a dashboard that silently forgets it.
      if (!g.enabled) {
        return { name: g.name, enabled: false, ok: false, models: 0, latencyMs: null, error: 'disabled', checkedAt: null }
      }
      return { enabled: true, ...(await upstreamHealth(g, { force })) }
    }),
  )
  return { upstreams: list }
}
