// Offline check of bodyVariants() in wb-bridge.mjs.
//
// 2026-12-12: a request that declared 20+ tools could come back from the bridge with the
// whole `tools` array silently deleted, because the 11128 fallback list ended with
// `no-tools` / `no-tools+trim-40`. The model then answered with `<invoke ...>` prose, the
// turn "completed" without doing anything, and the credits were already spent.
//
// bodyVariants is pure apart from one module flag, so it is extracted from the real
// source and evaluated with that flag supplied as a parameter.

import assert from 'node:assert'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wb-bridge.mjs')
const src = fs.readFileSync(SRC, 'utf8')

const grab = (name) => {
  const re = new RegExp(`^function ${name}\\([\\s\\S]*?\\n}`, 'm')
  const m = re.exec(src)
  if (!m) throw new Error(`could not extract ${name}`)
  return m[0]
}

const build = (systemRoleRejected) => new Function(
  'foldSystemIntoUser', 'systemRoleRejected', 'bodyVariants', // eslint-disable-line no-new-func
  `${grab('bodyVariants')}; return bodyVariants`,
)(() => true, systemRoleRejected)

const request = {
  model: 'deepseek-v4.1-flash',
  stream: true,
  messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
  tools: [{ type: 'function', function: { name: 'run_command', parameters: { type: 'object' } } }],
  tool_choice: 'auto',
}
// >42 messages so the trim variants are actually offered
for (let i = 0; i < 60; i += 1) request.messages.push({ role: 'user', content: `m${i}` })
const prepared = JSON.stringify(request)

let failed = 0
function check(name, fn) {
  try {
    fn()
    console.log(`ok   ${name}`)
  } catch (e) {
    failed += 1
    console.log(`FAIL ${name}: ${e.message}`)
  }
}

check('every variant keeps the tool set by default', () => {
  delete process.env.WB_BRIDGE_ALLOW_NO_TOOLS
  const variants = build(false)(prepared)
  assert.ok(variants.length >= 3, 'expected several fallbacks')
  for (const v of variants) {
    assert.ok(!v.name.startsWith('no-tools'), `variant ${v.name} dropped the tools`)
    const parsed = JSON.parse(v.body)
    assert.ok(Array.isArray(parsed.tools) && parsed.tools.length === 1, `variant ${v.name} has no tools`)
    assert.equal(parsed.tool_choice, 'auto', `variant ${v.name} dropped tool_choice`)
  }
})

check('the learned system-role flag still reorders without dropping tools', () => {
  const variants = build(true)(prepared)
  assert.equal(variants[0].name, 'system-as-user')
  for (const v of variants) assert.ok(!v.name.startsWith('no-tools'))
})

check('dropping tools needs the explicit opt-in', () => {
  process.env.WB_BRIDGE_ALLOW_NO_TOOLS = '1'
  try {
    const names = build(false)(prepared).map((v) => v.name)
    assert.ok(names.includes('no-tools'), `expected an explicit no-tools fallback, got ${names.join(',')}`)
  } finally {
    delete process.env.WB_BRIDGE_ALLOW_NO_TOOLS
  }
})

check('a tool-free request is unaffected', () => {
  const bare = JSON.stringify({ model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  const variants = build(false)(bare)
  // as-prepared plus the role swap this stub always reports as available; nothing else.
  assert.deepEqual(variants.map((v) => v.name), ['as-prepared', 'system-as-user'])
  for (const v of variants) assert.equal(JSON.parse(v.body).tools, undefined)
})

console.log(failed === 0 ? '\nall bodyVariants checks passed' : `\n${failed} bodyVariants check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
