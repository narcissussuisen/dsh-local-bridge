/**
 * Offline end-to-end test for the Host half (no DSH, no real bridge):
 *
 *   node --test bundle/test-sync.mjs
 *
 * A local HTTP server stands in for the bridge; a fake Cordis context provides the
 * services the plugin asks for. The test drives `apply()` and then the registered
 * same-origin routes exactly as the Client half would, and asserts that:
 *
 *   - every bridge engine becomes its own provider group (WorkBuddy stays on the
 *     configured provider id, other engines become `local-bridge-<engine>`);
 *   - each group carries its own headers, so the bridge can route by header;
 *   - an identical split is a no-op;
 *   - a provider group whose engine disappeared is pruned;
 *   - an engine that is offline (zero models) keeps its last known list instead of
 *     being emptied, because `models: []` makes pi-ai reject the whole route;
 *   - the settings.mutate fallback is used when no config editor exists;
 *   - the routes refuse a cross-site request;
 *   - `syncModels: false` disables writes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { apply } from './host.js'

const PROVIDERS = {
  ok: true,
  service: 'local-bridge',
  generatedAt: '2026-11-25T00:00:00.000Z',
  providers: [
    {
      id: 'workbuddy',
      displayName: 'WorkBuddy',
      unit: 'credits',
      enabled: true,
      header: null,
      models: [
        { id: 'hy4std', name: 'Hy4', contextWindow: 960000, maxTokens: 64000, input: ['text', 'image'], supportsTools: true },
        { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], supportsTools: true },
      ],
    },
    {
      id: 'qoder',
      displayName: 'Qoder',
      unit: 'credits',
      enabled: true,
      header: { name: 'x-bridge-upstream', value: 'qoder' },
      models: [
        { id: 'Fast', name: 'Fast', supportsTools: false },
        { id: 'Qwen3.8-Max', name: 'Qwen3.8-Max', supportsTools: false },
      ],
    },
  ],
}

async function withBridge(fn) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/v1/providers')) {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(PROVIDERS))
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

const WbModels = [
  { id: 'hy4std', name: 'Hy4', contextWindow: 960000, maxTokens: 64000, input: ['text', 'image'] },
  { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'] },
]
const QoderModels = [
  { id: 'Fast', name: 'Fast', input: ['text'] },
  { id: 'Qwen3.8-Max', name: 'Qwen3.8-Max', input: ['text'] },
]

const currentConfig = ({ wb = [{ id: 'stale', name: 'Stale' }], extra = {} } = {}) => ({
  providers: {
    'local-gateway': {
      displayName: 'WorkBuddy',
      api: 'openai-completions',
      baseURL: 'http://127.0.0.1:8791/v1',
      headers: { Authorization: 'Bearer local-gateway-placeholder' },
      models: wb,
    },
    ...extra,
  },
  compat: { supportsStore: false },
})

test('sync writes one provider group per bridge engine through configEditor.edit', async () => {
  await withBridge(async (base) => {
    const edits = []
    const editor = {
      entries: () => [{ options: { id: 'llm-pi-ai', config: currentConfig() } }],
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
    const written = edits[0].providers

    // WorkBuddy keeps the configured provider id and its own models.
    assert.deepEqual(written['local-gateway'].models.map((m) => m.id), ['hy4std', 'glm-5.3'])
    assert.equal(written['local-gateway'].displayName, 'WorkBuddy')
    assert.deepEqual(written['local-gateway'].headers, { Authorization: 'Bearer local-gateway-placeholder' })

    // Qoder is its own group, with the routing header the bridge needs.
    const qoder = written['local-bridge-qoder']
    assert.ok(qoder, 'qoder group written')
    assert.equal(qoder.displayName, 'Qoder')
    assert.equal(qoder.api, 'openai-completions')
    assert.equal(qoder.baseURL, base + '/v1')
    assert.deepEqual(qoder.models.map((m) => m.id), ['Fast', 'Qwen3.8-Max'])
    assert.equal(qoder.headers.Authorization, 'Bearer local-gateway-placeholder')
    assert.equal(qoder.headers['x-bridge-upstream'], 'qoder')
    assert.equal(edits[0].compat.supportsStore, false)
  })
})

test('an identical engine split does not write anything', async () => {
  await withBridge(async (base) => {
    let writes = 0
    const editor = {
      entries: () => [{
        options: {
          id: 'llm-pi-ai',
          config: currentConfig({
            wb: WbModels,
            extra: {
              'local-bridge-qoder': {
                displayName: 'Qoder',
                api: 'openai-completions',
                baseURL: base + '/v1',
                headers: { Authorization: 'Bearer local-gateway-placeholder', 'x-bridge-upstream': 'qoder' },
                models: QoderModels,
              },
            },
          }),
        },
      }],
      edit: async () => { writes++ },
    }
    const { ctx, routes } = fakeCtx({ editor })
    apply(ctx, { baseURL: base, syncModels: true })
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), fakeRes())
    assert.equal(writes, 0)
  })
})

test('an engine that disappeared from the bridge is pruned from the picker', async () => {
  await withBridge(async (base) => {
    const edits = []
    const editor = {
      entries: () => [{
        options: {
          id: 'llm-pi-ai',
          config: currentConfig({ wb: WbModels, extra: { 'local-bridge-dead': { displayName: 'Dead', models: [{ id: 'x', name: 'x' }] } } }),
        },
      }],
      edit: async (entry, change) => { edits.push(change(entry.options.config, {})) },
    }
    const { ctx, routes } = fakeCtx({ editor })
    apply(ctx, { baseURL: base, syncModels: true })
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), fakeRes())
    assert.equal(edits.length, 1)
    assert.equal(edits[0].providers['local-bridge-dead'], undefined)
    assert.ok(edits[0].providers['local-bridge-qoder'])
  })
})

test('an offline engine keeps its last known model list', async () => {
  // The bridge lists the engine (its switch is on) but reports zero models, which is
  // what 8317 being down looked like: /v1/providers answered `qoder: []`. Writing that
  // through made pi-ai reject `local-bridge-qoder` ("resolves no models") and removed
  // every Qoder model from the picker.
  const OFFLINE = {
    ...PROVIDERS,
    providers: [PROVIDERS.providers[0], { ...PROVIDERS.providers[1], models: [] }],
  }
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(req.url.startsWith('/v1/providers') ? OFFLINE : {}))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    let writes = 0
    const editor = {
      entries: () => [{
        options: {
          id: 'llm-pi-ai',
          config: currentConfig({
            wb: WbModels,
            extra: {
              'local-bridge-qoder': {
                displayName: 'Qoder',
                api: 'openai-completions',
                baseURL: base + '/v1',
                headers: { Authorization: 'Bearer local-gateway-placeholder', 'x-bridge-upstream': 'qoder' },
                models: QoderModels,
              },
            },
          }),
        },
      }],
      edit: async () => { writes++ },
    }
    const { ctx, routes } = fakeCtx({ editor })
    apply(ctx, { baseURL: base, syncModels: true })
    const res = fakeRes()
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), res)
    const body = JSON.parse(res.body)
    assert.equal(body.ok, true)
    assert.match(String(body.sync.stale), /local-bridge-qoder/)
    // The list is unchanged, so nothing is rewritten and the picker keeps its models.
    assert.equal(writes, 0)
  } finally {
    server.closeAllConnections?.()
    server.close()
  }
})

test('falls back to settings.mutate when there is no config editor', async () => {
  await withBridge(async (base) => {
    const writes = []
    const settings = {
      get: (ns) => (ns === 'llm-pi-ai' ? { providers: { 'local-gateway': { models: [] } } } : undefined),
      mutate: async (ns, ops) => { writes.push({ ns, ops }) },
    }
    const { ctx, routes } = fakeCtx({ settings })
    apply(ctx, { baseURL: base, syncModels: true })
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), fakeRes())
    assert.equal(writes.length, 1)
    assert.equal(writes[0].ns, 'llm-pi-ai')
    const byPath = new Map(writes[0].ops.map((op) => [op.path.join('.'), op.value]))
    assert.deepEqual(byPath.get('providers.local-gateway.models').map((m) => m.id), ['hy4std', 'glm-5.3'])
    const qoder = byPath.get('providers.local-bridge-qoder')
    assert.ok(qoder)
    assert.equal(qoder.headers['x-bridge-upstream'], 'qoder')
    assert.deepEqual(qoder.models.map((m) => m.id), ['Fast', 'Qwen3.8-Max'])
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
    const editor = { entries: () => [{ options: { id: 'llm-pi-ai', config: currentConfig({ wb: [] }) } }] }
    const { ctx, routes } = fakeCtx({ settings, editor })
    apply(ctx, { baseURL: base, syncModels: false })
    const res = fakeRes()
    await routes.get('/local-bridge/sync').handler(req('/local-bridge/sync'), res)
    assert.equal(touched, 0)
    assert.equal(JSON.parse(res.body).ok, true)
  })
})
