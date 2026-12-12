/**
 * Host half of the dsh-local-bridge bundle.
 *
 * Two jobs, both about keeping DSH and the local bridge in step:
 *
 *   1. Model sync (真实时模型清单). Every `syncIntervalMs` this asks the bridge for
 *      its live catalog (`GET /v1/catalog`) and, when the roster differs from what
 *      the llm-pi-ai route currently declares, rewrites that route's `models` list
 *      through the config editor. The editor persists the profile patch and the
 *      Loader re-applies it immediately, so the model picker updates without a
 *      restart. Curated entries (a model's hand-written `reasoningEfforts`, a
 *      corrected name) are preserved for ids that already exist.
 *
 *   2. Same-origin data for the Client half. The bridge already sends CORS headers,
 *      but the DSH page may be served from a `dsh-app://` origin where an http fetch
 *      can be refused; registering the routes here means the browser half always
 *      talks to its own origin, exactly like dsh-magpie-quota does for Magpie.
 *
 * Failure policy: the bridge being down is a normal state (it restarts, the machine
 * sleeps). Nothing here throws into DSH: failures are logged once per state change
 * and reported through `/local-bridge/status`.
 */
const PLUGIN_NAME = '@local/dsh-local-bridge'
const DEFAULT_BASE = 'http://127.0.0.1:8791'
const FETCH_TIMEOUT_MS = 8_000
const CACHE_TTL_MS = 5_000

export const name = PLUGIN_NAME
export const inject = ['timer']

// ------------------------------------------------------------------ helpers

const log = (...a) => console.log(`[dsh-local-bridge]`, ...a)

function normalizeBase(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return DEFAULT_BASE
  return s.replace(/\/+$/, '')
}

async function fetchJson(url) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
  try {
    const res = await fetch(url, { headers: { accept: 'application/json' }, signal: controller.signal })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

// Same-origin, direct-host request check. The routes read private usage data, so a
// cross-site page must not be able to read them just because they are loopback.
function isDirectHost(hostname) {
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true
  if (hostname === '::1' || hostname === '[::1]') return true
  if (/^[0-9a-f:]+$/i.test(hostname) && hostname.includes(':')) return true
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)
}

function isTrustedRequest(req) {
  const host = req.headers && req.headers.host
  if (typeof host !== 'string' || host === '') return false
  let hostUrl
  try {
    hostUrl = new URL('http://' + host)
  } catch {
    return false
  }
  if (!isDirectHost(hostUrl.hostname)) return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === hostUrl.host
  } catch {
    return false
  }
}

/** Map one bridge catalog entry onto a pi-ai route model, keeping curation. */
function modelEntry(entry, previous) {
  const prev = previous && typeof previous === 'object' ? previous : {}
  // A curated entry keeps its own thinking levels: upstream usually reports only its
  // default effort, and adopting that would silently collapse a hand-written
  // low/medium/high ladder into one level. New models take the catalog's default.
  const curated = prev.reasoningEfforts && typeof prev.reasoningEfforts === 'object' && Object.keys(prev.reasoningEfforts).length
  const fromCatalog = entry.reasoningEfforts && typeof entry.reasoningEfforts === 'object' && Object.keys(entry.reasoningEfforts).length
  const effort = curated ? prev.reasoningEfforts : fromCatalog ? entry.reasoningEfforts : null
  // Start from the existing entry so fields this plugin does not manage (a hand-set
  // `compat` block, for example) survive the sync; overwrite only what the catalog owns.
  const model = {
    ...prev,
    id: entry.id,
    name: entry.name || prev.name || entry.id,
    ...(entry.contextWindow || prev.contextWindow ? { contextWindow: entry.contextWindow || prev.contextWindow } : {}),
    ...(entry.maxTokens || prev.maxTokens ? { maxTokens: entry.maxTokens || prev.maxTokens } : {}),
    input: Array.isArray(entry.input) && entry.input.length ? entry.input : prev.input ?? ['text'],
  }
  if (effort) model.reasoningEfforts = effort
  else delete model.reasoningEfforts
  return model
}

const modelsSignature = (models) =>
  JSON.stringify(
    (Array.isArray(models) ? models : []).map((m) => [
      m?.id,
      m?.name,
      m?.contextWindow ?? null,
      m?.maxTokens ?? null,
      Array.isArray(m?.input) ? m.input.join('+') : null,
      m?.reasoningEfforts ? Object.keys(m.reasoningEfforts).join('+') : null,
    ]),
  )

// ------------------------------------------------------------------ plugin

export function apply(ctx, config = {}) {
  const cfg = {
    baseURL: normalizeBase(config.baseURL ?? process.env.WB_BRIDGE_URL ?? DEFAULT_BASE),
    routeId: config.routeId ?? 'llm-pi-ai',
    providerId: config.providerId ?? 'local-gateway',
    syncModels: config.syncModels !== false,
    syncIntervalMs: Math.max(15_000, Number(config.syncIntervalMs ?? 60_000)),
    ...config,
  }
  cfg.baseURL = normalizeBase(cfg.baseURL)

  const state = {
    base: cfg.baseURL,
    lastSyncAt: null,
    lastSyncError: null,
    lastStale: null,
    lastCatalogHash: null,
    lastModelIds: null,
    synced: 0,
    catalog: null,
    dshModels: null,
    listening: false,
  }
  const cache = new Map() // path+query -> { at, body }

  async function bridgeGet(pathAndQuery) {
    const key = pathAndQuery
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.body
    const body = await fetchJson(cfg.baseURL + pathAndQuery)
    cache.set(key, { at: Date.now(), body })
    return body
  }

  // ---- model sync ---------------------------------------------------------

  let syncInFlight = false

  /**
   * Write the model list through the runtime settings path.
   *
   * `llm-pi-ai`'s `providers` field is declared `.volatile()`, so the setting can be
   * changed while DSH runs: the adapter re-registers its routes atomically and the
   * model directory re-reads the catalog on `llm/adapters-updated`. Writing the
   * profile patch directly (configEditor) is the fallback for a profile whose
   * settings service is missing.
   */
  /**
   * Write the model list.
   *
   * Primary path is the config editor: it is the same writer dsh-settings itself uses,
   * it resolves the updated config on the live fiber (so `llm-pi-ai` re-registers its
   * routes and the picker re-reads the catalog), and its entry lookup is by the stable
   * profile row id. The settings service is the fallback for a profile that mounts the
   * editor under a different service name.
   */
  /** Merge a bridge provider entry's headers over the template's placeholder auth. */
  function providerHeaders(previous, header) {
    const prev = previous && typeof previous.headers === 'object' && previous.headers ? { ...previous.headers } : {}
    const headers = Object.keys(prev).length ? prev : { Authorization: 'Bearer local-gateway-placeholder' }
    // The routing header is what tells the bridge which engine a raw model id belongs
    // to; the Authorization value stays the template placeholder (the bridge does not
    // check it).
    if (header && typeof header.name === 'string' && header.name) headers[header.name] = header.value ?? ''
    return headers
  }

  /**
   * Write one provider group per engine.
   *
   * Every group is a real pi-ai route section, so stock DSH groups the picker by
   * provider: "WorkBuddy" with its own models, then "Qoder" with its own. That is the
   * whole point — one merged provider made Qoder models look like WorkBuddy's.
   *
   * Primary path is the config editor (same writer dsh-settings uses; it resolves the
   * live fiber and re-registers routes). Settings mutate is the fallback.
   */
  async function writeProviders(groups) {
    const editor = ctx.get('configEditor')
    if (editor && typeof editor.entries === 'function') {
      const entry = editor.entries().find((e) => e?.options?.id === cfg.routeId)
      if (entry) {
        await editor.edit(entry, (raw) => {
          const p = raw.providers && typeof raw.providers === 'object' ? raw.providers : {}
          const providers = { ...p }
          for (const g of groups) {
            const prev = providers[g.key] && typeof providers[g.key] === 'object' ? providers[g.key] : {}
            providers[g.key] = {
              ...prev,
              displayName: prev.displayName ?? g.displayName,
              api: prev.api ?? g.api,
              baseURL: prev.baseURL ?? g.baseURL,
              headers: g.headers,
              models: g.models,
            }
          }
          // An engine switched off at the bridge must not leave a dead provider group
          // in the picker. Only groups this plugin owns are removed.
          for (const key of Object.keys(providers)) {
            if (key !== cfg.providerId && key.startsWith('local-bridge-') && !groups.some((g) => g.key === key)) delete providers[key]
          }
          return { ...raw, providers }
        })
        return 'configEditor'
      }
    }
    const settings = ctx.get('settings')
    if (settings && typeof settings.mutate === 'function') {
      const ops = []
      const current = ctx.get('settings')?.get?.(cfg.routeId)?.providers ?? {}
      for (const g of groups) {
        if (current && current[g.key]) {
          ops.push({ op: 'set', path: ['providers', g.key, 'models'], value: g.models })
          ops.push({ op: 'set', path: ['providers', g.key, 'headers'], value: g.headers })
        } else {
          ops.push({ op: 'set', path: ['providers', g.key], value: { displayName: g.displayName, api: g.api, baseURL: g.baseURL, headers: g.headers, models: g.models } })
        }
      }
      await settings.mutate(cfg.routeId, ops)
      return 'settings'
    }
    throw new Error(`no editable "${cfg.routeId}" row and no settings service in this profile`)
  }

  async function syncModels({ force = false } = {}) {
    if (!cfg.syncModels || syncInFlight) return state.lastSyncAt
    syncInFlight = true
    try {
      // One request gives the engine split; the model ids inside each provider are the
      // engine's own (the bridge routes by `x-bridge-upstream`, not by prefix).
      const split = await bridgeGet('/v1/providers' + (force ? '?refresh=1' : ''))
      const providers = Array.isArray(split?.providers) ? split.providers : []
      if (!providers.length) throw new Error('bridge providers list is empty')
      state.catalog = {
        fetchedAt: split.generatedAt ?? null,
        providers: providers.map((p) => ({ id: p.id, models: p.models?.length ?? 0 })),
      }
      state.lastCatalogHash = providers.map((p) => `${p.id}:${p.models?.length ?? 0}`).join('|')

      // Read the current effective config (settings first, so a pending edit is seen).
      const editor = ctx.get('configEditor')
      const rows = editor && typeof editor.entries === 'function' ? editor.entries() : []
      const entry = rows.find((e) => e?.options?.id === cfg.routeId)
      const current = entry?.options?.config ?? {}
      const currentProviders = current.providers && typeof current.providers === 'object' ? current.providers : {}

      const groups = []
      for (const p of providers) {
        const key = p.id === 'workbuddy' ? cfg.providerId : `local-bridge-${p.id}`
        const prevGroup = currentProviders[key] && typeof currentProviders[key] === 'object' ? currentProviders[key] : {}
        const existing = Array.isArray(prevGroup.models) ? prevGroup.models : []
        const byId = new Map(existing.map((m) => [m?.id, m]))
        const reported = Array.isArray(p.models) ? p.models : []
        // An engine that reports zero models is *down*, not empty. Writing `models: []`
        // made pi-ai reject the whole route ("resolves no models") and dropped every
        // model of that engine from the picker until the engine came back — a second
        // engine being offline must not cost the user the one that still works. Keep
        // the last known list instead; it costs a request that fails at the bridge,
        // which the badge already reports, and recovers by itself on the next sync.
        const nextModels = reported.length ? reported.map((e) => modelEntry(e, byId.get(e.id))) : existing
        const stale = !reported.length && existing.length > 0
        groups.push({
          key,
          displayName: p.displayName || p.id,
          api: 'openai-completions',
          baseURL: `${cfg.baseURL}/v1`,
          headers: providerHeaders(prevGroup, p.header),
          models: nextModels,
          existing,
          stale,
        })
      }
      state.dshModels = groups.flatMap((g) => g.models.map((m) => `${g.key}/${m.id}`))
      state.lastModelIds = state.dshModels

      const changed = groups.some((g) => modelsSignature(g.existing) !== modelsSignature(g.models))
      const staleGroups = groups.filter((g) => g.stale)
      if (staleGroups.length) {
        const stale = staleGroups.map((g) => g.key).join(', ')
        if (stale !== state.lastStale) log(`model sync: ${stale} reported no models; kept the last known list`)
        state.lastStale = stale
      } else if (state.lastStale) {
        log(`model sync: ${state.lastStale} is reporting models again`)
        state.lastStale = null
      }
      if (!changed) {
        state.lastSyncAt = new Date().toISOString()
        state.lastSyncError = null
        return state.lastSyncAt
      }

      const via = await writeProviders(groups)
      state.synced += 1
      state.lastSyncAt = new Date().toISOString()
      state.lastSyncError = null
      log(`models synced via ${via}: ${groups.map((g) => `${g.key}(${g.models.length})`).join(', ')}`)
      return state.lastSyncAt
    } catch (e) {
      const msg = String(e?.message ?? e)
      // The fallback path can fail because a config write must not start inside an
      // HMR transaction; the Client asks again over HTTP, where that context is gone.
      if (msg !== state.lastSyncError && !/transactions cannot be nested/i.test(msg)) log(`model sync failed: ${msg}`)
      state.lastSyncError = msg
      return null
    } finally {
      syncInFlight = false
    }
  }

  // ---- routes for the Client half ----------------------------------------

  const sendJson = (res, status, body) => {
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }

  const route = (path, loader) => ({
    name: `${PLUGIN_NAME}${path.replace(/\//g, '-')}`,
    kind: 'exact',
    path,
    handler: async (req, res) => {
      if (!isTrustedRequest(req)) return sendJson(res, 403, { ok: false, kind: 'forbidden', message: 'same-origin direct-host only' })
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { ok: false, kind: 'method', message: 'GET only' })
      try {
        const params = new URL(req.url, 'http://localhost').searchParams
        return sendJson(res, 200, await loader(params))
      } catch (e) {
        return sendJson(res, 200, {
          ok: false,
          kind: 'offline',
          base: cfg.baseURL,
          message: String(e?.message ?? e),
          fetchedAt: new Date().toISOString(),
        })
      }
    },
  })

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      try {
        scope.webServer.register(route('/local-bridge/catalog', async (params) => {
          const catalog = await bridgeGet('/v1/catalog' + (params.get('refresh') === '1' ? '?refresh=1' : ''))
          const models = Array.isArray(catalog.models) ? catalog.models : []
          return {
            ok: true,
            base: cfg.baseURL,
            hash: catalog.hash,
            fetchedAt: catalog.fetchedAt,
            error: catalog.error ?? null,
            // Compact shape: the Client only needs to label the selected model.
            models: models.map((m) => ({
              id: m.id,
              name: m.name,
              credits: m.credits ?? null,
              contextWindow: m.contextWindow ?? null,
              maxTokens: m.maxTokens ?? null,
              input: m.input ?? ['text'],
            })),
          }
        }))
        scope.webServer.register(route('/local-bridge/quotas', async (params) => {
          const body = await bridgeGet('/v1/magpie/quotas' + (params.get('force') === '1' ? '?refresh=1' : ''))
          return { ...body, ok: true, base: cfg.baseURL, fetchedAt: new Date().toISOString() }
        }))
        scope.webServer.register(route('/local-bridge/usage', async (params) => {
          const period = params.get('period') ?? '30d'
          const body = await bridgeGet('/v1/magpie/usage?period=' + encodeURIComponent(period))
          return { ...body, ok: true, base: cfg.baseURL }
        }))
        // Recent requests WITH their routing path (`provider` + `via` + model). The
        // composer popover shows "last request went WorkBuddy → deepseek-v4.1-flash"
        // from this, which is the one question the merged usage endpoint cannot answer.
        scope.webServer.register(route('/local-bridge/trace', async (params) => {
          const limit = Math.max(1, Math.min(50, Number(params.get('limit') ?? '8') || 8))
          const body = await bridgeGet('/v1/magpie/usage/requests?limit=' + limit)
          return { ok: true, base: cfg.baseURL, fetchedAt: new Date().toISOString(), trace: Array.isArray(body?.data) ? body.data : [] }
        }))
        scope.webServer.register(route('/local-bridge/sync', async (params) => {
          const at = await syncModels({ force: params.get('force') === '1' })
          return {
            ok: true,
            base: cfg.baseURL,
            syncedAt: at,
            sync: {
              enabled: cfg.syncModels,
              intervalMs: cfg.syncIntervalMs,
              lastSyncAt: state.lastSyncAt,
              lastSyncError: state.lastSyncError,
              stale: state.lastStale,
              catalogHash: state.lastCatalogHash,
              modelIds: state.lastModelIds,
              synced: state.synced,
            },
          }
        }))
        scope.webServer.register(route('/local-bridge/status', async () => ({
          ok: true,
          base: cfg.baseURL,
          // Which llm-pi-ai route this bundle owns. The Client uses it to decide
          // whether the session's current model is a WorkBuddy model at all.
          providerId: cfg.providerId,
          routeId: cfg.routeId,
          sync: {
            enabled: cfg.syncModels,
            intervalMs: cfg.syncIntervalMs,
            lastSyncAt: state.lastSyncAt,
            lastSyncError: state.lastSyncError,
            stale: state.lastStale,
            catalogHash: state.lastCatalogHash,
            modelIds: state.lastModelIds,
            synced: state.synced,
          },
          bridge: state.catalog,
        })))
        state.listening = true
        log(`routes registered on the DSH web server (bridge ${cfg.baseURL})`)
      } catch (e) {
        state.lastSyncError = `route registration failed: ${String(e?.message ?? e)}`
        log(state.lastSyncError)
      }
    })
  }

  // ---- lifecycle ---------------------------------------------------------

  const kickoff = ctx.timer.timeout(() => { void syncModels({ force: true }) }, 4_000)
  const interval = ctx.timer.interval(() => { void syncModels() }, cfg.syncIntervalMs)
  ctx.effect(() => () => {
    try { kickoff?.() } catch { /* ignore */ }
    try { interval?.() } catch { /* ignore */ }
  })
  log(`active: bridge ${cfg.baseURL}, route "${cfg.routeId}/${cfg.providerId}", sync ${cfg.syncModels ? `every ${cfg.syncIntervalMs}ms` : 'off'}`)
}

// Exported for the offline test: mapping and comparison are pure.
export { modelEntry, modelsSignature, isTrustedRequest, normalizeBase }
