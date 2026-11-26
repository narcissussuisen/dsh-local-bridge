/**
 * Offline tests for the bundle's pure parts (no DSH needed):
 *
 *   node --test bundle/test-plugin.mjs
 *
 * Covers the model-mapping rules the live sync depends on (curated entries must keep
 * their reasoning levels, brand-new entries take the catalog's defaults) and the
 * request-trust check that guards the same-origin HTTP routes.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { modelEntry, modelsSignature, normalizeBase, isTrustedRequest } from './host.js'

test('normalizeBase trims and defaults', () => {
  assert.equal(normalizeBase('http://127.0.0.1:8791/'), 'http://127.0.0.1:8791')
  assert.equal(normalizeBase(''), 'http://127.0.0.1:8791')
  assert.equal(normalizeBase(undefined), 'http://127.0.0.1:8791')
  assert.equal(normalizeBase(' http://127.0.0.1:9000/// '), 'http://127.0.0.1:9000')
})

test('modelEntry carries catalog metadata for a new model', () => {
  const entry = {
    id: 'hy4flash',
    name: 'Hy4 flash',
    contextWindow: 960000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: { high: 'high' },
  }
  assert.deepEqual(modelEntry(entry, undefined), {
    id: 'hy4flash',
    name: 'Hy4 flash',
    contextWindow: 960000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: { high: 'high' },
  })
})

test('modelEntry preserves a curated entry instead of downgrading it', () => {
  const previous = {
    id: 'glm-5.3',
    name: 'GLM-5.3',
    contextWindow: 1000000,
    maxTokens: 64000,
    input: ['text', 'image'],
    reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', max: 'max' },
  }
  // Upstream now reports only the default effort for the same id.
  const entry = { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1000000, maxTokens: 64000, input: ['text', 'image'], reasoningEfforts: { high: 'high' } }
  const out = modelEntry(entry, previous)
  assert.deepEqual(out.reasoningEfforts, previous.reasoningEfforts)
  assert.equal(out.name, 'GLM-5.3')
})

test('modelEntry falls back to the curated name and input when the catalog is sparse', () => {
  const previous = { id: 'x', name: 'Pretty name', input: ['text', 'image'] }
  const out = modelEntry({ id: 'x' }, previous)
  assert.equal(out.name, 'Pretty name')
  assert.deepEqual(out.input, ['text', 'image'])
})

test('modelsSignature detects add, remove, retitle and effort changes', () => {
  const a = [{ id: 'a', name: 'A', reasoningEfforts: { high: 'high' } }]
  assert.equal(modelsSignature(a), modelsSignature([{ id: 'a', name: 'A', reasoningEfforts: { high: 'high' } }]))
  assert.notEqual(modelsSignature(a), modelsSignature([{ id: 'a', name: 'A', reasoningEfforts: { high: 'high' } }, { id: 'b', name: 'B' }]))
  assert.notEqual(modelsSignature(a), modelsSignature([{ id: 'a', name: 'A2', reasoningEfforts: { high: 'high' } }]))
  assert.notEqual(modelsSignature(a), modelsSignature([{ id: 'a', name: 'A', reasoningEfforts: { high: 'high', low: 'low' } }]))
  assert.equal(modelsSignature([]), '[]')
})

test('modelEntry preserves fields it does not manage', () => {
  const previous = { id: 'glm-5.3', name: 'GLM-5.3', compat: { chatTemplateArgs: {} }, custom: 1 }
  const out = modelEntry({ id: 'glm-5.3', name: 'GLM-5.3' }, previous)
  assert.deepEqual(out.compat, { chatTemplateArgs: {} })
  assert.equal(out.custom, 1)
})

function fakeReq(host, headers = {}) {
  return { headers: { host, ...headers } }
}

test('isTrustedRequest accepts same-origin loopback requests', () => {
  assert.equal(isTrustedRequest(fakeReq('127.0.0.1:6914')), true)
  assert.equal(isTrustedRequest(fakeReq('localhost:6914')), true)
  assert.equal(isTrustedRequest(fakeReq('127.0.0.1:6914', { origin: 'http://127.0.0.1:6914' })), true)
})

test('isTrustedRequest refuses cross-site, foreign-origin and non-loopback hosts', () => {
  assert.equal(isTrustedRequest(fakeReq('evil.example.com')), false)
  assert.equal(isTrustedRequest(fakeReq('127.0.0.1:6914', { 'sec-fetch-site': 'cross-site' })), false)
  assert.equal(isTrustedRequest(fakeReq('127.0.0.1:6914', { origin: 'https://evil.example.com' })), false)
  assert.equal(isTrustedRequest({ headers: {} }), false)
})
