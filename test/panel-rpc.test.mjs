import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import { resolveSettings } from '../lib/config.js'
import { createMockRuntimeHost, makeTestTicket, makeTestSession } from './helpers/test-fixtures.mjs'

test('resolveSettings normalizes legacy dsh-orchestrator combo id', () => {
  assert.equal(resolveSettings({ defaultOrchestratorCombo: 'dsh-orchestrator' }).defaultOrchestratorCombo, 'orchestrator')
  assert.equal(resolveSettings({ defaultOrchestratorCombo: '' }).defaultOrchestratorCombo, 'orchestrator')
  assert.equal(resolveSettings({ defaultOrchestratorCombo: 'orchestrator-glm' }).defaultOrchestratorCombo, 'orchestrator-glm')
})

test('panel rpc handles workspace CRUD, config updates, orchestrator combos, and metrics', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-'))
  try {
    const fakeCtx = {
      get: (name) => name === 'llm' ? {
        listProviders: () => [
          { id: 'dsh-orchestrator', name: 'Orchestrator' },
          { id: 'deepseek', name: 'DeepSeek' },
        ],
        listModels: async (provider) => provider === 'dsh-orchestrator'
          ? [
            { provider: 'dsh-orchestrator', id: 'orchestrator', name: 'Orchestrator' },
            { provider: 'dsh-orchestrator', id: 'orchestrator-glm', name: 'Orchestrator · glm' },
          ]
          : (provider === 'deepseek'
            ? [{ provider: 'deepseek', id: 'deepseek-flash', name: 'DeepSeek Flash' }]
            : []),
        resolveModelInfo: async (_provider, _model) => ({
          reasoning: {
            efforts: [
              { id: 'low', name: 'Low' },
              { id: 'high', name: 'High' },
            ],
            defaultEffort: 'medium',
          },
        }),
      } : undefined,
      on: () => () => {},
      logger: { info: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
    const snap = await dispatchRpc(runtime, 'snapshot', {})
    assert.equal(snap.orchestratorAvailable, true)
    assert.equal(snap.orchestratorCombos.length, 2)
    assert.equal(snap.orchestratorCombos[1].id, 'orchestrator-glm')
    assert.equal(snap.llmCatalog.some(p => p.id === 'dsh-orchestrator'), false)
    assert.equal(snap.llmCatalog.length, 1)
    assert.equal(snap.llmCatalog[0].id, 'deepseek')
    assert.equal(snap.llmCatalog[0].models[0].id, 'deepseek-flash')
    assert.equal(snap.llmCatalog[0].models[0].defaultEffort, 'medium')
    assert.deepEqual(
      snap.llmCatalog[0].models[0].efforts,
      [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }],
    )

    const added = await dispatchRpc(runtime, 'workspace/upsert', {
      name: 'demo-ws',
      cwd: dir,
      description: 'frontend',
      defaultOrchestrator: true,
    })
    assert.equal(added.workspace.name, 'demo-ws')
    assert.equal(added.workspace.maxConcurrency, 10)
    assert.equal(added.snapshot.workspaces.length, 1)

    const resized = await dispatchRpc(runtime, 'workspace/upsert', {
      ...added.workspace,
      maxConcurrency: 12,
    })
    assert.equal(resized.workspace.maxConcurrency, 12)

    const updated = await dispatchRpc(runtime, 'config/update', {
      decisionEnabled: true,
      questionPolicy: 'router_triage',
      maxConcurrentWorkers: 8,
      defaultWorktreeIsolation: false,
      routerRotateTurns: 30,
      routerRotateTokens: 50000,
      routerProvider: 'deepseek',
      routerModel: 'deepseek-flash',
      routerEffort: 'high',
      workerProvider: 'deepseek',
      workerModel: 'deepseek-flash',
      workerEffort: 'low',
      decisionEffort: 'low',
    })
    assert.equal(updated.settings.decisionEnabled, true)
    assert.equal(updated.settings.questionPolicy, 'router_triage')
    assert.equal(updated.settings.maxConcurrentWorkers, 8)
    assert.equal(updated.settings.defaultWorktreeIsolation, false)
    assert.equal(updated.settings.routerRotateTurns, 30)
    assert.equal(updated.settings.routerRotateTokens, 50000)
    assert.equal(updated.settings.routerProvider, 'deepseek')
    assert.equal(updated.settings.routerModel, 'deepseek-flash')
    assert.equal(updated.settings.routerEffort, 'high')
    assert.equal(updated.settings.workerProvider, 'deepseek')
    assert.equal(updated.settings.workerModel, 'deepseek-flash')
    assert.equal(updated.settings.workerEffort, 'low')
    assert.equal(updated.settings.decisionEffort, 'low')

    const metrics = await dispatchRpc(runtime, 'metrics', { windowDays: 7 })
    assert.equal(metrics.windowDays, 7)

    const exp = await dispatchRpc(runtime, 'metrics/export', { windowDays: 7, format: 'csv' })
    assert.equal(exp.format, 'csv')

    // v0.2 GitLab token, repo monitor, local track, and completion endpoints
    const tokRes = await dispatchRpc(runtime, 'gitlab/token/set', { token: 'glpat-abcdef123456' })
    assert.equal(tokRes.status.configured, true)
    assert.equal(tokRes.snapshot.gitlabTokenConfigured, true)
    assert.equal(tokRes.snapshot.gitlabTokenMask.includes('glpat-abcdef123456'), false)

    const repoUp = await dispatchRpc(runtime, 'gitlab/repo/upsert', {
      repo: 'team-a/alert-service',
      localPath: dir,
      aliases: ['告警', 'alert'],
    })
    assert.equal(repoUp.snapshot.gitlabRepos.length, 1)

    const toggled = await dispatchRpc(runtime, 'gitlab/repo/toggle', { repo: 'team-a/alert-service' })
    assert.equal(toggled.repo.enabled, false)
    await dispatchRpc(runtime, 'gitlab/repo/toggle', { repo: 'team-a/alert-service', enabled: true })

    // Fuzzy ambiguous requirement triggers clarify-repo without spawning worker
    const amb = await dispatchRpc(runtime, 'submit', { text: '优化一下整体链路追踪', targetSpec: 'auto' })
    // Async intake: the card is persisted immediately and routed by the background pump (no synchronous LLM clarify).
    assert.notEqual(amb.card.state, 'clarifying')
    assert.equal(amb.card.repoClarifyCandidates, undefined)
    assert.ok(typeof amb.card.routingStatus === 'string')
    assert.equal(runtime.store.data.requests.some(r => r.id === amb.card.id), true)

    const v2Cfg = await dispatchRpc(runtime, 'config/update', {
      gitlabHost: 'https://gitlab.corp.internal',
      gitlabAllowInsecureTls: true,
      gitlabPollIntervalSec: 45,
      notifyScope: 'with_done',
    })
    assert.equal(v2Cfg.settings.gitlabHost, 'https://gitlab.corp.internal')
    assert.equal(v2Cfg.settings.gitlabAllowInsecureTls, true)
    assert.equal(v2Cfg.settings.gitlabPollIntervalSec, 45)
    assert.equal(v2Cfg.settings.notifyScope, 'with_done')

    // Mark completions read
    runtime.store.addCompletion({ id: 'c1', ticketKey: 'T-1', repo: 'demo-ws', summary: 'done', createdAt: Date.now() })
    const readRes = await dispatchRpc(runtime, 'completions/mark-read', {})
    assert.equal(readRes.count, 1)

    const localSearch = await dispatchRpc(runtime, 'gitlab/local/search', { query: dir })
    assert.equal(Array.isArray(localSearch.dirs), true)
    assert.ok(localSearch.dirs.length >= 1)

    const batchRes = await dispatchRpc(runtime, 'gitlab/repo/upsert-batch', {
      repos: [
        { repo: 'team-a/svc-one', localPath: dir, branch: 'main' },
        { repo: 'team-a/svc-two', localPath: dir, branch: 'dev' },
      ],
    })
    assert.equal(batchRes.count, 2)
    assert.ok(batchRes.snapshot.gitlabRepos.some(r => r.repo === 'team-a/svc-one'))
    assert.ok(batchRes.snapshot.gitlabRepos.some(r => r.repo === 'team-a/svc-two'))

    const confirmRes = await dispatchRpc(runtime, 'request/confirm-repo', {
      requestId: amb.card.id,
      targets: ['scratch'],
      note: '先用沙箱验证思路',
    })
    assert.equal(confirmRes.ok, true)
    assert.ok(confirmRes.ticketId, 'confirm scratch returns a Ticket id (legacy trackId retired)')
    assert.ok(runtime.store.getTicket(confirmRes.ticketId), 'confirmed Ticket exists in store')
    const updatedCard = confirmRes.snapshot.requests.find(r => r.id === amb.card.id)
    assert.notEqual(updatedCard.state, 'clarifying')
    assert.ok(updatedCard.text.includes('先用沙箱验证思路'))

    // Cancel a clarifying request
    const amb2 = await dispatchRpc(runtime, 'submit', { text: '优化一下整体链路追踪第二版', targetSpec: 'auto' })
    // Async intake: a second request is queued (never synchronously clarified).
    assert.notEqual(amb2.card.state, 'clarifying')
    assert.equal(amb2.card.routingStatus, 'queued')
    const cancelRes = await dispatchRpc(runtime, 'request/cancel', { requestId: amb2.card.id, reason: '暂不处理' })
    assert.equal(cancelRes.request.state, 'cancelled')
    assert.equal(cancelRes.snapshot.requests.find(r => r.id === amb2.card.id).state, 'cancelled')

    // Finish a session and abort its open question
    const now = Date.now()
    runtime.store.upsertSession({
      id: 'sess_finish_1',
      ticketKey: 'T-99',
      workspaceId: added.workspace.id,
      title: 'Manual finish test',
      state: 'running',
      holdsSlot: true,
      turns: 2,
      inputTokens: 100,
      outputTokens: 50,
      orchestratorEnabled: false,
      pendingQuestionCount: 1,
      createdAt: now,
      updatedAt: now,
    })
    runtime.store.upsertQuestion({
      id: 'q_finish_1',
      sessionId: 'sess_finish_1',
      workspaceId: added.workspace.id,
      callId: 'call_1',
      items: [{ id: 'i1', question: 'Confirm?' }],
      category: 'requirement',
      priority: 1,
      state: 'pending_human',
      createdAt: now,
    })
    const finishRes = await dispatchRpc(runtime, 'session/finish', { sessionId: 'sess_finish_1' })
    assert.equal(finishRes.session.state, 'done')
    assert.equal(finishRes.session.holdsSlot, false)
    assert.equal(finishRes.session.pendingQuestionCount, 0)
    assert.equal(finishRes.snapshot.questions.find(q => q.id === 'q_finish_1').state, 'aborted')

    // Track-level finish/cancel aggregates multi-session Tracks
    const trackDir = path.join(dir, 'tracks', 'TRK-FIN')
    runtime.store.upsertTrack({
      id: 'TRK-FIN',
      title: 'Cross repo finish test',
      requirement: 'finish all',
      mode: 'cross-repo',
      trackDir,
      trackFile: path.join(trackDir, 'TRACK.md'),
      repos: ['team-a/r1', 'team-a/r2'],
      sessionIds: ['sess_tf_1', 'sess_tf_2'],
      issues: [],
      state: 'active',
      createdAt: now,
      updatedAt: now,
    })
    for (const sid of ['sess_tf_1', 'sess_tf_2']) {
      runtime.store.upsertSession({
        id: sid, ticketKey: sid === 'sess_tf_1' ? 'T-101' : 'T-102', workspaceId: added.workspace.id,
        trackId: 'TRK-FIN', title: sid, state: 'idle', awaitingReview: true, holdsSlot: false,
        turns: 2, inputTokens: 0, outputTokens: 0, orchestratorEnabled: false, pendingQuestionCount: 0,
        createdAt: now, updatedAt: now,
      })
    }
    const tfRes = await dispatchRpc(runtime, 'track/finish', { trackId: 'TRK-FIN' })
    assert.equal(tfRes.track.state, 'done')
    assert.equal(tfRes.snapshot.sessions.find(s => s.id === 'sess_tf_1').state, 'done')
    assert.equal(tfRes.snapshot.sessions.find(s => s.id === 'sess_tf_2').state, 'done')
    assert.equal(tfRes.snapshot.sessions.find(s => s.id === 'sess_tf_1').awaitingReview, false)

    const trackCancelDir = path.join(dir, 'tracks', 'TRK-CXL')
    runtime.store.upsertTrack({
      id: 'TRK-CXL',
      title: 'Cross repo cancel test',
      requirement: 'cancel all',
      mode: 'cross-repo',
      trackDir: trackCancelDir,
      trackFile: path.join(trackCancelDir, 'TRACK.md'),
      repos: ['team-a/r1'],
      sessionIds: ['sess_tc_1'],
      issues: [],
      state: 'active',
      createdAt: now,
      updatedAt: now,
    })
    runtime.store.upsertSession({
      id: 'sess_tc_1', ticketKey: 'T-103', workspaceId: added.workspace.id,
      trackId: 'TRK-CXL', title: 'sess_tc_1', state: 'idle', awaitingReview: true, holdsSlot: false,
      turns: 1, inputTokens: 0, outputTokens: 0, orchestratorEnabled: false, pendingQuestionCount: 0,
      createdAt: now, updatedAt: now,
    })
    const tcRes = await dispatchRpc(runtime, 'track/cancel', { trackId: 'TRK-CXL' })
    assert.equal(tcRes.snapshot.sessions.find(s => s.id === 'sess_tc_1').state, 'aborted')

    await dispatchRpc(runtime, 'gitlab/repo/remove', { repo: 'team-a/svc-one' })
    await dispatchRpc(runtime, 'gitlab/repo/remove', { repo: 'team-a/svc-two' })
    await dispatchRpc(runtime, 'gitlab/repo/remove', { repo: 'team-a/alert-service' })

    const removed = await dispatchRpc(runtime, 'workspace/remove', { id: added.workspace.id })
    assert.equal(removed.snapshot.workspaces.some(w => w.id === added.workspace.id), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings persist to settings.json and override Cordis schema defaults on restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-persist-'))
  try {
    const fakeCtx = {
      get: () => undefined,
      on: () => () => {},
      logger: { info: () => {} },
    }
    const rt1 = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
    await dispatchRpc(rt1, 'config/update', {
      routerProvider: 'deepseek',
      routerModel: 'deepseek-chat',
      routerEffort: 'medium',
      workerProvider: 'anthropic',
      workerModel: 'claude-sonnet-4',
      workerEffort: 'high',
      maxConcurrentWorkers: 6,
      worktreeRoot: path.join(dir, 'wts'),
      createWorktreeRoot: true,
      gitlabHost: 'https://gitlab.corp.internal',
      telemetryRetentionDays: 45,
    })

    const settingsFile = path.join(dir, 'settings.json')
    assert.equal(existsSync(settingsFile), true)
    const raw = JSON.parse(readFileSync(settingsFile, 'utf8'))
    assert.equal('stateDir' in raw, false)
    assert.equal(raw.routerProvider, 'deepseek')
    assert.equal(raw.routerModel, 'deepseek-chat')
    assert.equal(raw.routerEffort, 'medium')
    assert.equal(raw.workerProvider, 'anthropic')
    assert.equal(raw.workerModel, 'claude-sonnet-4')
    assert.equal(raw.workerEffort, 'high')
    assert.equal(raw.maxConcurrentWorkers, 6)
    assert.equal(raw.telemetryRetentionDays, 45)

    // Simulate Cordis restart passing default empty/default values.
    const rt2 = new SuperAgentRuntime(fakeCtx, {
      stateDir: dir,
      routerProvider: '',
      routerModel: '',
      routerEffort: '',
      workerProvider: '',
      workerModel: '',
      workerEffort: '',
      maxConcurrentWorkers: 10,
      gitlabHost: '',
    })
    const s2 = rt2.getSettings()
    assert.equal(s2.routerProvider, 'deepseek')
    assert.equal(s2.routerModel, 'deepseek-chat')
    assert.equal(s2.routerEffort, 'medium')
    assert.equal(s2.workerProvider, 'anthropic')
    assert.equal(s2.workerModel, 'claude-sonnet-4')
    assert.equal(s2.workerEffort, 'high')
    assert.equal(s2.maxConcurrentWorkers, 6)
    assert.equal(s2.worktreeRoot, realpathSync(path.join(dir, 'wts')))
    assert.equal(s2.gitlabHost, 'https://gitlab.corp.internal')
    assert.equal(s2.telemetryRetentionDays, 45)

    // Resetting router model back to empty ("跟随宿主默认") persists across restart.
    await dispatchRpc(rt2, 'config/update', {
      routerProvider: '',
      routerModel: '',
      routerEffort: '',
    })
    const rt3 = new SuperAgentRuntime(fakeCtx, {
      stateDir: dir,
      routerProvider: 'should-not-win',
      routerModel: 'should-not-win',
    })
    assert.equal(rt3.getSettings().routerProvider, '')
    assert.equal(rt3.getSettings().routerModel, '')
    assert.equal(rt3.getSettings().routerEffort, '')
    assert.equal(rt3.getSettings().workerProvider, 'anthropic')
    assert.equal(rt3.getSettings().workerModel, 'claude-sonnet-4')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel rpc persists decision provider settings and masks decision keys', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-decision-'))
  try {
    const fakeCtx = {
      get: () => undefined,
      on: () => () => {},
      logger: { info: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
    const updated = await dispatchRpc(runtime, 'config/update', {
      decisionEnabled: true,
      decisionProvider: 'openrouter',
      decisionBaseUrl: 'https://openrouter.ai/api/alpha/decisions',
      decisionProtocol: 'systemone',
      decisionModel: '',
    })
    assert.equal(updated.settings.decisionProvider, 'openrouter')
    assert.equal(updated.settings.decisionBaseUrl, 'https://openrouter.ai/api/alpha/decisions')
    assert.equal(updated.settings.decisionProtocol, 'systemone')
    const key = 'sk-or-v1-test-abcdef1234567890'
    const keyRes = await dispatchRpc(runtime, 'decision/key/set', { provider: 'openrouter', apiKey: key })
    assert.equal(keyRes.status.configured, true)
    assert.equal(keyRes.status.source, 'saved')
    assert.equal(keyRes.snapshot.decisionKeyStatus.openrouter.configured, true)
    assert.equal(keyRes.snapshot.decisionKeyStatus.openrouter.source, 'saved')
    assert.equal(keyRes.snapshot.decisionKeyStatus.openrouter.mask.includes(key), false)
    assert.equal(JSON.stringify(keyRes).includes(key), false)
    const snap = await dispatchRpc(runtime, 'snapshot', {})
    assert.equal(JSON.stringify(snap).includes(key), false)

    const customOnly = await dispatchRpc(runtime, 'config/update', { decisionProvider: 'custom' })
    assert.equal(customOnly.settings.decisionProvider, 'custom')
    assert.equal(customOnly.settings.decisionProtocol, 'openai')
    const openrouterOnly = await dispatchRpc(runtime, 'config/update', { decisionProvider: 'openrouter' })
    assert.equal(openrouterOnly.settings.decisionProtocol, 'systemone')
    const customSystemOne = await dispatchRpc(runtime, 'config/update', {
      decisionProvider: 'custom',
      decisionProtocol: 'systemone',
    })
    assert.equal(customSystemOne.settings.decisionProtocol, 'systemone')
    const backToOpenrouter = await dispatchRpc(runtime, 'config/update', { decisionProvider: 'openrouter' })
    assert.equal(backToOpenrouter.settings.decisionProtocol, 'systemone')

    const reloaded = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
    assert.equal(reloaded.getSettings().decisionProvider, 'openrouter')
    assert.equal(reloaded.getSettings().decisionProtocol, 'systemone')
    assert.equal(reloaded.getDecisionKeyStatus('openrouter').source, 'saved')
    runtime.stop()
    reloaded.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel rpc covers retry, ticket, session, worktree, runtime, remote-queue endpoints and error guards', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-ops-'))
  const host = createMockRuntimeHost()
  const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_ops', name: 'ops', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 4, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })

    // Seed failed request, ticket, and session.
    runtime.store.addRequest({
      id: 'req_fail_rpc', text: 'failed route', mode: 'fast', state: 'failed',
      routingStatus: 'failed', error: 'boom', errorCode: 'MODEL_UNAVAILABLE', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    runtime.store.upsertTicket(makeTestTicket({
      id: 'T-50', title: 'RPC ops ticket', repos: ['fan56/ops'],
      assignments: [{ id: 'a50', sessionId: 'sess_rpc_50', startedAt: 1 }],
      lastError: { source: 'worker', code: 'UNSUPPORTED_REASONING_EFFORT', message: 'bad effort', at: 2, sessionId: 'sess_rpc_50', retryable: false },
    }))
    runtime.store.upsertSession(makeTestSession({
      id: 'sess_rpc_50', ticketKey: 'T-50', ticketId: 'T-50', workspaceId: 'ws_ops',
      state: 'failed', error: 'bad effort',
    }))

    // Missing args & unknown endpoint reject cleanly.
    await assert.rejects(() => dispatchRpc(runtime, 'ticket/reply', {}), /ticketId and text are required/)
    await assert.rejects(() => dispatchRpc(runtime, 'ticket/retry-fresh', {}), /ticketId is required/)
    await assert.rejects(() => dispatchRpc(runtime, 'session/steer', {}), /sessionId/)
    await assert.rejects(() => dispatchRpc(runtime, 'session/stop', {}), /sessionId is required/)
    await assert.rejects(() => dispatchRpc(runtime, 'session/request-proof', {}), /sessionId is required/)
    await assert.rejects(() => dispatchRpc(runtime, 'worktree/inspect', {}), /sessionId is required/)
    await assert.rejects(() => dispatchRpc(runtime, 'worktree/cleanup', {}), /sessionId is required/)
    assert.equal(await dispatchRpc(runtime, 'nonexistent/endpoint', {}), undefined)

    // request/retry resets failed request.
    const rr = await dispatchRpc(runtime, 'request/retry', { requestId: 'req_fail_rpc' })
    assert.equal(rr.ok, true)
    assert.equal(rr.result.retried, 1)
    assert.ok(['queued', 'routing'].includes(runtime.store.data.requests.find(r => r.id === 'req_fail_rpc').state))

    // ticket/retry-fresh spawns a new session and clears lastError.
    const fresh = await dispatchRpc(runtime, 'ticket/retry-fresh', { ticketId: 'T-50', note: 'retry cleanly' })
    assert.equal(fresh.ok, true)
    assert.ok(fresh.sessionId && fresh.sessionId !== 'sess_rpc_50')
    assert.equal(runtime.store.getTicket('T-50').lastError, undefined)

    // ticket/reply & ticket/report.
    const rep = await dispatchRpc(runtime, 'ticket/reply', { ticketId: 'T-50', text: 'looks good' })
    assert.equal(rep.ok, true)
    const rpt = await dispatchRpc(runtime, 'ticket/report', { ticketId: 'T-50', sessionId: fresh.sessionId, state: 'progress', summary: 'working' })
    assert.equal(rpt.ok, true)

    // session/steer, session/request-proof, session/approve, session/finish, session/stop.
    const st = await dispatchRpc(runtime, 'session/steer', { sessionId: fresh.sessionId, message: 'focus on tests' })
    assert.equal(st.ok, true)
    const rp = await dispatchRpc(runtime, 'session/request-proof', { sessionId: fresh.sessionId, note: 'add logs' })
    assert.equal(rp.session.id, fresh.sessionId)
    const ap = await dispatchRpc(runtime, 'session/approve', { sessionId: fresh.sessionId })
    assert.equal(ap.session.state, 'done')

    runtime.store.upsertSession(makeTestSession({ id: 'sess_rpc_51', ticketKey: 'T-50', ticketId: 'T-50', workspaceId: 'ws_ops', state: 'running' }))
    const fn = await dispatchRpc(runtime, 'session/finish', { sessionId: 'sess_rpc_51' })
    assert.equal(fn.session.state, 'done')
    runtime.store.upsertSession(makeTestSession({ id: 'sess_rpc_52', ticketKey: 'T-50', ticketId: 'T-50', workspaceId: 'ws_ops', state: 'running' }))
    const sp = await dispatchRpc(runtime, 'session/stop', { sessionId: 'sess_rpc_52' })
    assert.equal(sp.ok, true)

    // worktree/inspect, worktree/cleanup, worktree/gc.
    await dispatchRpc(runtime, 'worktree/inspect', { sessionId: 'sess_rpc_52' })
    await dispatchRpc(runtime, 'worktree/cleanup', { sessionId: 'sess_rpc_52', force: false })
    const gc = await dispatchRpc(runtime, 'worktree/gc', {})
    assert.equal(typeof gc.result.totalCleaned, 'number')

    // runtime/halt & runtime/resume.
    const halted = await dispatchRpc(runtime, 'runtime/halt', {})
    assert.equal(halted.snapshot.runtime.paused, true)
    const resumed = await dispatchRpc(runtime, 'runtime/resume', {})
    assert.equal(resumed.snapshot.runtime.paused, false)

    // remote-queue/promote & remote-queue/clear-filtered.
    runtime.store.data.remoteQueue.running = ['R1', 'R2', 'R3', 'R4', 'R5']
    runtime.store.data.remoteQueue.queue = ['T-A', 'T-B']
    const promoted = await dispatchRpc(runtime, 'remote-queue/promote', { ticketId: 'T-B' })
    assert.equal(promoted.ok, true)
    assert.deepEqual(runtime.store.data.remoteQueue.queue, ['T-B', 'T-A'])
    runtime.store.data.githubFiltered.push({ id: 'gf1', repo: 'fan56/ops', title: 'q', reason: 'remote_queue_full', createdAt: 1 })
    const cleared = await dispatchRpc(runtime, 'remote-queue/clear-filtered', {})
    assert.equal(cleared.ok, true)
    assert.equal(runtime.store.data.githubFiltered.length, 0)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('panel rpc artifact/read and artifact/open-external serve allowed files and enforce containment', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-art-'))
  const wsDir = path.join(dir, 'workspace')
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-outside-'))
  mkdirSync(path.join(wsDir, 'design'), { recursive: true })
  mkdirSync(path.join(wsDir, '.proof', 't-33'), { recursive: true })

  const pngPath = path.join(wsDir, '.proof', 't-33', '01.png')
  writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const htmlPath = path.join(wsDir, 'design', 'proto.html')
  writeFileSync(htmlPath, '<h1>Prototype</h1><script>const token = "keepme123456";</script>', 'utf8')
  const mdPath = path.join(wsDir, '.proof', 't-33', 'report.md')
  writeFileSync(mdPath, '# Proof\n\n![img](./01.png)\n', 'utf8')
  const outsideFile = path.join(outsideDir, 'outside.txt')
  writeFileSync(outsideFile, 'secret', 'utf8')

  const host = createMockRuntimeHost()
  const runtime = new SuperAgentRuntime(host.ctx, { stateDir: path.join(dir, 'state') })
  const opened = []
  runtime.openExternalHandler = async (p) => { opened.push(p) }
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_art', name: 'art', cwd: wsDir, description: '', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession(makeTestSession({
      id: 'sess_art', ticketKey: 'T-33', workspaceId: 'ws_art', state: 'idle',
    }))

    const imgRes = await dispatchRpc(runtime, 'artifact/read', { sessionId: 'sess_art', filePath: pngPath })
    assert.equal(imgRes.kind, 'image')
    assert.ok(imgRes.dataUrl.startsWith('data:image/png;base64,'))

    const htmlRes = await dispatchRpc(runtime, 'artifact/read', { sessionId: 'sess_art', filePath: htmlPath })
    assert.equal(htmlRes.kind, 'html')
    assert.ok(htmlRes.content.includes('keepme123456'))

    const relRes = await dispatchRpc(runtime, 'artifact/read', {
      sessionId: 'sess_art',
      filePath: './01.png',
      baseDir: path.join(wsDir, '.proof', 't-33'),
    })
    assert.equal(relRes.kind, 'image')
    assert.equal(relRes.resolvedPath, realpathSync(pngPath))

    // Client-supplied baseDir outside allowed roots must NOT bypass containment
    await assert.rejects(
      () => dispatchRpc(runtime, 'artifact/read', {
        sessionId: 'sess_art',
        filePath: './outside.txt',
        baseDir: outsideDir,
      }),
      /(Access denied|Artifact not found)/,
    )
    await assert.rejects(
      () => dispatchRpc(runtime, 'artifact/read', {
        sessionId: 'sess_art',
        filePath: path.relative(path.join(wsDir, '.proof', 't-33'), outsideFile),
        baseDir: path.join(wsDir, '.proof', 't-33'),
      }),
      /Access denied/,
    )
    await assert.rejects(
      () => dispatchRpc(runtime, 'artifact/read', {
        sessionId: 'sess_art',
        filePath: outsideFile,
      }),
      /Access denied/,
    )

    // External open calls handler for allowed path and rejects outside path
    const openRes = await dispatchRpc(runtime, 'artifact/open-external', {
      sessionId: 'sess_art',
      filePath: htmlPath,
    })
    assert.equal(openRes.ok, true)
    assert.equal(openRes.resolvedPath, realpathSync(htmlPath))
    assert.deepEqual(opened, [realpathSync(htmlPath)])

    await assert.rejects(
      () => dispatchRpc(runtime, 'artifact/open-external', {
        sessionId: 'sess_art',
        filePath: outsideFile,
      }),
      /Access denied/,
    )
    assert.equal(opened.length, 1)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})
