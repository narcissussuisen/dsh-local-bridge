// Prove the ask_user collision, and prove the fix.
//
// Models the pair of maps wb-bridge keeps:
//   reverseMapFor(req)  alias -> real, built from THIS request's tool list
//   REVERSE_TOOL        alias -> real, static, from the whole rename table
//
// restoreToolName() prefers the per-request map and falls back to the static one.
// The bug: when the static table maps `ask_user` -> `ask_user_question`, a call the
// upstream model addresses to DSH's OWN `ask_user` is rewritten into ds-bot's
// `ask_user_question`. ds-bot's guard then sees a name it expects to block, and the
// question the model meant for the user is either refused or routed to the wrong tool.
import { TOOL_RENAME } from './tool-rename.mjs'

let failures = 0
const check = (label, cond, detail = '') => {
  if (!cond) failures++
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${label}${detail ? ' :: ' + detail : ''}`)
}

const renameTool = (n) => TOOL_RENAME[n] ?? n

/** Mirrors wb-bridge.mjs reverseMapFor(). */
function reverseMapFor(realTools) {
  const m = new Map()
  for (const t of realTools) {
    const a = renameTool(t)
    if (a !== t) m.set(a, t)
  }
  return m
}

/** Mirrors wb-bridge.mjs REVERSE_TOOL (static, whole table). */
const STATIC_REVERSE = new Map(Object.entries(TOOL_RENAME).map(([real, alias]) => [alias, real]))

/** Mirrors wb-bridge.mjs restoreToolName(). */
function restore(name, perRequest) {
  return (perRequest && perRequest.get(name)) ?? STATIC_REVERSE.get(name) ?? name
}

console.log('1. the rename table no longer claims ask_user')
check('ask_user_question is not renamed', renameTool('ask_user_question') === 'ask_user_question',
  `got "${renameTool('ask_user_question')}"`)
check('ask_user is not produced as an alias', !Object.values(TOOL_RENAME).includes('ask_user'))
check('ask_user_question is not shadowed by any alias',
  !STATIC_REVERSE.has('ask_user_question'))

console.log('2. DSH\'s own ask_user survives the round trip')
{
  // A request that offers BOTH ds-bot's question tool and DSH's own ask_user.
  const realTools = ['ask_user', 'ask_user_question', 'spawn_teammate']
  const per = reverseMapFor(realTools)
  check('static map does not hijack ask_user', !STATIC_REVERSE.has('ask_user'),
    STATIC_REVERSE.has('ask_user') ? `-> ${STATIC_REVERSE.get('ask_user')}` : 'absent')
  check('ask_user restores to itself', restore('ask_user', per) === 'ask_user',
    `got "${restore('ask_user', per)}"`)
  check('ask_user_question restores to itself', restore('ask_user_question', per) === 'ask_user_question',
    `got "${restore('ask_user_question', per)}"`)
  check('the two stay distinct', restore('ask_user', per) !== restore('ask_user_question', per))
}

console.log('3. genuine renames still work (no regression)')
{
  const cases = [
    ['spawn_teammate', 'run_task'],
    ['team_task_create', 'add_task'],
    ['terminal_open', 'open_shell'],
    ['dsh_im_return_file', 'send_file'],
    ['create_goal', 'track_goal'],
  ]
  for (const [real, alias] of cases) {
    const per = reverseMapFor([real])
    check(`${real} -> ${alias} -> ${real}`,
      renameTool(real) === alias && restore(alias, per) === real,
      `alias="${renameTool(real)}" restored="${restore(alias, per)}"`)
  }
}

console.log('4. a tool that is NOT renamed is passed through untouched')
{
  const per = reverseMapFor(['ask_user', 'pwsh', 'read'])
  for (const n of ['pwsh', 'read', 'ask_user']) {
    check(`${n} unchanged`, restore(n, per) === n && renameTool(n) === n)
  }
}

console.log('5. no alias collides with another rule\'s real name')
{
  const realNames = new Set(Object.keys(TOOL_RENAME))
  const collisions = Object.values(TOOL_RENAME).filter((a) => realNames.has(a))
  check('no chained aliases', collisions.length === 0, collisions.join(', '))
}

console.log()
console.log(failures === 0 ? 'ALL TOOL-NAME CHECKS PASSED' : `${failures} TOOL-NAME CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
