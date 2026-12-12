// Tool calls that arrive as prose instead of as `tool_calls`.
//
// Some engines behind this bridge answer a tool-bearing request with the call written
// into `content` — `<pws><invoke name="pwsh"> <parameter name="command">…` — because the
// model was trained on a text tool protocol and the channel never produced a native
// `tool_calls` delta. DSH then renders that markup as an ordinary assistant message: the
// turn "completes", nothing runs, and the credits are already spent.
//
// Converting it here is the difference between "the model chose a different wire format"
// and "the tool ran". The shapes handled:
//
//   <invoke name="pwsh"><parameter name="command">…</parameter></invoke>
//   <<invoke name="pwsh">> <parameter name="command">…</parameter>   (stray angle noise)
//   <tool_call>{"name":"pwsh","arguments":{"command":"…"}}</tool_call>
//   <function_call>{"name":"…","parameters":{…}}</function_call>
//
// Anything that does not name a plausible tool stays text: a false positive would run a
// tool nobody asked for, which is worse than a turn that does nothing.

const NAME_OK = /^[A-Za-z0-9_.:-]{1,64}$/

// `<pws>`, `<|python_tag|>`, `<tool▁calls>` … — noise the model puts in front of the
// real tag. Skipped rather than parsed, but its presence is what makes the markup start
// earlier than `<invoke`, so the caller can strip the whole tail.
const NOISE_ONLY = /^\s*(?:<[^<>]{1,40}>\s*)*$/i

const TOOL_JSON = /<\s*(tool_call|tool_calls|function_call)\s*>([\s\S]*?)<\s*\/\s*\1\s*>/gi

/** Decode the handful of entities a model emits inside a parameter body. */
function unescapeEntities(s) {
  if (!/[&]/.test(s)) return s
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** A parameter body is usually a JSON value; plain strings stay strings. */
function coerce(raw) {
  const s = unescapeEntities(raw).trim()
  if (!s) return ''
  if (/^[[{]/.test(s) || /^(?:true|false|null|-?\d+(?:\.\d+)?)$/.test(s)) {
    try { return JSON.parse(s) } catch { /* a shell script that starts with '{' */ }
  }
  return s
}

/** `content` → `{ before, calls }`; `calls[].arguments` is already a JSON string. */
export function splitTextToolCalls(content) {
  if (typeof content !== 'string' || !content) return { before: '', calls: [] }
  const text = content
  const start = findMarkupStart(text)
  if (start < 0) return { before: '', calls: [] }
  const before = text.slice(0, start)
  const tail = text.slice(start)

  const calls = []
  // 1) JSON-in-a-tag
  for (const m of tail.matchAll(TOOL_JSON)) {
    const name = pickName(m[2])
    if (!name) continue
    const args = pickArguments(m[2])
    calls.push({ name, arguments: JSON.stringify(args) })
  }
  if (calls.length) return { before, calls }

  // 2) <invoke name="X"> … </invoke>
  const INVOKE = /<\s*invoke\s+name\s*=\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_.:-]+))\s*>/gi
  let cursor = 0
  for (;;) {
    INVOKE.lastIndex = cursor
    const open = INVOKE.exec(tail)
    if (!open) break
    const name = (open[1] ?? open[2] ?? open[3] ?? '').trim()
    const bodyStart = open.index + open[0].length
    const closeRe = /<\s*\/\s*invoke\s*>/gi
    closeRe.lastIndex = bodyStart
    const close = closeRe.exec(tail)
    const bodyEnd = close ? close.index : tail.length
    const body = tail.slice(bodyStart, bodyEnd)
    cursor = close ? close.index + close[0].length : tail.length
    if (!NAME_OK.test(name)) continue
    calls.push({ name, arguments: JSON.stringify(parametersOf(body)) })
    if (!close) break
  }
  return { before, calls }
}

/** `<parameter name="k">v</parameter>` pairs, or `{}` for a zero-argument tool. */
function parametersOf(body) {
  const out = {}
  const PARAM = /<\s*parameter\s+name\s*=\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_.:-]+))\s*>([\s\S]*?)<\s*\/\s*parameter\s*>/gi
  for (const m of body.matchAll(PARAM)) {
    const key = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!key) continue
    out[key] = coerce(m[4])
  }
  if (Object.keys(out).length) return out
  // `<parameter name="k" value="v"/>` and bare `<parameter name="k">v` (no close)
  const BARE = /<\s*parameter\s+name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:value\s*=\s*(?:"([^"]*)"|'([^']*)')\s*)?\/?>/gi
  for (const m of body.matchAll(BARE)) {
    const key = (m[1] ?? m[2] ?? '').trim()
    if (!key) continue
    if (m[3] !== undefined || m[4] !== undefined) out[key] = coerce(m[3] ?? m[4] ?? '')
  }
  if (Object.keys(out).length) return out
  // Last resort: the whole body is the single argument (some models drop <parameter>).
  const trimmed = unescapeEntities(body).trim()
  if (!trimmed) return {}
  try {
    const parsed = JSON.parse(trimmed)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch { /* not JSON */ }
  return {}
}

function pickName(json) {
  let parsed
  try { parsed = JSON.parse(json.trim()) } catch { return null }
  const name = parsed?.name ?? parsed?.tool ?? parsed?.function?.name ?? parsed?.tool_name
  if (typeof name !== 'string' || !NAME_OK.test(name.trim())) return null
  return name.trim()
}

function pickArguments(json) {
  let parsed
  try { parsed = JSON.parse(json.trim()) } catch { return {} }
  const args = parsed?.arguments ?? parsed?.parameters ?? parsed?.input ?? parsed?.function?.arguments
  if (typeof args === 'string') {
    try { return JSON.parse(args) } catch { return { input: args } }
  }
  return args && typeof args === 'object' ? args : {}
}

/**
 * Index where tool markup starts, or -1. Used both to decide whether a stream is text and
 * to know which tail to drop once the calls have been lifted out of it.
 */
export function findMarkupStart(text) {
  if (typeof text !== 'string' || !text) return -1
  const m = /<\s*invoke\s+name\s*=|<\s*(?:tool_call|tool_calls|function_call)\s*>/i.exec(text)
  if (!m) return -1
  // A tool call is written as a block of its own, so everything between the start of its
  // line and the tag has to be blank or noise (`<pws>`, `<|python_tag|>`). That single
  // rule is what keeps an explanation *about* the syntax ("代码里用了 `<invoke name="x">`")
  // from being turned into a live call, which would run a tool nobody asked for.
  const lineStart = text.lastIndexOf('\n', m.index - 1) + 1
  const prefix = text.slice(lineStart, m.index)
  if (!NOISE_ONLY.test(prefix)) return -1
  return lineStart + /^\s*/.exec(prefix)[0].length
}

/** Does this content contain tool markup at all? */
export function hasToolMarkup(text) {
  return findMarkupStart(text) >= 0
}
