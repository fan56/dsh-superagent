import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import { resolveSettings } from '../lib/config.js'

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

    const added = await dispatchRpc(runtime, 'workspace/upsert', {
      name: 'demo-ws',
      cwd: dir,
      description: 'frontend',
      maxConcurrency: 3,
      defaultOrchestrator: true,
    })
    assert.equal(added.workspace.name, 'demo-ws')
    assert.equal(added.snapshot.workspaces.length, 1)

    const updated = await dispatchRpc(runtime, 'config/update', {
      decisionEnabled: true,
      questionPolicy: 'router_triage',
      maxConcurrentWorkers: 8,
      routerProvider: 'deepseek',
      routerModel: 'deepseek-flash',
      workerProvider: 'deepseek',
      workerModel: 'deepseek-flash',
    })
    assert.equal(updated.settings.decisionEnabled, true)
    assert.equal(updated.settings.questionPolicy, 'router_triage')
    assert.equal(updated.settings.maxConcurrentWorkers, 8)
    assert.equal(updated.settings.routerProvider, 'deepseek')
    assert.equal(updated.settings.routerModel, 'deepseek-flash')
    assert.equal(updated.settings.workerProvider, 'deepseek')
    assert.equal(updated.settings.workerModel, 'deepseek-flash')

    const metrics = await dispatchRpc(runtime, 'metrics', { windowDays: 7 })
    assert.equal(metrics.windowDays, 7)

    const exp = await dispatchRpc(runtime, 'metrics/export', { windowDays: 7, format: 'csv' })
    assert.equal(exp.format, 'csv')

    const removed = await dispatchRpc(runtime, 'workspace/remove', { id: added.workspace.id })
    assert.equal(removed.snapshot.workspaces.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
