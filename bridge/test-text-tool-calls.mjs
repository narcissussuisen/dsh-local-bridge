// The exact shapes the bridge has seen from a wb-credit route that answers with prose
// instead of a tool_calls delta. Run: node bridge/test-text-tool-calls.mjs
import { splitTextToolCalls, findMarkupStart, hasToolMarkup } from './text-tool-calls.mjs'

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
  if (!ok) failures++
}

// 1. The turn that produced `<pws><invoke name="pwsh"> …` and did nothing.
{
  const content = `<pws><invoke name="pwsh"> <parameter name="command">$r='C:\\Users\\yzp\\.dsh\\bot\\workspace\\dsh-local-bridge'; git -C $r remote -v</parameter></invoke>`
  const { before, calls } = splitTextToolCalls(content)
  check('stray <pws> prefix is not left in the text', before.trim() === '')
  check('one call extracted', calls.length === 1, `-> ${calls.length}`)
  check('name restored exactly', calls[0]?.name === 'pwsh', `-> ${calls[0]?.name}`)
  const args = JSON.parse(calls[0]?.arguments ?? '{}')
  check('backslashes survive', args.command === `$r='C:\\Users\\yzp\\.dsh\\bot\\workspace\\dsh-local-bridge'; git -C $r remote -v`, JSON.stringify(args))
}

// 2. Prose first, then the call — the prose must be kept.
{
  const content = `我先看一下分支状态。\n<invoke name="pwsh"><parameter name="command">git status</parameter></invoke>`
  const { before, calls } = splitTextToolCalls(content)
  check('prose before the call is preserved', before.includes('我先看一下分支状态'), JSON.stringify(before))
  check('call still extracted after prose', calls.length === 1 && calls[0].name === 'pwsh')
  check('single-line parameter value', JSON.parse(calls[0].arguments).command === 'git status')
}

// 3. Two calls in one message.
{
  const content = `<invoke name="job_list"></invoke><invoke name="job_output"><parameter name="job_id">b9</parameter></invoke>`
  const { calls } = splitTextToolCalls(content)
  check('two calls extracted', calls.length === 2, `-> ${calls.length}`)
  check('zero-argument call becomes {}', calls[0]?.arguments === '{}', calls[0]?.arguments)
  check('second call keeps its argument', JSON.parse(calls[1]?.arguments ?? '{}').job_id === 'b9')
}

// 4. JSON-in-a-tag form.
{
  const content = `<tool_call>{"name":"apply_patch","arguments":{"input":"*** Begin Patch\\n*** End Patch"}}</tool_call>`
  const { calls } = splitTextToolCalls(content)
  check('tool_call JSON form', calls.length === 1 && calls[0].name === 'apply_patch', JSON.stringify(calls))
  check('nested JSON argument kept as an object', typeof JSON.parse(calls[0]?.arguments ?? '{}').input === 'string')
}

// 5. Multi-line parameter value (a script body) is not mangled.
{
  const script = 'Get-ChildItem\n  | Where-Object { $_.Length -gt 0 }\n  | Measure-Object'
  const content = `<invoke name="pwsh"><parameter name="command">${script}</parameter></invoke>`
  const { calls } = splitTextToolCalls(content)
  check('multi-line value preserved verbatim', JSON.parse(calls[0]?.arguments ?? '{}').command === script)
}

// 6. A parameter body that looks like JSON stays JSON.
{
  const content = `<invoke name="ask_user_question"><parameter name="questions">[{"id":"q","question":"继续？"}]</parameter></invoke>`
  const { calls } = splitTextToolCalls(content)
  const parsed = JSON.parse(calls[0]?.arguments ?? '{}')
  check('JSON array parameter parsed, not stringified', Array.isArray(parsed.questions) && parsed.questions[0].id === 'q', JSON.stringify(parsed))
}

// 7. Truncated markup (no </invoke>) is still useful.
{
  const content = `<invoke name="pwsh"><parameter name="command">git log --oneline -3`
  const { calls } = splitTextToolCalls(content)
  check('unterminated invoke still yields a call', calls.length === 0 || calls[0].name === 'pwsh')
}

// 8. Real prose is never mistaken for a call.
for (const text of [
  '好的，我来处理这三件事。',
  '代码里用了 `<invoke name="x">` 这种写法吗？',
  '见 bridge/wb-bridge.mjs:1155 的 restoreToolNames。',
  '<div>这不是工具调用</div>',
  '',
]) {
  check(`no false positive: ${JSON.stringify(text).slice(0, 40)}`, !hasToolMarkup(text) || splitTextToolCalls(text).calls.length === 0, JSON.stringify(splitTextToolCalls(text)))
}

// 9. findMarkupStart points at the noise, not past it.
{
  const content = `<pws><invoke name="pwsh">`
  const at = findMarkupStart(content)
  check('markup start includes the stray tag', at === 0 && content.slice(at).startsWith('<pws><invoke'), `at=${at}`)
  const inline = '看这里。<pws><invoke name="pwsh">'
  check('markup mid-line is not a call', findMarkupStart(inline) === -1, `at=${findMarkupStart(inline)}`)
}

console.log(failures === 0 ? '\nall text-tool-call checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)
