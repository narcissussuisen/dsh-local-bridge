// End-to-end check that a Bot session cannot reach the blocking question tool, and that
// the bridge's rename table is not what decides it.
//
// This drives the REAL ds-bot tool guard (src/host/tools.js) rather than a paraphrase of
// it: the guard is extracted from the shipped source and executed with a stubbed ctx, so
// if ds-bot changes the name it keys on, or the refusal text, this test notices.
//
// What the bug was: wb-bridge renamed `ask_user_question` -> `ask_user` before the
// request left the machine. The guard compares `exec.name === 'ask_user_question'`, so on
// the wire the name never matched and the guard could not fire.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { TOOL_RENAME } from './tool-rename.mjs'

let failures = 0
const check = (label, cond, detail = '') => {
  if (!cond) failures++
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${label}${detail ? ' :: ' + detail : ''}`)
}

// ---------------------------------------------------------------- locate ds-bot source
// Resolve from DSH_HOME so no machine-specific path is baked in. The test skips itself
// where ds-bot is not installed, which keeps it useful in the published repo.
import { dshHome } from './config.mjs'

const CANDIDATES = [
  path.join(dshHome(), 'profiles', 'desktop', 'node_modules', 'ds-bot', 'src', 'host', 'tools.js'),
  path.join(dshHome(), 'profiles', 'superagent', 'node_modules', 'ds-bot', 'src', 'host', 'tools.js'),
]
const SRC = CANDIDATES.find((p) => fs.existsSync(p))
if (!SRC) {
  console.log('  ! ds-bot source not found; skipping (this test only runs where ds-bot is installed)')
  process.exit(0)
}
const src = fs.readFileSync(SRC, 'utf8')

console.log(`ds-bot source: ${SRC}`)

// ---------------------------------------------------------------- extract the guard
const nameMatch = /const BLOCKING_QUESTION_TOOL = '([^']+)'/.exec(src)
check('BLOCKING_QUESTION_TOOL is declared', Boolean(nameMatch), nameMatch?.[1] ?? 'not found')
const BLOCKING = nameMatch?.[1]

const delegationMatch = /const DELEGATION_TOOLS = \[([^\]]+)\]/.exec(src)
const DELEGATION_TOOLS = delegationMatch
  ? delegationMatch[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
  : []

const str = (name) => new RegExp(`const ${name} = '([^']*)'`).exec(src)?.[1] ?? ''

const scheduleToolsMatch = /const SCHEDULE_TARGET_TOOLS = \[([^\]]*)\]/.exec(src)
const SCHEDULE_TARGET_TOOLS = scheduleToolsMatch
  ? [...scheduleToolsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1])
  : ['schedule_create', 'schedule_edit']
const SCHEDULE_TARGET_REFUSAL = str('SCHEDULE_TARGET_REFUSAL')
const DELEGATION_REFUSAL = str('DELEGATION_REFUSAL')

const updateFieldsMatch = /const SCHEDULE_UPDATE_FIELDS = new Set\(\[([^\]]*)\]\)/.exec(src)
const SCHEDULE_UPDATE_FIELDS = new Set(
  updateFieldsMatch ? [...updateFieldsMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [],
)

const groupRefusalMatch = /const GROUP_SCHEDULE_TARGET_REFUSAL = `([^`]*)`/.exec(src)
const GROUP_SCHEDULE_TARGET_REFUSAL = groupRefusalMatch
  ? groupRefusalMatch[1].replace('${SCHEDULE_TARGET_REFUSAL}', SCHEDULE_TARGET_REFUSAL)
  : SCHEDULE_TARGET_REFUSAL

// Pull the guard body out and rebuild it with stubs for the pieces it closes over.
// A real parser does the extraction: the body contains line comments, regexes, nested
// template literals and optional-chaining, so brace counting drifts (it broke when
// ds-bot moved the guard and rewrote its body). acorn ships with the DSH profile.
function loadAcorn() {
  for (const profile of ['desktop', 'superagent']) {
    const root = path.join(dshHome(), 'profiles', profile, 'node_modules')
    if (!fs.existsSync(root)) continue
    try {
      return createRequire(path.join(root, 'noop.js'))('acorn')
    } catch { /* try the next profile */ }
  }
  return null
}

function extractGuardBody(source, acorn) {
  const ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'module' })
  const bodies = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { for (const n of node) walk(n); return }
    if (node.type === 'CallExpression' && node.callee?.type === 'MemberExpression'
      && node.callee.object?.type === 'MemberExpression'
      && node.callee.object.object?.name === 'ctx'
      && node.callee.object.property?.name === 'tools'
      && node.callee.property?.name === 'guard') {
      const fn = node.arguments?.[0]
      if (fn?.body?.type === 'BlockStatement') bodies.push(source.slice(fn.body.start + 1, fn.body.end - 1))
    }
    for (const key of Object.keys(node)) walk(node[key])
  }
  walk(ast)
  // The tool-blocking guard is the one that reasons about the blocking question tool.
  return bodies.find((b) => b.includes('BLOCKING_QUESTION_TOOL')) ?? bodies[0] ?? null
}

const acorn = loadAcorn()
if (!acorn) {
  console.log('  ! acorn not found in the DSH profile; skipping (needs ds-bot installed)')
  process.exit(0)
}

const guardBody = extractGuardBody(src, acorn)
check('guard body extracted', Boolean(guardBody))

const buildGuard = (isBotSession) => {
  // `rt` is the closed-over runtime the guard reads; stub only what the body touches.
  // The cases below never enter a Bot body or a background task, so those stubs are inert.
  const rt = {
    isBotSession: (id) => isBotSession(id),
    selfOf: () => undefined,
    taskOwners: undefined,
    canScheduleInGroup: () => false,
  }
  const fn = new Function(
    'exec', 'rt', 'BLOCKING_QUESTION_TOOL', 'DELEGATION_TOOLS',
    'SCHEDULE_TARGET_TOOLS', 'SCHEDULE_TARGET_REFUSAL', 'DELEGATION_REFUSAL',
    'SCHEDULE_UPDATE_FIELDS', 'GROUP_SCHEDULE_TARGET_REFUSAL', 'isConnectorDeniedTool',
    guardBody,
  )
  return (exec) => fn(
    exec, rt, BLOCKING, DELEGATION_TOOLS,
    SCHEDULE_TARGET_TOOLS, SCHEDULE_TARGET_REFUSAL, DELEGATION_REFUSAL,
    SCHEDULE_UPDATE_FIELDS, GROUP_SCHEDULE_TARGET_REFUSAL,
    () => false,
  )
}

const guardAsBot = buildGuard(() => true)      // inside a Bot session
const guardAsUser = buildGuard(() => false)    // an ordinary session

// ---------------------------------------------------------------- 1. the guard fires
console.log('1. the guard refuses the blocking question inside a Bot session')
{
  const refusal = guardAsBot({ name: BLOCKING, agent: { id: 'bot-session' }, arguments: {} })
  check(`refuses "${BLOCKING}"`, typeof refusal === 'string' && refusal.length > 0, String(refusal).slice(0, 60))
  check('refusal names the tool', String(refusal).includes(BLOCKING))
}

console.log('2. the same call is allowed outside a Bot session')
{
  const refusal = guardAsUser({ name: BLOCKING, agent: { id: 'user-session' }, arguments: {} })
  check('no refusal', refusal === undefined, String(refusal))
}

console.log('3. delegation tools are still refused for a Bot')
{
  for (const t of ['spawn_teammate', 'workflow', 'send_message']) {
    const r = guardAsBot({ name: t, agent: { id: 'bot-session' }, arguments: {} })
    check(`${t} refused`, typeof r === 'string', String(r).slice(0, 40))
  }
}

// ---------------------------------------------------------------- 4. the wire name matters
// This is the actual bug: with the rename in place the guard was handed `ask_user`, a name
// it does not recognise, so it returned undefined and the refusal never happened.
console.log('4. the guard keys on the exact wire name — proving the rename was the breakage')
{
  const renamedAsBefore = 'ask_user'  // what the buggy table produced
  const buggyRefusal = guardAsBot({ name: renamedAsBefore, agent: { id: 'bot-session' }, arguments: {} })
  check('with the OLD alias "ask_user" the guard does NOT fire (this was the bug)',
    buggyRefusal === undefined, String(buggyRefusal))

  const fixedRefusal = guardAsBot({ name: 'ask_user_question', agent: { id: 'bot-session' }, arguments: {} })
  check('with the real name it DOES fire', typeof fixedRefusal === 'string', String(fixedRefusal).slice(0, 50))
}

// ---------------------------------------------------------------- 5. the bridge no longer renames it
console.log('5. wb-bridge leaves the name alone now')
{
  check('ask_user_question is not in the rename table', !(BLOCKING in TOOL_RENAME))
  check('ask_user_question survives renameTool unchanged', (TOOL_RENAME[BLOCKING] ?? BLOCKING) === BLOCKING,
    `-> ${TOOL_RENAME[BLOCKING] ?? BLOCKING}`)
  check('no alias equals "ask_user_question"', !Object.values(TOOL_RENAME).includes(BLOCKING))
  check('no alias equals "ask_user" (DSH\'s own tool)', !Object.values(TOOL_RENAME).includes('ask_user'))
}

// ---------------------------------------------------------------- 6. what a Bot DOES see
console.log('6. a Bot is refused, and told what to use instead')
{
  const refusal = guardAsBot({ name: BLOCKING, agent: { id: 'bot-session' }, arguments: {} })
  check('refusal points at ask_user or reply', /ask_user|reply/i.test(String(refusal)), String(refusal).slice(0, 90))
}

console.log()
console.log(failures === 0 ? 'ALL BOT-GUARD CHECKS PASSED' : `${failures} BOT-GUARD CHECK(S) FAILED`)
process.exit(failures === 0 ? 0 : 1)
