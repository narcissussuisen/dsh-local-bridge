/**
 * Offline tests for the upstream registry and the per-provider ledger split:
 *
 *   node --test bridge/test-upstreams.mjs
 *
 * No gateway is started: routing is pure, and the ledger is exercised against a
 * throwaway directory.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveModel, upstreamConfig } from './upstreams.mjs'
import { UsageStore, foldRequest, summarize } from './usage-store.mjs'

const upstreams = {
  qoder: { name: 'qoder', prefix: 'qoder/', enabled: true },
  magpie: { name: 'magpie', prefix: 'magpie/', enabled: false },
}

test('resolveModel routes a namespaced id and leaves WorkBuddy ids alone', () => {
  assert.deepEqual(resolveModel('qoder/Fast', upstreams), { provider: 'qoder', upstream: upstreams.qoder, model: 'Fast', via: 'prefix' })
  assert.deepEqual(resolveModel('hy4-preview', upstreams), { provider: 'workbuddy', upstream: null, model: 'hy4-preview', via: 'default' })
  // A disabled upstream must not claim its prefix: DSH would otherwise send the id to
  // a WorkBuddy endpoint that has no such model, and the error would look like a bad key.
  assert.deepEqual(resolveModel('magpie/deepseek-official/x', upstreams), { provider: 'workbuddy', upstream: null, model: 'magpie/deepseek-official/x', via: 'default' })
})

test('resolveModel strips only the longest matching prefix', () => {
  const u = {
    a: { name: 'a', prefix: 'x/', enabled: true },
    b: { name: 'b', prefix: 'x/y/', enabled: true },
  }
  const r = resolveModel('x/y/z', u)
  assert.equal(r.provider, 'b')
  assert.equal(r.model, 'z')
})

test('upstreamConfig defaults: qoder on, magpie off, ids prefixed with a slash', () => {
  const cfg = upstreamConfig()
  assert.equal(cfg.qoder.enabled, true)
  assert.equal(cfg.qoder.prefix, 'qoder/')
  assert.equal(cfg.magpie.enabled, false)
  assert.ok(!cfg.qoder.baseUrl.endsWith('/'))
})

test('foldRequest keeps engines apart: WorkBuddy total unchanged, per-provider rows added', () => {
  const day = { date: '2026-11-25', requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, errors: 0, byModel: {} }
  foldRequest(day, { model: 'hy4std', credit: 0.01, promptTokens: 10, completionTokens: 5, totalTokens: 15, status: 200 })
  foldRequest(day, { model: 'Fast', provider: 'qoder', unit: 'credits', credit: 0.4, promptTokens: 7, completionTokens: 3, totalTokens: 10, status: 200 })
  assert.equal(day.requests, 2)
  // The legacy total must stay WorkBuddy-only; qoder's credits live in its own bucket.
  assert.equal(day.credits, 0.01)
  assert.equal(day.byProvider.qoder.credits, 0.4)
  assert.equal(day.byProvider.workbuddy.unit, 'credits')
  assert.equal(day.byModel['qoder/Fast'].credits, 0.4)
  assert.ok(day.byModel['hy4std'])
})

test('summarize backfills a day written before the provider split as WorkBuddy', () => {
  const legacy = {
    date: '2026-11-20', requests: 2, credits: 1.5, promptTokens: 4, completionTokens: 2,
    totalTokens: 6, reasoningTokens: 0, cachedTokens: 0, errors: 0,
    byModel: { hy4std: { requests: 2, credits: 1.5, promptTokens: 4, completionTokens: 2, totalTokens: 6 } },
  }
  const s = summarize([legacy], null)
  assert.equal(s.byProvider.workbuddy.requests, 2)
  assert.equal(s.byProvider.workbuddy.credits, 1.5)
  assert.equal(s.byProvider.workbuddy.unit, 'credits')
})

test('UsageStore keeps the per-provider split across a reload', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-usage-'))
  const store = new UsageStore(dir)
  const at = Date.now()
  const base = { at, promptTokens: 1, completionTokens: 1, totalTokens: 2, status: 200, stream: false }
  store.record({ ...base, model: 'hy4std', provider: 'workbuddy', unit: 'credits', credit: 0.01 })
  store.record({ ...base, model: 'Fast', provider: 'qoder', unit: 'credits', credit: 0.4 })
  store.flush()

  const reloaded = new UsageStore(dir)
  const s = reloaded.summary('today')
  assert.equal(s.requests, 2)
  assert.equal(s.byProvider.qoder.requests, 1)
  assert.equal(s.byProvider.qoder.credits, 0.4)
  assert.equal(s.byProvider.workbuddy.credits, 0.01)
  assert.equal(s.byModel['qoder/Fast'].requests, 1)
  assert.equal(reloaded.recentRequests(10).find((r) => r.provider === 'qoder').unit, 'credits')
  fs.rmSync(dir, { recursive: true, force: true })
})
