// Stream integrity guard for tool calls.
//
// The upstream (copilot.tencent.com via WorkBuddy) occasionally ends an SSE stream
// in the middle of a tool call: the model has emitted part of `function.arguments`,
// then the body closes without a terminal `finish_reason`. A pass-through bridge used
// to hand that to DSH as a success, and DSH's own JSON parse surfaced it as
// `Tool call "x": Unterminated string in JSON at position N`, killing the whole turn.
//
// This module keeps that decision in one pure place so it can be unit tested:
// observe every forwarded chunk, then ask `inspect()` at end of stream. The caller
// turns a failed verdict into an explicit, retryable error event instead of letting
// a half-written argument string reach the client.
//
// Arguments arrive as fragments: `{"command": "` in one delta, the rest later, and a
// final `"}`. Only the concatenation is JSON, so fragments are accumulated per
// tool-call index and judged once, when the stream ends.

export function createToolCallGuard() {
  /** @type {Map<number, string>} index -> accumulated arguments text */
  const args = new Map()
  let sawToolCall = false
  let sawFinish = false
  let finishReason = null

  return {
    /** Feed one already-parsed SSE chunk (OpenAI `chat.completion.chunk` shape). */
    observe(chunk) {
      const choice = chunk && Array.isArray(chunk.choices) ? chunk.choices[0] : undefined
      if (!choice || typeof choice !== 'object') return
      if (choice.finish_reason) {
        sawFinish = true
        finishReason = choice.finish_reason
      }
      const deltas = choice.delta && choice.delta.tool_calls
      if (!Array.isArray(deltas)) return
      for (const delta of deltas) {
        if (!delta || typeof delta !== 'object') continue
        const index = Number.isInteger(delta.index) ? delta.index : 0
        if (typeof delta.id === 'string' && delta.id !== '') sawToolCall = true
        const fn = delta.function
        if (!fn || typeof fn !== 'object') continue
        if (typeof fn.name === 'string' && fn.name !== '') sawToolCall = true
        if (typeof fn.arguments === 'string' && fn.arguments !== '') {
          args.set(index, (args.get(index) ?? '') + fn.arguments)
        }
      }
    },

    /**
     * End-of-stream verdict.
     * `broken` lists tool calls whose accumulated arguments are not valid JSON;
     * `incomplete` is true when at least one tool call arrived but the stream never
     * reported a finish_reason. Both mean the turn should be retried, not accepted.
     */
    inspect() {
      const broken = []
      for (const [index, text] of args) {
        if (text.trim() === '') continue // zero-argument tool: nothing to parse
        try {
          JSON.parse(text)
        } catch (e) {
          broken.push({ index, length: text.length, reason: String(e?.message ?? e) })
        }
      }
      return {
        sawToolCall,
        sawFinish,
        finishReason,
        calls: args.size,
        broken,
        incomplete: sawToolCall && !sawFinish && args.size > 0,
        /** true when the caller must not present this stream as a completed turn */
        failed: broken.length > 0 || (sawToolCall && !sawFinish && args.size > 0),
      }
    },
  }
}

/** Human/machine readable summary used in the error event and the bridge log. */
export function describeGuardFailure(verdict) {
  if (verdict.broken.length > 0) {
    const parts = verdict.broken.map((b) => `#${b.index} ${b.length}B ${b.reason}`)
    return `tool_call arguments incomplete (${parts.join('; ')}) — the upstream stream ended early; retry the turn`
  }
  return 'the upstream stream ended before the tool call finished; retry the turn'
}
