/**
 * Client half of the dsh-local-bridge bundle.
 *
 * Two registrations, because they answer two different questions:
 *
 *   conversation.input.model.label  (inline, non-interactive)
 *     "what does THIS model cost?" — the selected model's credit multiplier and the
 *     credits this model has already spent today. It renders inside the composer's
 *     model name, so it changes the moment the user picks another model. This is the
 *     slot the model directory declares with `inline: true`, whose owner props are
 *     `{ provider, model, placement, selected }`.
 *
 *   conversation.input.right  (a small chip, clickable)
 *     "how much have I spent, and how much window is left?" — today's total credits,
 *     the subscription window, the per-model leaderboard for the chosen period.
 *
 * Both read the Host half's same-origin routes (`/local-bridge/*`), which proxy the
 * local WorkBuddy bridge. Everything is best-effort: bridge down, route missing or a
 * slow answer leaves the chip dim instead of breaking the composer.
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-local-bridge',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    let ReactDOM = null
    try { ReactDOM = require('react-dom') } catch { /* portal is optional */ }

    // ------------------------------------------------------------------ copy
    const zh = {
      label: 'WorkBuddy',
      credits: '积分',
      remaining: '剩余',
      today: '今天',
      d7: '7 天',
      d30: '30 天',
      all: '全部',
      usage: '积分用量',
      models: '按模型',
      requests: '次',
      reset: '重置',
      offline: '未连接',
      close: '关闭',
      refresh: '刷新',
      quota: '订阅额度',
      noQuota: '还没有观测到额度窗口，发一条消息后出现',
      sync: '模型同步',
      synced: '已同步',
      syncErr: '同步失败',
      tokens: 'tokens',
      allModels: '全部模型',
      free: '免费',
    }
    const en = {
      label: 'WorkBuddy',
      credits: 'credits',
      remaining: 'left',
      today: 'Today',
      d7: '7d',
      d30: '30d',
      all: 'All',
      usage: 'Credit usage',
      models: 'By model',
      requests: 'req',
      reset: 'resets',
      offline: 'offline',
      close: 'Close',
      refresh: 'Refresh',
      quota: 'Quota',
      noQuota: 'No quota window observed yet — send one message',
      sync: 'Model sync',
      synced: 'synced',
      syncErr: 'sync failed',
      tokens: 'tokens',
      allModels: 'All models',
      free: 'free',
    }
    const zhUi = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = zhUi ? zh : en

    // ------------------------------------------------------------------ helpers
    const fmtNum = (n) => {
      const v = Number(n) || 0
      if (Math.abs(v) >= 1e9) return (v / 1e9).toFixed(1) + 'B'
      if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1) + 'M'
      if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(1) + 'K'
      return String(Math.round(v * 100) / 100)
    }
    // Credits are tiny decimals: 0.11 and 66.52 both matter, 0.0001 does not.
    const fmtCredit = (n) => {
      const v = Number(n) || 0
      if (v === 0) return '0'
      if (Math.abs(v) < 0.01) return v.toFixed(3)
      if (Math.abs(v) < 1) return String(Math.round(v * 1000) / 1000)
      return String(Math.round(v * 100) / 100)
    }
    // "x0.29 credits" -> "×0.29"; "x0.00 credits" -> "免费"
    const multiplier = (raw) => {
      if (typeof raw !== 'string' || raw === '') return null
      const m = /x\s*([0-9]*\.?[0-9]+)/i.exec(raw)
      if (!m) return null
      const n = Number(m[1])
      if (!Number.isFinite(n)) return null
      return n === 0 ? t.free : `×${m[1]}`
    }
    const fmtReset = (iso) => {
      const at = Date.parse(iso || '')
      if (!Number.isFinite(at)) return ''
      const diff = at - Date.now()
      if (diff <= 0) return zhUi ? '即将重置' : 'soon'
      const mins = Math.round(diff / 60000)
      if (mins < 60) return zhUi ? `${mins} 分钟后` : `in ${mins}m`
      const hours = Math.round(mins / 60)
      if (hours < 48) return zhUi ? `${hours} 小时后` : `in ${hours}h`
      return zhUi ? `${Math.round(hours / 24)} 天后` : `in ${Math.round(hours / 24)}d`
    }

    // ------------------------------------------------------------------ shared data
    // One cache for both registrations: two components asking for the same numbers
    // must not produce two bridge round trips per render.
    const TTL_MS = 30_000
    const data = { at: 0, catalog: null, usage: null, quota: null, status: null, error: null, period: '1d', loading: false }
    const listeners = new Set()
    const notify = () => { for (const fn of [...listeners]) { try { fn() } catch { /* ignore */ } } }

    async function fetchJson(url) {
      const res = await fetch(url, { headers: { accept: 'application/json' } })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return res.json()
    }

    // The Host half registers `/local-bridge/*` on the DSH web server. A Host module is
    // only swapped in on a DSH restart, so after upgrading the bundle the page may be
    // newer than the running Host. The bridge itself answers with
    // `access-control-allow-origin: *`, so a direct loopback read is a working fallback
    // for the read-only catalog/usage data (it carries no credential and no route the
    // page could abuse).
    const DIRECT_BASE_FALLBACK = 'http://127.0.0.1:8791'
    async function getJson(hostPath, directPath) {
      try {
        return await fetchJson(hostPath)
      } catch (e) {
        if (!directPath) throw e
        const base = (data.status && data.status.base) || DIRECT_BASE_FALLBACK
        return fetchJson(String(base).replace(/\/+$/, '') + directPath)
      }
    }

    let inflight = null
    async function refresh({ force = false, period } = {}) {
      if (period && period !== data.period) { data.period = period; force = true }
      const fresh = !force && Date.now() - data.at < TTL_MS && data.catalog
      if (fresh) return
      if (inflight) return inflight
      data.loading = true
      inflight = (async () => {
        try {
          // Reconcile the Host's model list first; cheap when it already matches.
          try { await fetchJson('/local-bridge/sync' + (force ? '?force=1' : '')) } catch { /* best effort */ }
          try { data.status = await fetchJson('/local-bridge/status') } catch { /* keep the old one */ }
          const wanted = data.period
          const [catalog, usage, quota] = await Promise.all([
            getJson('/local-bridge/catalog', '/v1/catalog'),
            getJson('/local-bridge/usage?period=' + encodeURIComponent(wanted), '/v1/magpie/usage?period=' + encodeURIComponent(wanted)),
            getJson('/local-bridge/quotas', '/v1/magpie/quotas'),
          ])
          data.catalog = catalog && catalog.ok !== false ? catalog : null
          data.usage = usage
          data.quota = quota
          data.error = quota && quota.ok === false ? String(quota.message || 'offline') : null
          data.at = Date.now()
        } catch (e) {
          data.error = String((e && e.message) || e)
        } finally {
          data.loading = false
          inflight = null
          notify()
        }
      })()
      return inflight
    }

    function useBridge() {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        const fn = () => bump((n) => n + 1)
        listeners.add(fn)
        void refresh()
        const id = setInterval(() => void refresh({ force: true }), 60_000)
        return () => { listeners.delete(fn); clearInterval(id) }
      }, [])
      return data
    }

    /** provider entry of the Magpie-shaped quota payload. */
    function providerEntry(quota) {
      const list = quota && Array.isArray(quota.data) ? quota.data : []
      return list.find((p) => p && p.provider === 'workbuddy') || list[0] || null
    }

    // The route this bundle owns. Anything else — the official DeepSeek account, a
    // second gateway — must never get a WorkBuddy credit label: model ids collide
    // (both sides ship `deepseek-v4-pro`), so matching on the id alone would attach
    // WorkBuddy's price to another provider's model. `local-gateway` is the default
    // and the Host half can override it through cordis.patch.yml.
    const DEFAULT_PROVIDER_ID = 'local-gateway'

    function catalogEntry(catalog, modelId) {
      const models = catalog && Array.isArray(catalog.models) ? catalog.models : []
      return models.find((m) => m && m.id === modelId) || null
    }

    function modelUsage(usage, modelId) {
      const rows = usage && Array.isArray(usage.byModel) ? usage.byModel : []
      return rows.find((r) => r && r.model === modelId) || null
    }

    // ------------------------------------------------------------------ model label
    // This slot is `kind: 'single'` and its contribution REPLACES the built-in
    // fallback, so the component must render the model name itself — returning only
    // the credit suffix would erase the name from the composer.
    //
    // `placement` is 'trigger' (composer), 'menu' (current value in the root menu) or
    // 'option' (one row of the list). The selector owns clicks and focus, so this is
    // text only, never a control.
    function ModelCredit(props) {
      const { model, provider, placement } = props || {}
      const store = useBridge()
      if (!model || !model.id) return null

      const name = model.name || model.id
      const badge = model.badge && typeof model.badge.text === 'string' ? model.badge.text : null

      // Only this bundle's own route may carry a credit label. A missing provider is
      // treated as "not ours" on purpose: the official DeepSeek account ships model
      // ids identical to WorkBuddy's (`deepseek-v4-pro` on both sides), so an
      // id-only match would silently attach the wrong price. Better to show nothing.
      const providerId = (store.status && store.status.providerId) || DEFAULT_PROVIDER_ID
      const ours = Boolean(provider && provider.id === providerId)
      if (!ours) {
        return h(
          'span',
          { style: { display: 'inline-flex', alignItems: 'baseline', gap: 4, minWidth: 0 } },
          badge ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-caption, #999)' } }, badge) : null,
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
        )
      }

      const entry = catalogEntry(store.catalog, model.id)
      const mult = multiplier(entry && entry.credits)
      const used = modelUsage(store.usage, model.id)
      const spent = used ? Number(used.credits) || 0 : null

      const parts = []
      if (mult !== null) parts.push(mult)
      if (spent !== null && placement !== 'option') parts.push(`${t.today} ${fmtCredit(spent)}`)

      return h(
        'span',
        { 'data-local-bridge-credit': model.id, style: { display: 'inline-flex', alignItems: 'baseline', gap: 4, minWidth: 0 } },
        badge ? h('span', { style: { fontSize: 10, color: 'var(--dsw-alias-label-caption, #999)' } }, badge) : null,
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
        parts.length
          ? h(
              'span',
              {
                title: [
                  mult === null ? null : `${t.credits} ${mult}`,
                  spent === null ? null : `${t.today} ${fmtCredit(spent)} ${t.credits}`,
                ].filter(Boolean).join(' · '),
                style: {
                  fontSize: 11,
                  fontWeight: 400,
                  color: mult === t.free
                    ? 'var(--dsw-alias-state-business-primary, #3b82f6)'
                    : 'var(--dsw-alias-label-caption, #999)',
                  whiteSpace: 'nowrap',
                },
              },
              parts.join(' · '),
            )
          : null,
      )
    }

    // ------------------------------------------------------------------ session route
    // The totals chip must disappear when the session is routed to another provider.
    // The session-scoped slots receive `sessionId`, and the model-selection Client
    // service owns the per-session directory whose `current` is the live selection.
    //
    // The value is read synchronously on every render (so the first frame is already
    // correct — no flash of a WorkBuddy meter over a DeepSeek model) and the effect
    // only subscribes for later switches.
    let directories = null

    function readSessionSelection(sessionId) {
      if (!sessionId || !directories || typeof directories.directoryFor !== 'function') return undefined
      try {
        const directory = directories.directoryFor(sessionId)
        const store = directory && directory.store
        if (!store || typeof store.getSnapshot !== 'function') return undefined
        const snapshot = store.getSnapshot()
        return snapshot ? snapshot.current ?? null : undefined
      } catch {
        // Unknown/disposed session: treat as "cannot tell", which keeps the chip.
        return undefined
      }
    }

    function useSessionSelection(sessionId) {
      const [, bump] = React.useState(0)
      React.useEffect(() => {
        if (!sessionId || !directories || typeof directories.directoryFor !== 'function') return
        let store
        try {
          store = directories.directoryFor(sessionId).store
        } catch {
          return
        }
        if (!store || typeof store.subscribe !== 'function') return
        let unsubscribe
        try {
          unsubscribe = store.subscribe(() => bump((n) => n + 1))
        } catch { /* not subscribable in this build */ }
        return () => {
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [sessionId])
      return readSessionSelection(sessionId)
    }

    // ------------------------------------------------------------------ totals chip
    const panelStyle = {
      position: 'fixed',
      zIndex: 2147483000,
      width: 420,
      maxWidth: 'calc(100vw - 32px)',
      maxHeight: 'min(72vh, 640px)',
      overflow: 'auto',
      bottom: 120,
      right: 24,
      padding: '14px 16px',
      borderRadius: 12,
      border: '1px solid var(--dsw-alias-border-l3, rgba(120,120,120,.28))',
      background: 'var(--dsw-alias-bg-base, #fff)',
      color: 'var(--dsw-alias-label-primary, #1a1a1a)',
      boxShadow: '0 12px 32px rgba(0,0,0,.18)',
      fontSize: 13,
      lineHeight: 1.5,
    }
    const chipStyle = {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 6,
      height: 26,
      padding: '0 9px',
      borderRadius: 999,
      border: '1px solid var(--dsw-alias-border-l2, rgba(120,120,120,.28))',
      background: 'transparent',
      color: 'var(--dsw-alias-label-secondary, #555)',
      fontSize: 12,
      font: 'inherit',
      cursor: 'pointer',
      whiteSpace: 'nowrap',
    }
    const mute = { color: 'var(--dsw-alias-label-tertiary, #888)' }
    const dim = { color: 'var(--dsw-alias-label-caption, #999)' }

    function QuotaRows({ entry }) {
      const windows = entry && Array.isArray(entry.windows) ? entry.windows : []
      if (!windows.length) return h('div', { style: { ...dim, marginTop: 4 } }, t.noQuota)
      return h(
        'div',
        { style: { marginTop: 6 } },
        windows.map((w, i) => {
          const remaining = Number.isFinite(Number(w.remaining)) ? Number(w.remaining) : null
          return h(
            'div',
            { key: i, style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '2px 0' } },
            h('span', { style: mute }, w.name || t.quota),
            h(
              'span',
              { style: { textAlign: 'right' } },
              remaining === null ? '' : `${t.remaining} ${remaining < 1 ? '<1' : Math.round(remaining)}%`,
              w.resetsAt ? h('span', { style: { ...dim, marginLeft: 8 } }, `${t.reset} ${fmtReset(w.resetsAt)}`) : null,
            ),
          )
        }),
      )
    }

    function Segment({ value, current, set }) {
      return h(
        'button',
        {
          key: value,
          onClick: () => set(value),
          style: {
            border: '1px solid var(--dsw-alias-border-l2, rgba(120,120,120,.28))',
            background: current === value ? 'var(--dsw-alias-interactive-bg-hover-solid, rgba(120,120,120,.14))' : 'transparent',
            color: 'var(--dsw-alias-label-secondary, #555)',
            borderRadius: 999,
            padding: '1px 9px',
            fontSize: 12,
            cursor: 'pointer',
            font: 'inherit',
          },
        },
        t[value === '1d' ? 'today' : value === '7d' ? 'd7' : value === '30d' ? 'd30' : 'all'],
      )
    }

    function Panel({ store, onClose }) {
      const entry = providerEntry(store.quota)
      const totals = (store.usage && store.usage.totals) || {}
      const rows = store.usage && Array.isArray(store.usage.byModel) ? store.usage.byModel.slice(0, 10) : []
      const sync = store.status && store.status.sync ? store.status.sync : null

      return h(
        'div',
        { style: panelStyle, role: 'dialog', 'aria-label': t.label },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 } },
          h('strong', { style: { fontSize: 14 } }, t.label),
          h(
            'button',
            {
              onClick: onClose,
              'aria-label': t.close,
              title: t.close,
              style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-tertiary, #888)', cursor: 'pointer', fontSize: 16, lineHeight: 1 },
            },
            '×',
          ),
        ),
        store.error
          ? h('div', { style: { color: 'var(--dsw-alias-state-error-primary, #d33)', fontSize: 12, marginBottom: 6 } }, `${t.offline}: ${store.error}`)
          : null,
        h('div', { style: { ...mute, fontSize: 12, marginBottom: 2 } }, t.quota),
        h(QuotaRows, { entry }),
        h('div', { style: { height: 1, background: 'var(--dsw-alias-border-l2, rgba(120,120,120,.2))', margin: '10px 0' } }),
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
          h('span', { style: { ...mute, fontSize: 12 } }, t.usage),
          h(
            'span',
            { style: { display: 'inline-flex', gap: 4 } },
            ['1d', '7d', '30d', 'all'].map((p) => h(Segment, { key: p, value: p, current: store.period, set: (v) => void refresh({ period: v, force: true }) })),
          ),
        ),
        h(
          'div',
          { style: { display: 'flex', gap: 20, margin: '8px 0 2px' } },
          h('div', null,
            h('div', { style: { fontSize: 18, fontWeight: 600 } }, fmtCredit(totals.credits)),
            h('div', { style: { ...dim, fontSize: 11 } }, t.credits)),
          h('div', null,
            h('div', { style: { fontSize: 18, fontWeight: 600 } }, fmtNum(totals.requests)),
            h('div', { style: { ...dim, fontSize: 11 } }, t.requests)),
          h('div', null,
            h('div', { style: { fontSize: 18, fontWeight: 600 } }, `${fmtNum(totals.promptTokens)} / ${fmtNum(totals.completionTokens)}`),
            h('div', { style: { ...dim, fontSize: 11 } }, t.tokens)),
        ),
        rows.length
          ? h(
              'div',
              { style: { marginTop: 8 } },
              h('div', { style: { ...mute, fontSize: 12, marginBottom: 2 } }, t.models),
              rows.map((m, i) =>
                h(
                  'div',
                  { key: i, style: { display: 'flex', justifyContent: 'space-between', gap: 12, padding: '1px 0', fontSize: 12 } },
                  h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                    m.model || '?',
                    multiplier((catalogEntry(store.catalog, m.model) || {}).credits)
                      ? h('span', { style: { ...dim, marginLeft: 6 } }, multiplier((catalogEntry(store.catalog, m.model) || {}).credits))
                      : null),
                  h('span', { style: { ...mute, whiteSpace: 'nowrap' } },
                    `${fmtCredit(m.credits)} ${t.credits} · ${fmtNum(m.requests)} ${t.requests}`),
                ),
              ),
            )
          : null,
        h(
          'div',
          { style: { ...dim, fontSize: 11, marginTop: 10, display: 'flex', justifyContent: 'space-between', gap: 8 } },
          h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            `${t.sync}: ${sync ? (sync.lastSyncError ? `${t.syncErr}: ${sync.lastSyncError}` : `${t.synced} ${sync.modelIds ? sync.modelIds.length : ''}`) : '—'}` +
              (store.status && store.status.base ? ` · ${store.status.base}` : '')),
          h('button', {
            onClick: () => void refresh({ force: true }),
            title: t.refresh,
            style: { border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary, #555)', cursor: 'pointer', fontSize: 11, font: 'inherit' },
          }, `↻ ${t.refresh}`),
        ),
      )
    }

    function TotalsChip(props) {
      const store = useBridge()
      const [open, setOpen] = React.useState(false)
      const entry = providerEntry(store.quota)
      const window0 = entry && Array.isArray(entry.windows) ? entry.windows[0] : null
      const credits = entry && entry.credits ? entry.credits.today : null
      const remaining = window0 && Number.isFinite(Number(window0.remaining)) ? Number(window0.remaining) : null
      const offline = Boolean(store.error) && !store.quota

      // Hide entirely when the session is routed to another provider (the official
      // DeepSeek account, a second gateway): a WorkBuddy credit meter next to a
      // non-WorkBuddy model is simply wrong. `null` means "no selection yet", and the
      // session default is this route, so that case keeps showing.
      const session = useSessionSelection(props && props.sessionId)
      const providerId = (store.status && store.status.providerId) || DEFAULT_PROVIDER_ID
      if (session && session.provider && session.provider !== providerId) return null

      const parts = []
      if (credits !== null && credits !== undefined) parts.push(`${fmtCredit(credits)} ${t.credits}`)
      if (remaining !== null) parts.push(`${t.remaining} ${remaining < 1 ? '<1' : Math.round(remaining)}%`)

      return h(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center' } },
        h(
          'button',
          {
            style: offline ? { ...chipStyle, ...dim } : chipStyle,
            onClick: () => setOpen((v) => !v),
            title: t.label,
            'aria-expanded': open,
          },
          h('span', { style: { width: 6, height: 6, borderRadius: 3, background: offline ? 'var(--dsw-alias-label-dimmed, #aaa)' : 'var(--dsw-alias-state-business-primary, #3b82f6)' } }),
          h('span', null, parts.length ? `${t.label} ${parts.join(' · ')}` : offline ? `${t.label} ${t.offline}` : t.label),
        ),
        open && ReactDOM && typeof ReactDOM.createPortal === 'function'
          ? ReactDOM.createPortal(h(Panel, { store, onClose: () => setOpen(false) }), document.body)
          : open
            ? h('div', { style: { position: 'absolute', right: 0, bottom: 32 } }, h(Panel, { store, onClose: () => setOpen(false) }))
            : null,
      )
    }

    // ------------------------------------------------------------------ apply
    return {
      inject: ['slots'],
      apply(ctx) {
        if (!ctx.slots || typeof ctx.slots.inject !== 'function') return

        // Optional: the model-selection Client service, used to learn which provider
        // the session is currently routed to. Absent in a profile without model
        // selection — the chip then keeps its previous (always-visible) behaviour.
        try {
          if (typeof ctx.inject === 'function') {
            ctx.inject(['modelDirectories'], (scope) => { directories = scope.modelDirectories })
          }
        } catch (e) {
          console.log('[dsh-local-bridge] modelDirectories unavailable:', String((e && e.message) || e))
        }

        // Per-model badge inside the composer's model name. This slot's owner props
        // carry the exact provider/model the session is routed to, so switching models
        // changes this text immediately.
        try {
          ctx.slots.inject('conversation.input.model.label', () =>
            ctx.slots.register(
              { name: 'conversation.input.model.label', id: 'dsh-local-bridge', order: 20 },
              ModelCredit,
            ),
          )
        } catch (e) {
          console.log('[dsh-local-bridge] model.label slot unavailable:', String((e && e.message) || e))
        }

        // Totals chip next to the send button.
        ctx.slots.inject('conversation.input.right', () =>
          ctx.slots.register(
            { name: 'conversation.input.right', id: 'dsh-local-bridge', order: 20, label: 'WorkBuddy' },
            TotalsChip,
          ),
        )
      },
    }
  },
})
