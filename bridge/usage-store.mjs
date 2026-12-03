/**
 * usage-store — the bridge's own record of what each chat request cost.
 *
 * Why a separate module: wb-bridge.mjs is already the wire adapter; accounting is a
 * different concern with its own persistence, its own retention policy and its own
 * tests. Keeping it here also means a broken ledger can never take the chat path down
 * (every public method swallows its I/O errors and returns the last known good state).
 *
 * What is stored, and why:
 *
 *   usage/days/<YYYY-MM-DD>.json   one aggregate per local day: requests, credits,
 *                                  tokens, and the same split per model. Small (a few
 *                                  KB/day) so the dashboard can sum any window without
 *                                  replaying thousands of raw rows.
 *   usage/recent.jsonl             the newest ~500 individual requests, for "what did
 *                                  the last few calls cost".
 *   usage/quota.json               the newest quota window reported by upstream
 *                                  (`usage.quota` in a chat completion), so the bridge
 *                                  still knows the account's used-percent after a restart.
 *
 * The upstream reports one `credit` amount per completed request (0 on free tiers,
 * e.g. 0.01 on a paid subscription tier) and, for some model families, a `quota`
 * object with `percent` (used share of the current window) and `reset_at` (epoch
 * seconds). See bridge/README.md, "积分与额度".
 *
 * Nothing here is ever sent upstream and no message content is stored.
 */
import fs from 'node:fs'
import path from 'node:path'

const RETENTION_DAYS = 60
const RECENT_MAX_LINES = 500
const RECENT_MAX_BYTES = 2 << 20
const FLUSH_DEBOUNCE_MS = 1500

const DAY_RE = /^(\d{4}-\d{2}-\d{2})\.json$/

const pad = (n) => String(n).padStart(2, '0')

/** Local calendar day key for a timestamp (the user reads these as "today"). */
export function dayKey(ts = Date.now()) {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

const emptyDay = (date) => ({
  date,
  requests: 0,
  credits: 0,
  promptTokens: 0,
  completionTokens: 0,
  totalTokens: 0,
  reasoningTokens: 0,
  cachedTokens: 0,
  errors: 0,
  byModel: {},
  // Per-upstream split: `credits` above keeps meaning WorkBuddy credits so old
  // consumers and existing day files stay comparable; each engine's own unit is
  // kept here instead of being added into a total that would mix units.
  byProvider: {},
})

function addNumber(obj, key, value) {
  const n = Number(value)
  if (Number.isFinite(n)) obj[key] = (obj[key] ?? 0) + n
}

/** Merge one request into a day aggregate (pure; also used by tests). */
export function foldRequest(day, entry) {
  const provider = typeof entry.provider === 'string' && entry.provider ? entry.provider : 'workbuddy'
  day.requests += 1
  if (entry.status && entry.status >= 400) day.errors += 1
  // Only WorkBuddy's own credits go into the legacy `credits` total: Qoder reports
  // credits through qoder-proxy and Magpie reports dollars, and adding those together
  // would make the existing badge name a number that is not any one unit.
  if (provider === 'workbuddy') addNumber(day, 'credits', entry.credit)
  addNumber(day, 'promptTokens', entry.promptTokens)
  addNumber(day, 'completionTokens', entry.completionTokens)
  addNumber(day, 'totalTokens', entry.totalTokens)
  addNumber(day, 'reasoningTokens', entry.reasoningTokens)
  addNumber(day, 'cachedTokens', entry.cachedTokens)
  day.byProvider ??= {}
  const p = (day.byProvider[provider] ??= { requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, unit: entry.unit ?? (provider === 'workbuddy' ? 'credits' : null) })
  p.requests += 1
  addNumber(p, 'credits', entry.credit)
  for (const k of ['promptTokens', 'completionTokens', 'totalTokens']) addNumber(p, k, entry[k])
  p.credits = roundCredit(p.credits)
  // Keep model keys unambiguous across engines: two providers can both serve a model
  // called `Fast`, and merging those rows would hide which upstream was used.
  const rawId = entry.model || '(unknown)'
  const id = provider === 'workbuddy' ? rawId : `${provider}/${rawId}`
  const m = (day.byModel[id] ??= { requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, provider })
  m.requests += 1
  addNumber(m, 'credits', entry.credit)
  addNumber(m, 'promptTokens', entry.promptTokens)
  addNumber(m, 'completionTokens', entry.completionTokens)
  addNumber(m, 'totalTokens', entry.totalTokens)
  // Credits are tiny decimals; keep the stored aggregate clean instead of carrying
  // float noise into every later sum (0.6900000000000001 reads like a bug).
  day.credits = roundCredit(day.credits)
  m.credits = roundCredit(m.credits)
  return day
}

/** Sum day aggregates into the shape the HTTP routes and the DSH badge consume. */
export function summarize(days, sinceMs) {
  const out = {
    requests: 0,
    credits: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    errors: 0,
    byModel: {},
    byProvider: {},
    byDay: [],
  }
  for (const day of days) {
    const dayMs = Date.parse(`${day.date}T00:00:00`)
    if (!Number.isFinite(dayMs) || (sinceMs !== null && dayMs < sinceMs)) continue
    out.requests += day.requests
    for (const k of ['credits', 'promptTokens', 'completionTokens', 'totalTokens', 'reasoningTokens', 'cachedTokens', 'errors']) {
      addNumber(out, k, day[k])
    }
    for (const [id, m] of Object.entries(day.byModel ?? {})) {
      const target = (out.byModel[id] ??= { requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 })
      target.requests += m.requests ?? 0
      for (const k of ['credits', 'promptTokens', 'completionTokens', 'totalTokens']) addNumber(target, k, m[k])
    }
    // Day files written before the per-provider split existed have no byProvider: their
    // whole day was WorkBuddy, so fold it into that bucket instead of reporting a
    // dashboard row that silently disappears after an upgrade.
    const bp = day.byProvider && Object.keys(day.byProvider).length
      ? day.byProvider
      : { workbuddy: { requests: day.requests, credits: day.credits, promptTokens: day.promptTokens, completionTokens: day.completionTokens, totalTokens: day.totalTokens, unit: 'credits' } }
    for (const [name, p] of Object.entries(bp)) {
      const target = (out.byProvider[name] ??= { requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, unit: p.unit ?? null })
      target.requests += p.requests ?? 0
      for (const k of ['credits', 'promptTokens', 'completionTokens', 'totalTokens']) addNumber(target, k, p[k])
      if (p.unit) target.unit = p.unit
    }
    out.byDay.push({ date: day.date, requests: day.requests, credits: roundCredit(day.credits) })
  }
  out.credits = roundCredit(out.credits)
  for (const m of Object.values(out.byModel)) m.credits = roundCredit(m.credits)
  for (const p of Object.values(out.byProvider)) p.credits = roundCredit(p.credits)
  out.byDay.sort((a, b) => (a.date < b.date ? -1 : 1))
  return out
}

/** Credits are tiny decimals; keep 6 places so sums do not accumulate float noise. */
export function roundCredit(n) {
  const v = Number(n)
  return Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0
}

export function windowSince(window) {
  const now = Date.now()
  switch (window) {
    case 'today': {
      const d = new Date(now)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    }
    case '7d':
      return now - 7 * 24 * 3600_000
    case '30d':
      return now - 30 * 24 * 3600_000
    case 'all':
      return null
    default:
      return null
  }
}

export class UsageStore {
  constructor(dir) {
    this.dir = dir
    this.daysDir = path.join(dir, 'days')
    this.recentPath = path.join(dir, 'recent.jsonl')
    this.quotaPath = path.join(dir, 'quota.json')
    this.days = new Map()
    this.quota = null
    this.recent = []
    this.flushTimer = null
    this.dirty = new Set()
    this.lastError = null
    try {
      fs.mkdirSync(this.daysDir, { recursive: true })
      this.#load()
    } catch (e) {
      this.lastError = String(e?.message ?? e)
    }
  }

  #load() {
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600_000
    let names = []
    try {
      names = fs.readdirSync(this.daysDir)
    } catch { /* stays empty */ }
    for (const name of names) {
      const m = DAY_RE.exec(name)
      if (!m) continue
      const ts = Date.parse(`${m[1]}T00:00:00`)
      if (!Number.isFinite(ts) || ts < cutoff) continue
      try {
        const day = JSON.parse(fs.readFileSync(path.join(this.daysDir, name), 'utf8'))
        if (day && typeof day === 'object') this.days.set(m[1], day)
      } catch { /* skip a corrupt day file rather than refuse to start */ }
    }
    try {
      const lines = fs.readFileSync(this.recentPath, 'utf8').split('\n').filter(Boolean)
      for (const line of lines.slice(-RECENT_MAX_LINES)) {
        try { this.recent.push(JSON.parse(line)) } catch { /* skip */ }
      }
    } catch { /* no recent file yet */ }
    try {
      this.quota = JSON.parse(fs.readFileSync(this.quotaPath, 'utf8'))
    } catch { /* no quota seen yet */ }
  }

  /** Record one completed request. Never throws: accounting must not break chat. */
  record(entry) {
    try {
      const at = entry.at ?? Date.now()
      const key = dayKey(at)
      const day = this.days.get(key) ?? emptyDay(key)
      foldRequest(day, entry)
      this.days.set(key, day)
      this.dirty.add(key)

      const slim = {
        at: new Date(at).toISOString(),
        model: entry.model ?? null,
        upstreamModel: entry.upstreamModel ?? null,
        provider: entry.provider ?? 'workbuddy',
        unit: entry.unit ?? null,
        // Why this request went to that engine: `header` (a DSH provider route),
        // `prefix` (a namespaced model id) or `default` (plain WorkBuddy id).
        via: entry.via ?? null,
        credit: roundCredit(entry.credit),
        promptTokens: Number(entry.promptTokens) || 0,
        completionTokens: Number(entry.completionTokens) || 0,
        status: entry.status ?? 200,
        durationMs: entry.durationMs ?? null,
        stream: Boolean(entry.stream),
      }
      if (entry.quota) slim.quota = entry.quota
      this.recent.push(slim)
      if (this.recent.length > RECENT_MAX_LINES) this.recent = this.recent.slice(-RECENT_MAX_LINES)

      if (entry.quota) {
        this.quota = { ...entry.quota, observedAt: new Date(at).toISOString() }
        this.#writeQuota()
      }
      this.#scheduleFlush()
    } catch (e) {
      this.lastError = String(e?.message ?? e)
    }
  }

  #scheduleFlush() {
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      this.flush()
    }, FLUSH_DEBOUNCE_MS)
    if (typeof this.flushTimer.unref === 'function') this.flushTimer.unref()
  }

  /** Flush dirty day aggregates and the recent ring. Safe to call at shutdown. */
  flush() {
    for (const key of this.dirty) {
      const day = this.days.get(key)
      if (!day) continue
      try {
        fs.writeFileSync(path.join(this.daysDir, `${key}.json`), JSON.stringify(day) + '\n', 'utf8')
      } catch (e) {
        this.lastError = String(e?.message ?? e)
      }
    }
    this.dirty.clear()
    try {
      if (this.recent.length) {
        fs.writeFileSync(this.recentPath, this.recent.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
      }
    } catch (e) {
      this.lastError = String(e?.message ?? e)
    }
    this.prune()
  }

  #writeQuota() {
    try {
      fs.writeFileSync(this.quotaPath, JSON.stringify(this.quota, null, 2) + '\n', 'utf8')
    } catch (e) {
      this.lastError = String(e?.message ?? e)
    }
  }

  /** Drop day files older than the retention window. */
  prune() {
    const cutoff = Date.now() - RETENTION_DAYS * 24 * 3600_000
    for (const key of [...this.days.keys()]) {
      const ts = Date.parse(`${key}T00:00:00`)
      if (Number.isFinite(ts) && ts < cutoff) this.days.delete(key)
    }
    try {
      for (const name of fs.readdirSync(this.daysDir)) {
        const m = DAY_RE.exec(name)
        if (!m) continue
        const ts = Date.parse(`${m[1]}T00:00:00`)
        if (Number.isFinite(ts) && ts < cutoff) fs.unlinkSync(path.join(this.daysDir, name))
      }
      const st = fs.statSync(this.recentPath)
      if (st.size > RECENT_MAX_BYTES) {
        const lines = fs.readFileSync(this.recentPath, 'utf8').split('\n').filter(Boolean)
        fs.writeFileSync(this.recentPath, lines.slice(-RECENT_MAX_LINES).join('\n') + '\n', 'utf8')
      }
    } catch { /* nothing to prune */ }
  }

  /** Aggregate over one of today | 7d | 30d | all. */
  summary(window = 'today') {
    const since = windowSince(window)
    return { window, since: since === null ? null : new Date(since).toISOString(), ...summarize(this.days.values(), since) }
  }

  /** Credits spent today, used by /healthz (cheap, no window scan). */
  todayCredits() {
    const day = this.days.get(dayKey())
    return day ? roundCredit(day.credits) : 0
  }

  totalCredits() {
    let sum = 0
    for (const day of this.days.values()) sum += day.credits ?? 0
    return roundCredit(sum)
  }

  recentRequests(n = 50) {
    return this.recent.slice(-Math.max(1, Math.min(n, RECENT_MAX_LINES)))
  }

  quotaState() {
    return this.quota
  }

  stats() {
    return {
      days: this.days.size,
      recent: this.recent.length,
      lastError: this.lastError,
    }
  }
}
