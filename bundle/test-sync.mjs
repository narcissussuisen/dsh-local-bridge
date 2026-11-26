/**
 * Offline end-to-end test for the Host half (no DSH, no real bridge):
 *
 *   node --test bundle/test-sync.mjs
 *
 * A local HTTP server stands in for the bridge; a fake Cordis context provides the
 * services the plugin asks for. The test drives `apply()` and then the registered
 * same-origin routes exactly as the Client half would, and asserts that:
 *
 *   - a changed catalog is written through the runtime settings path;
 *   - an identical catalog is a no-op;
 *   - the configEditor fallback is used when settings.mutate refuses;
 *   - the routes refuse a cross-site request;
 *   - `syncModels: false` disables writes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { apply } from './host.js'

const CATALOG = {
  ok: true,
  hash: 'abc123',
  fetchedAt: '2026-11-25T00:00:00.000Z',
  source: 'agent "cli"',
  error: null,
  models: [
    { id: 'hy4std', name: 'Hy4', contextWindow: 960000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { high: 'high' }, credits: 'x0.29 credits' },
    { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { high: 'high' } },
  ],
}

async function withBridge(fn) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/catalog')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(CATALOG))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    await fn(base)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
}

function fakeCtx({ settings = null, editor = null } = {}) {
  const routes = new Map()
  const ctx = {
    timer: {
      timeout: () => () => {},
      interval: () => () => {},
    },
    effect: (fn) => {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get: (name) => {
      if (name === 'settings') return settings ?? undefined
      if (name === 'configEditor') return editor ?? undefined
      return undefined
    },
    inject: (deps, cb) => {
      if (deps.includes('webServer')) {
        cb({ webServer: { register: (route) => { routes.set(route.path, route); return () => routes.delete(route.path) } } })
      }
    },
  }
  return { ctx, routes }
}

function fakeRes() {
  return {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(text) { this.body = text },
  }
}

const req = (url, headers = {}) => ({ method: 'GET', url, headers: { host: '127.0.0.1:6914', ...headers } })

const currentConfig = (models) => ({
  providers: {
    'local-gateway': {
      displayName: 'WorkBuddy',
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:8791/v1',
      headers: { Authorization: 'Bearer local-gateway-placeholder' },
      models,
    },
  },
  compat: { supportsStore: false },
})

const upToDateModels = () => [
  { id: 'hy4std', name: 'Hy4', contextWindow: 960000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { high: 'high' } },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { high: 'high' } },
]

test('sync writes the bridge catalog through configEditor.edit', async () => {
  await withBridge(async (base) => {
    const edits = []
    const editor = {
      entries: () => [{ options: { id: 'llm-pi-ai', config: currentConfig([{ id: 'stale', name: 'Stale' }]) } }],
      edit: async (entry, change) => { edits.push(change(entry.options.config, {})) },
    }
    const { ctx, routes } = fakeCtx({ settings: { mutate: async () => { throw new Error('should not be used') } }, editor })
    apply(ctx, { baseURL: base, syncModels: true })

    const res = fakeRes()
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync?force=1'), res)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.equal(typeof body.syncedAt, 'string')

    assert.equal(edits.length, 1)
    const written = edits[0].providers['local-gateway'].models
    assert.deepEqual(written.map((m) => m.id), ['hy4std', 'glm-5.3'])
    assert.equal(written[0].contextWindow, 960000)
    assert.deepEqual(written[0].reasoningEfforts, { high: 'high' })
    assert.equal(edits[0].providers['local-gateway'].displayName, 'WorkBuddy')
  })
})

test('an identical catalog does not write anything', async () => {
  await withBridge(async (base) => {
    let writes = 0
    const settings = { mutate: async () => { writes++ } }
    const editor = {
      entries: () => [{ options: { id: 'llm-pi-ai', config: currentConfig(upToDateModels()) } }],
      edit: async () => { writes++ },
    }
    const { ctx, routes } = fakeCtx({ settings, editor })
    apply(ctx, { baseURL: base, syncModels: true })
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), fakeRes())
    assert.equal(writes, 0)
  })
})

test('falls back to settings.mutate when there is no config editor', async () => {
  await withBridge(async (base) => {
    const writes = []
    const settings = { mutate: async (ns, ops) => { writes.push({ ns, ops }) } }
    const { ctx, routes } = fakeCtx({ settings })
    apply(ctx, { baseURL: base, syncModels: true })
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), fakeRes())
    assert.equal(writes.length, 1)
    assert.equal(writes[0].ns, 'llm-pi-ai')
    assert.deepEqual(writes[0].ops[0].path, ['providers', 'local-gateway', 'models'])
    assert.deepEqual(writes[0].ops[0].value.map((m) => m.id), ['hy4std', 'glm-5.3'])
  })
})

test('routes refuse cross-site requests and still serve status', async () => {
  await withBridge(async (base) => {
    const { ctx, routes } = fakeCtx({ settings: { mutate: async () => {} } })
    apply(ctx, { baseURL: base, syncModels: true })

    const blocked = fakeRes()
    await routes.get('/local-bridge/status').handler(req('/local-bridge/status', { 'sec-fetch-site': 'cross-site' }), blocked)
    assert.equal(blocked.status, 403)

    const ok = fakeRes()
    await routes.get('/local-bridge/status').handler(req('/local-bridge/status'), ok)
    assert.equal(ok.status, 200)
    assert.equal(JSON.parse(ok.body).ok, true)
  })
})

test('sync is skipped when syncModels is false', async () => {
  await withBridge(async (base) => {
    let touched = 0
    const settings = { mutate: async () => { touched++ } }
    const editor = { entries: () => [{ options: { id: 'llm-pi-ai', config: currentConfig([]) } }] }
    const { ctx, routes } = fakeCtx({ settings, editor })
    apply(ctx, { baseURL: base, syncModels: false })
    const res = fakeRes()
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), res)
    assert.equal(touched, 0)
    assert.equal(JSON.parse(res.body).ok, true)
  })
})
