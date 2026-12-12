// Offline check of tool-stream-guard.mjs.
//
// Reproduces the 2026-12-12 defect from the other side: the upstream ended an SSE
// stream in the middle of `function.arguments`, the pass-through bridge reported it
// as a finished turn, and DSH died parsing it as
// `Tool call "pwsh": Unterminated string in JSON at position 410`.
//
// The guard is pure, so no server and no upstream are needed here.

import assert from 'node:assert'
import { createToolCallGuard, describeGuardFailure } from './tool-stream-guard.mjs'

const chunk = (delta, finish = null) => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }] })
const call = (index, fn) => ({ index, ...fn })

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

// 1. Arguments split over three deltas, then a terminal finish_reason.
check('complete tool call split across deltas', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'c1', function: { name: 'run_command', arguments: '{"command": "' } })] }))
  g.observe(chunk({ tool_calls: [call(0, { function: { arguments: "Get-Content C:\\\\x.js -Raw" } })] }))
  g.observe(chunk({ tool_calls: [call(0, { function: { arguments: '"}' } })] }))
  g.observe(chunk({}, 'tool_calls'))
  const v = g.inspect()
  assert.equal(v.calls, 1)
  assert.equal(v.broken.length, 0)
  assert.equal(v.failed, false)
  assert.equal(v.finishReason, 'tool_calls')
})

// 2. The real failure: the string stops mid-path and no finish_reason ever arrives.
check('truncated arguments are rejected', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'c1', function: { name: 'run_command', arguments: '{"command": "$f=\'C:\\\\Users\\\\yzp\\\\.dsh\\\\' } })] }))
  g.observe(chunk({ tool_calls: [call(0, { function: { arguments: 'profiles\\\\desktop\\\\node_modules\\\\dsh-mnemon\\\\lib\\\\client.js\';' } })] }))
  const v = g.inspect()
  assert.equal(v.failed, true)
  assert.equal(v.broken.length, 1)
  assert.equal(v.broken[0].index, 0)
  assert.ok(v.broken[0].length > 40)
  assert.match(describeGuardFailure(v), /arguments incomplete/)
})

// 3. A finish_reason with unparseable arguments is still a failure: the client cannot use it.
check('finish_reason does not excuse broken arguments', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'c1', function: { name: 'x', arguments: '{"a":' } })] }))
  g.observe(chunk({}, 'tool_calls'))
  assert.equal(g.inspect().failed, true)
})

// 4. Plain prose, no tool call: a missing finish_reason must NOT be fatal.
check('text-only stream without finish_reason passes', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ content: 'hello' }))
  g.observe(chunk({ content: ' world' }))
  const v = g.inspect()
  assert.equal(v.sawToolCall, false)
  assert.equal(v.failed, false)
})

// 5. Zero-argument tool: empty argument strings are not broken JSON.
check('zero-argument tool call passes', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'c1', function: { name: 'get_time', arguments: '' } })] }))
  g.observe(chunk({}, 'tool_calls'))
  assert.equal(g.inspect().failed, false)
})

// 6. Parallel calls: one good, one truncated — the turn still must not be accepted.
check('parallel calls with one truncated', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'a', function: { name: 'x', arguments: '{"ok":1}' } })] }))
  g.observe(chunk({ tool_calls: [call(1, { id: 'b', function: { name: 'y', arguments: '{"bad":' } })] }))
  g.observe(chunk({}, 'tool_calls'))
  const v = g.inspect()
  assert.equal(v.calls, 2)
  assert.equal(v.broken.length, 1)
  assert.equal(v.broken[0].index, 1)
  assert.equal(v.failed, true)
})

// 7. Non-object but valid JSON (e.g. a bare string) is acceptable: some models do this.
check('valid non-object JSON passes', () => {
  const g = createToolCallGuard()
  g.observe(chunk({ tool_calls: [call(0, { id: 'a', function: { name: 'x', arguments: '"literal"' } })] }))
  g.observe(chunk({}, 'tool_calls'))
  assert.equal(g.inspect().failed, false)
})

// 8. Chunks without choices (usage-only tail) must be ignored, not crash.
check('usage-only tail chunk is ignored', () => {
  const g = createToolCallGuard()
  g.observe({ object: 'chat.completion.chunk', choices: [], usage: { total_tokens: 5 } })
  g.observe(null)
  g.observe({})
  assert.equal(g.inspect().failed, false)
})

console.log(failed === 0 ? '\nall guard checks passed' : `\n${failed} guard check(s) failed`)
process.exit(failed === 0 ? 0 : 1)
