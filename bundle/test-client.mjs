/**
 * Offline render tests for the Client half (no DSH, no browser):
 *
 *   node --test bundle/test-client.mjs
 *
 * The real client.js is loaded through a stub `window.__ModuleLoader__` and `require`,
 * with a stub `fetch` answering the Host routes. Two reported bugs are pinned here:
 *
 *   1. the per-model badge must follow the SELECTED model (not a global total);
 *   2. it must appear ONLY for the provider this bundle owns — the official DeepSeek
 *      account ships a model with the same id, and it must not inherit WorkBuddy's
 *      credit label;
 *   3. the totals chip must hide when the session is routed to another provider.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

const CATALOG = {
  ok: true,
  hash: 'h1',
  fetchedAt: '2026-11-25T00:00:00.000Z',
  models: [
    { id: 'hy4flash-free', name: 'Hy4 flash', credits: 'x0.00 credits', contextWindow: 960000 },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash', credits: 'x0.11 credits', contextWindow: 1000000 },
    { id: 'glm-5.3', name: 'GLM-5.3', credits: 'x0.69 credits', contextWindow: 1000000 },
  ],
}

const USAGE = {
  ok: true,
  period: '1d',
  totals: { credits: 12.5, requests: 30, promptTokens: 1000, completionTokens: 200 },
  byModel: [
    { model: 'deepseek-v4.1-flash', credits: 12.5, requests: 30, promptTokens: 1000, completionTokens: 200 },
    { model: 'glm-5.3', credits: 0, requests: 0 },
  ],
}

const QUOTA = {
  object: 'list',
  ok: true,
  data: [
    {
      provider: 'workbuddy',
      kind: 'subscription',
      windows: [{ name: '订阅额度 · hy4-flash', used: 3, remaining: 97, resetsAt: '2026-11-26T00:00:00.000Z' }],
      credits: { unit: 'credits', today: 12.5, requests: { today: 30 } },
    },
  ],
}

function loadClient({ routes = {}, directories = null } = {}) {
  let registered = {}
  let factory = null
  const calls = []

  const fetchStub = async (url) => {
    const target = String(url)
    calls.push(target)
    // Match by containment so a same-origin path and a full loopback URL both resolve.
    const key = Object.keys(routes).find((k) => target.includes(k))
    if (key === undefined) {
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const body = routes[key]
    return { ok: true, status: 200, json: async () => body }
  }

  const requireStub = (name) => {
    if (name === 'react') {
      return {
        createElement: (type, props, ...kids) => ({ type, props: props || {}, kids: kids.flat() }),
        Fragment: 'Fragment',
        // The stub renders once per explicit call: state setters are inert, and an
        // effect runs immediately so its fetch is kicked off. Tests render the
        // component a second time after awaiting that fetch.
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useEffect: (fn) => { try { fn() } catch { /* ignore */ } },
        useMemo: (fn) => fn(),
        memo: (c) => c,
      }
    }
    if (name === 'react-dom') return { createPortal: (node) => node }
    return {}
  }

  const slots = {
    inject: (name, cb) => {
      if (name === 'conversation.input.model.label' || name === 'conversation.input.right') cb()
    },
    register: (options, component) => {
      registered[options.name] = { options, component }
      return () => {}
    },
  }

  const windowStub = {
    __ModuleLoader__: {
      load: (spec) => { factory = spec.factory },
    },
  }

  const previousWindow = globalThis.window
  const previousFetch = globalThis.fetch
  const previousNavigator = globalThis.navigator
  const previousSetInterval = globalThis.setInterval
  const previousClearInterval = globalThis.clearInterval
  globalThis.window = windowStub
  globalThis.fetch = fetchStub
  // The component arms a 60 s refresh timer; keep the test process from staying alive.
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })

  const source = fs.readFileSync(path.join(here, 'client.js'), 'utf8')
  // eslint-disable-next-line no-new-func
  new Function('window', 'require', source)(windowStub, requireStub)
  const plugin = factory(requireStub)
  plugin.apply({
    slots,
    inject: (deps, cb) => {
      if (deps.includes('modelDirectories') && directories) cb({ modelDirectories: directories })
    },
  })

  return {
    registered,
    calls,
    restore() {
      globalThis.window = previousWindow
      globalThis.fetch = previousFetch
      globalThis.setInterval = previousSetInterval
      globalThis.clearInterval = previousClearInterval
      Object.defineProperty(globalThis, 'navigator', { value: previousNavigator, configurable: true })
    },
  }
}

/** A stub of the model-selection Client service: one session's live selection. */
function fakeDirectories(selection) {
  return {
    directoryFor: () => ({
      store: {
        getSnapshot: () => ({ current: selection }),
        subscribe: () => () => {},
      },
    }),
  }
}

/** Flatten the tiny element tree to its text content. */
function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.kids || []).map(textOf).join('')
}

const ROUTES = {
  '/local-bridge/sync': { ok: true },
  '/local-bridge/status': { ok: true, base: 'http://127.0.0.1:8791', providerId: 'local-gateway', sync: { lastSyncError: null, modelIds: ['a'] } },
  '/local-bridge/catalog': CATALOG,
  '/local-bridge/usage': USAGE,
  '/local-bridge/quotas': QUOTA,
}

/** Let the module's in-flight fetch chain settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

const labelOf = (registered) => registered['conversation.input.model.label'].component
const chipOf = (registered) => registered['conversation.input.right'].component

test('the model label reports the SELECTED model, and keeps the model name', async () => {
  const { registered, restore } = loadClient({ routes: ROUTES })
  try {
    const Component = labelOf(registered)
    const render = (id, name) => Component({ model: { id, name }, provider: { id: 'local-gateway' }, placement: 'trigger', selected: true })

    // First render starts the data load; render again once it has landed.
    render('hy4flash-free', 'Hy4 flash')
    await settle()
    const free = textOf(render('hy4flash-free', 'Hy4 flash'))
    const paid = textOf(render('deepseek-v4.1-flash', 'DeepSeek-V4.1-Flash'))
    const glm = textOf(render('glm-5.3', 'GLM-5.3'))

    // The name must survive: this slot is `single` and replaces the built-in label.
    assert.match(paid, /DeepSeek-V4\.1-Flash/)
    assert.match(glm, /GLM-5\.3/)

    assert.match(free, /免费/)
    assert.match(paid, /×0\.11/)
    assert.match(paid, /12\.5/)
    assert.match(glm, /×0\.69/)
    // The three models must not render the same text — that was the reported bug.
    assert.notEqual(free, paid)
    assert.notEqual(paid, glm)
  } finally {
    restore()
  }
})

test('an unknown model still shows its name, without a credit suffix', async () => {
  const { registered, restore } = loadClient({ routes: ROUTES })
  try {
    const Component = labelOf(registered)
    const render = () => Component({ model: { id: 'not-in-catalog', name: 'Mystery model' }, provider: { id: 'local-gateway' }, placement: 'trigger' })
    render()
    await settle()
    const text = textOf(render())
    assert.match(text, /Mystery model/)
    assert.doesNotMatch(text, /×/)
    assert.equal(textOf(Component({})), '')
  } finally {
    restore()
  }
})

test('falls back to the bridge directly when the Host routes are absent', async () => {
  // Only the bridge's own paths answer: the Host half has not been restarted yet.
  const routes = {
    '/v1/catalog': CATALOG,
    '/v1/magpie/usage': USAGE,
    '/v1/magpie/quotas': QUOTA,
  }
  const { registered, calls, restore } = loadClient({ routes })
  try {
    const Component = labelOf(registered)
    const render = () => Component({ model: { id: 'glm-5.3', name: 'GLM-5.3' }, provider: { id: 'local-gateway' }, placement: 'trigger' })
    render()
    await settle()
    const text = textOf(render())
    assert.match(text, /×0\.69/)
    assert.ok(calls.some((u) => u.startsWith('http://127.0.0.1:8791/v1/catalog')))
  } finally {
    restore()
  }
})

test('a label without a provider id gets no credit suffix', async () => {
  // Safety net: if the slot ever renders without owner props, showing nothing is
  // correct — model ids are not unique across providers.
  const { registered, restore } = loadClient({ routes: ROUTES })
  try {
    const Component = labelOf(registered)
    const render = () => Component({ model: { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' }, placement: 'trigger' })
    render()
    await settle()
    const text = textOf(render())
    assert.match(text, /DeepSeek-V4\.1-Flash/)
    assert.doesNotMatch(text, /×/)
  } finally {
    restore()
  }
})

test('another provider gets no WorkBuddy credit label', async () => {
  // The reported bug: DeepSeek's own model id matched WorkBuddy's catalogue entry and
  // was rendered with WorkBuddy's ×0.51.
  const { registered, restore } = loadClient({ routes: ROUTES })
  try {
    const Component = labelOf(registered)
    const render = (providerId) => Component({
      model: { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      provider: { id: providerId, name: providerId },
      placement: 'trigger',
    })
    render('local-gateway')
    await settle()

    const ours = textOf(render('local-gateway'))
    const theirs = textOf(render('deepseek-official'))

    assert.match(ours, /×0\.11/)
    // Name survives, but no credit suffix leaks into another provider's label.
    assert.match(theirs, /DeepSeek-V4\.1-Flash/)
    assert.doesNotMatch(theirs, /×/)
    assert.doesNotMatch(theirs, /积分/)
  } finally {
    restore()
  }
})

test('the totals chip hides when the session is routed to another provider', async () => {
  // WorkBuddy session: the chip renders.
  {
    const { registered, restore } = loadClient({ routes: ROUTES, directories: fakeDirectories({ provider: 'local-gateway', model: 'glm-5.3' }) })
    try {
      const Chip = chipOf(registered)
      const render = () => Chip({ sessionId: 's1' })
      render()
      await settle()
      assert.match(textOf(render()), /WorkBuddy/)
    } finally {
      restore()
    }
  }

  // Session switched to the official DeepSeek route: the chip must disappear.
  {
    const { registered, restore } = loadClient({ routes: ROUTES, directories: fakeDirectories({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' }) })
    try {
      const Chip = chipOf(registered)
      const render = () => Chip({ sessionId: 's1' })
      render()
      await settle()
      assert.equal(render(), null)
    } finally {
      restore()
    }
  }

  // No selection yet: the session default is this route, so the chip stays.
  {
    const { registered, restore } = loadClient({ routes: ROUTES, directories: fakeDirectories(null) })
    try {
      const Chip = chipOf(registered)
      const render = () => Chip({ sessionId: 's1' })
      render()
      await settle()
      assert.match(textOf(render()), /WorkBuddy/)
    } finally {
      restore()
    }
  }

  // Profiles without model selection: the chip keeps its always-visible behaviour.
  {
    const { registered, restore } = loadClient({ routes: ROUTES })
    try {
      const Chip = chipOf(registered)
      const render = () => Chip({ sessionId: 's1' })
      render()
      await settle()
      assert.match(textOf(render()), /WorkBuddy/)
    } finally {
      restore()
    }
  }
})
