import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SuperAgentRuntime } from '../../lib/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..', '..')
const clientCode = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

function extractFunctionSource(code, name) {
  const start = code.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `missing function ${name} in lib/client.js`)
  let depth = 0
  let i = code.indexOf('{', start)
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  return code.slice(start, i + 1)
}

const isSessionInReviewStage = new Function(
  `${extractFunctionSource(clientCode, 'isSessionInReviewStage')}; return isSessionInReviewStage;`,
)()
const sessionStateLabel = new Function(
  `${extractFunctionSource(clientCode, 'isSessionInReviewStage')};
   ${extractFunctionSource(clientCode, 'sessionStateLabel')};
   return sessionStateLabel;`,
)()
const stageStart = clientCode.indexOf('const phaseText =')
const stageEnd = clientCode.indexOf('const repoName =', stageStart)
assert.ok(stageStart >= 0 && stageEnd > stageStart, 'stage snippet anchors found')
const stageSnippet = clientCode.slice(stageStart, stageEnd)
const stageFn = new Function('s', 'openQ', 'isSessionInReviewStage', `${stageSnippet}\nreturn stage;`)
const deriveStage = (s, openQ) => stageFn(s, openQ, isSessionInReviewStage)

let assertionCount = 0
function check(cond, label, extra) {
  assert.ok(cond, label)
  assertionCount++
  console.log(`ASSERT OK: ${label}${extra === undefined ? '' : ` | ${JSON.stringify(extra)}`}`)
}

console.log('=== Section 1: real Context runtime lifecycle ===')
const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-verify-review-'))
const orchState = { value: { role: 'executor', reason: 'handoff', reviewRound: 0 } }
const ctx = new Context()
ctx.get = (name) => {
  if (name === 'sessionProjections') {
    return { stateOf: (_s, key) => (key === 'orchestrator' ? orchState.value : undefined) }
  }
  if (name === 'sessionController') {
    return {
      resolveAgent: async (id) => ({ agent: { id: String(id), status: 'running', steer: async () => {}, followup: async () => {} } }),
    }
  }
  return undefined
}

const runtime = new SuperAgentRuntime(ctx, { stateDir, defaultWorktreeIsolation: false })
runtime.start()
try {
  runtime.store.upsertWorkspace({
    id: 'ws_1', name: 'verify-repo', cwd: stateDir, description: '', tags: [],
    defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
  })
  runtime.store.addRequest({
    id: 'req_verify', text: 'verify review lifecycle', mode: 'fast', state: 'in_progress',
    createdAt: 1, updatedAt: 1, dispatchIds: [],
  })
  runtime.store.upsertSession({
    id: 'sess_verify', ticketKey: 'T-1', workspaceId: 'ws_1', requestId: 'req_verify',
    title: 'verify review lifecycle', state: 'running', phase: 'executor',
    orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0,
    pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
  })

  let s = runtime.store.getSession('sess_verify')
  console.log('STEP 1 running/executor:', JSON.stringify({ state: s.state, phase: s.phase, awaitingReview: s.awaitingReview }))
  check(s.state === 'running' && s.phase === 'executor', 'initial running/executor state')
  check(deriveStage(s, undefined) === 'executing', 'client stage executing while executor runs')

  orchState.value = { role: 'planner', reason: 'review', plan: '# plan', reviewRound: 1 }
  ctx.emit('session/event', { id: 'sess_verify' }, { type: 'tool/result', data: {} })
  s = runtime.store.getSession('sess_verify')
  console.log('STEP 2 planner review:', JSON.stringify({ state: s.state, phase: s.phase, awaitingReview: s.awaitingReview }))
  check(s.phase === 'review R1', 'phase becomes review R1 on orchestrator review event', { phase: s.phase })
  check(deriveStage(s, undefined) === 'review', 'client orbit stage review during planner review', { stage: deriveStage(s, undefined), label: sessionStateLabel(s) })

  orchState.value = { role: 'planner', reason: 'done', plan: '# plan', reviewRound: 1 }
  ctx.emit('agent/status', { agent: { id: 'sess_verify', status: 'idle', session: {} }, status: 'idle' })
  s = runtime.store.getSession('sess_verify')
  const req = runtime.store.data.requests[0]
  console.log('STEP 3 idle awaitingReview:', JSON.stringify({ state: s.state, phase: s.phase, awaitingReview: s.awaitingReview, requestState: req.state, stage: deriveStage(s, undefined), label: sessionStateLabel(s) }))
  check(s.state === 'idle' && s.awaitingReview === true, 'worker idle marks awaitingReview', { state: s.state, awaitingReview: s.awaitingReview })
  check(s.phase === 'planner R1', 'phase falls back to planner R1 after done reason', { phase: s.phase })
  check(req.state === 'attention', 'request rollup is attention (not done) while awaiting review', { requestState: req.state })
  check(deriveStage(s, undefined) === 'review', 'client orbit stage review while awaitingReview', { stage: deriveStage(s, undefined) })
  check(sessionStateLabel(s) === '评审中', 'session label shows 评审中', { label: sessionStateLabel(s) })

  runtime.approveSession('sess_verify')
  s = runtime.store.getSession('sess_verify')
  console.log('STEP 4 approved done:', JSON.stringify({ state: s.state, phase: s.phase, awaitingReview: s.awaitingReview, requestState: req.state, stage: deriveStage(s, undefined), label: sessionStateLabel(s) }))
  check(s.state === 'done' && s.awaitingReview === false, 'approveSession confirms done', { state: s.state, awaitingReview: s.awaitingReview })
  check(req.state === 'done' && req.completedAt > 0, 'request rollup done only after approval', { requestState: req.state, completedAt: req.completedAt })
  check(deriveStage(s, undefined) === 'done', 'client orbit stage done after approval')
  check(sessionStateLabel(s) === '已完成', 'session label shows 已完成 after approval')
} finally {
  runtime.stop()
  rmSync(stateDir, { recursive: true, force: true })
}

console.log('=== Section 2: read-only local runtime evidence ===')
const homeDir = process.env.HOME ?? '/Users/qingguee'
const telemetryDir = path.join(homeDir, '.dsh', 'superagent', 'telemetry')
const stateFile = path.join(homeDir, '.dsh', 'superagent', 'state.json')
const telemetryFiles = ['events-2026-12-30.jsonl', 'events-2026-12-31.jsonl']
const phaseToDist = {}
const endedStateDist = {}
let phaseTotal = 0
let phaseWithReview = 0
for (const name of telemetryFiles) {
  const p = path.join(telemetryDir, name)
  if (!existsSync(p)) {
    console.log(`telemetry missing: ${p}`)
    continue
  }
  const lines = readFileSync(p, 'utf8').split('\n').filter(Boolean)
  let filePhase = 0
  let fileReview = 0
  for (const line of lines) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.event === 'session.phase_changed') {
      const to = String(ev.data?.to ?? '')
      filePhase++
      phaseTotal++
      phaseToDist[to] = (phaseToDist[to] ?? 0) + 1
      if (/review/i.test(to)) { fileReview++; phaseWithReview++ }
    } else if (ev.event === 'session.ended') {
      const st = String(ev.data?.state ?? '')
      endedStateDist[st] = (endedStateDist[st] ?? 0) + 1
    }
  }
  console.log(`${name}: session.phase_changed=${filePhase}, review-containing=${fileReview}`)
}
console.log('phase_changed total:', phaseTotal)
console.log('phase_changed to distribution:', JSON.stringify(phaseToDist))
console.log('phase_changed with review:', phaseWithReview)
console.log('session.ended state distribution:', JSON.stringify(endedStateDist))
check(phaseTotal > 0, 'local telemetry has phase_changed events')
check(phaseWithReview === 0, 'historical telemetry had zero review phases (pre-fix evidence)')

if (existsSync(stateFile)) {
  const st = JSON.parse(readFileSync(stateFile, 'utf8'))
  const summary = (st.sessions ?? []).map(s => ({
    ticketKey: s.ticketKey, state: s.state, awaitingReview: s.awaitingReview, phase: s.phase,
  }))
  console.log('state.json sessions:', JSON.stringify(summary, null, 2))
} else {
  console.log('state.json missing:', stateFile)
}

console.log(`=== SUMMARY: ${assertionCount} assertions passed ===`)
