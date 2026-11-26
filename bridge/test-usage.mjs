/**
 * Offline tests for the bridge's credit ledger:
 *
 *   node --test bridge/test-usage.mjs
 *
 * No upstream call and no credential are involved: the store is exercised against a
 * throwaway directory.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { UsageStore, foldRequest, summarize, dayKey, windowSince, roundCredit } from './usage-store.mjs'

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wb-usage-'))

test('foldRequest accumulates requests, credits, tokens and per-model rows', () => {
  const day = { date: '2026-11-25', requests: 0, credits: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, errors: 0, byModel: {} }
  foldRequest(day, { model: 'hy4std', credit: 0.01, promptTokens: 10, completionTokens: 5, totalTokens: 15, status: 200 })
  foldRequest(day, { model: 'hy4std', credit: 0.02, promptTokens: 20, completionTokens: 10, totalTokens: 30, status: 200 })
  foldRequest(day, { model: 'glm-5.3', credit: 0.5, promptTokens: 7, completionTokens: 3, totalTokens: 10, status: 502 })
  assert.equal(day.requests, 3)
  assert.equal(day.errors, 1)
  assert.equal(roundCredit(day.credits), 0.53)
  assert.equal(day.byModel['hy4std'].requests, 2)
  assert.equal(roundCredit(day.byModel['hy4std'].credits), 0.03)
  assert.equal(day.byModel['glm-5.3'].requests, 1)
})

test('summarize respects a since boundary and sorts days', () => {
  const day1 = { date: '2026-11-20', requests: 1, credits: 1, promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, errors: 0, byModel: {} }
  const day2 = { date: '2026-11-25', requests: 2, credits: 2, promptTokens: 0, completionTokens: 0, totalTokens: 0, reasoningTokens: 0, cachedTokens: 0, errors: 0, byModel: {} }
  const all = summarize([day2, day1], null)
  assert.equal(all.requests, 3)
  assert.equal(all.credits, 3)
  assert.deepEqual(all.byDay.map((d) => d.date), ['2026-11-20', '2026-11-25'])
  const recent = summarize([day2, day1], Date.parse('2026-11-21T00:00:00'))
  assert.equal(recent.requests, 2)
  assert.equal(recent.credits, 2)
})

test('roundCredit removes float noise', () => {
  assert.equal(roundCredit(0.1 + 0.2), 0.3)
  assert.equal(roundCredit(0), 0)
  assert.equal(roundCredit('nope'), 0)
})

test('windowSince returns local midnight for today and null for all', () => {
  const since = windowSince('today')
  const d = new Date(since)
  assert.equal(d.getHours(), 0)
  assert.equal(d.getMinutes(), 0)
  assert.equal(windowSince('all'), null)
})

test('dayKey is a local calendar date', () => {
  const d = new Date(2026, 10, 25, 23, 30)
  assert.equal(dayKey(d.getTime()), '2026-11-25')
})

test('UsageStore records, aggregates, persists and reloads', () => {
  const dir = tmpDir()
  const store = new UsageStore(dir)
  const at = Date.now()
  store.record({ at, model: 'hy4std', upstreamModel: 'hy4', credit: 0.01, promptTokens: 10, completionTokens: 5, totalTokens: 15, status: 200, stream: true, quota: { model: 'hy4', percent: 3.5, resetAt: '2026-11-25T15:00:00.000Z', sharedModels: [] } })
  store.record({ at, model: 'hy4std', upstreamModel: 'hy4', credit: 0.02, promptTokens: 20, completionTokens: 10, totalTokens: 30, status: 200, stream: false })
  store.record({ at, model: 'glm-5.3', credit: 0, promptTokens: 1, completionTokens: 1, totalTokens: 2, status: 502, stream: false })

  const today = store.summary('today')
  assert.equal(today.requests, 3)
  assert.equal(today.errors, 1)
  assert.equal(roundCredit(today.credits), 0.03)
  assert.equal(store.todayCredits(), 0.03)
  assert.equal(store.totalCredits(), 0.03)
  assert.equal(store.recentRequests(10).length, 3)
  assert.equal(store.quotaState().percent, 3.5)
  assert.equal(store.quotaState().resetAt, '2026-11-25T15:00:00.000Z')

  store.flush()
  const dayFiles = fs.readdirSync(path.join(dir, 'days'))
  assert.equal(dayFiles.length, 1)
  assert.ok(fs.existsSync(path.join(dir, 'recent.jsonl')))
  assert.ok(fs.existsSync(path.join(dir, 'quota.json')))

  const reloaded = new UsageStore(dir)
  assert.equal(reloaded.summary('today').requests, 3)
  assert.equal(roundCredit(reloaded.summary('today').credits), 0.03)
  assert.equal(reloaded.quotaState().percent, 3.5)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('UsageStore survives a corrupt day file and missing directory', () => {
  const dir = tmpDir()
  fs.mkdirSync(path.join(dir, 'days'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'days', '2026-11-25.json'), '{not json')
  const store = new UsageStore(dir)
  assert.equal(store.summary('today').requests, 0)
  assert.equal(store.stats().lastError, null)
  fs.rmSync(dir, { recursive: true, force: true })
})
