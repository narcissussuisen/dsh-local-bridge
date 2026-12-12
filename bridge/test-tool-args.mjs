// Offline check of the tool_call argument repair path in wb-bridge.mjs.
//
// Reproduces the exact defect seen on 2026-12-12: a session history carried a
// tool_call whose `function.arguments` was PowerShell table output instead of JSON,
// which made the provider reject every request with 400/11133.
//
// The three functions are pure, so we extract them from the real source and run
// them directly — no server and no upstream needed.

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
const harness = [grab('tryJsonObject'), grab('salvageArguments'), grab('repairToolArguments')].join('\n\n')
const api = new Function(`${harness}\nreturn { tryJsonObject, salvageArguments, repairToolArguments };`)()
const { tryJsonObject, salvageArguments, repairToolArguments } = api

let failures = 0
const check = (label, cond, detail = '') => {
  const mark = cond ? 'PASS' : 'FAIL'
  if (!cond) failures++
  console.log(`  [${mark}] ${label}${detail ? ' :: ' + detail : ''}`)
}

// The exact byte shape of the broken entry: CRLF + Format-Table output.
const brokenArgs =
  '\r\nFullName\r\n--------\r\nC:\\Users\\YZP\\.dsh\\sessions\\a\r\nC:\\Users\\YZP\\.dsh\\sessions\\b\r\n'
const ctx = (calls) => ({ messages: [{ role: 'assistant', content: '', tool_calls: calls }] })
const call = (id, args) => ({ id, type: 'function', function: { name: 'pwsh', arguments: args } })

console.log('tryJsonObject')
check('plain object parses', tryJsonObject('{"command":"x"}') !== null)
check('empty object parses', tryJsonObject('{}') !== null)
check('array rejected', tryJsonObject('[]') === null)
check('scalar rejected', tryJsonObject('42') === null)
check('broken rejected', tryJsonObject(brokenArgs) === null)

console.log('salvageArguments')
const salvaged = salvageArguments('junk before {"command":"Get-ChildItem"} junk after')
check('recovers embedded object', salvaged === '{"command":"Get-ChildItem"}', String(salvaged))
check('no braces -> null', salvageArguments(brokenArgs) === null)
check('brace soup -> null', salvageArguments('{not json} also {nope}') === null)
check('nested object kept intact', tryJsonObject(salvageArguments('x {"a":{"b":1}} y'))?.a?.b === 1)

console.log('repairToolArguments')
let body = ctx([call('c1', '{"command":"Get-ChildItem"}')])
let report = repairToolArguments(body)
check('valid call untouched', body.messages[0].tool_calls[0].function.arguments === '{"command":"Get-ChildItem"}')
check('valid call reports 0', report.repaired === 0)

body = ctx([call('c1', brokenArgs)])
report = repairToolArguments(body)
check('broken call becomes {}', body.messages[0].tool_calls[0].function.arguments === '{}', body.messages[0].tool_calls[0].function.arguments)
check('broken call reports 1', report.repaired === 1)
check('report names the call id', report.examples[0]?.id === 'c1', JSON.stringify(report.examples))

body = ctx([call('c1', 'junk {"command":"x"}')])
report = repairToolArguments(body)
check('salvageable call repaired by salvage', body.messages[0].tool_calls[0].function.arguments === '{"command":"x"}')
check('salvage flagged', report.examples[0]?.salvaged === true)

const cases = [
  ['null arguments', null, '{}'],
  ['undefined arguments', undefined, '{}'],
  ['empty string', '', '{}'],
  ['array arguments', '[]', '{}'],
  ['scalar arguments', '42', '{}'],
]
for (const [label, args, want] of cases) {
  body = ctx([call('c1', args)])
  repairToolArguments(body)
  check(label, body.messages[0].tool_calls[0].function.arguments === want, body.messages[0].tool_calls[0].function.arguments)
}

body = ctx([call('ok', '{"a":1}'), call('bad', brokenArgs), call('ok2', '{"b":[1,2]}')])
report = repairToolArguments(body)
check('mixed: only broken one touched', body.messages[0].tool_calls[0].function.arguments === '{"a":1}' && body.messages[0].tool_calls[1].function.arguments === '{}' && body.messages[0].tool_calls[2].function.arguments === '{"b":[1,2]}')
check('mixed: count is 1', report.repaired === 1)

body = { messages: [{ role: 'user', content: 'hi' }] }
report = repairToolArguments(body)
check('messages without tool_calls untouched', report.repaired === 0 && body.messages[0].content === 'hi')
check('missing function is skipped', repairToolArguments({ messages: [{ tool_calls: [{ id: 'x' }] }] }).repaired === 0)
check('null body is safe', repairToolArguments(null).repaired === 0)

// The real archived request: one broken entry among ~1022 messages must be the ONLY repair.
const archive = path.join(path.dirname(fileURLToPath(import.meta.url)), 'failed-body-1797076111225.json')
if (fs.existsSync(archive)) {
  const big = JSON.parse(fs.readFileSync(archive, 'utf8'))
  const r = repairToolArguments(big)
  check('archived body: repairs exactly the damaged entry', r.repaired === 1, `repaired=${r.repaired} ${JSON.stringify(r.examples)}`)
} else {
  console.log('  [SKIP] archived failed body not present')
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
