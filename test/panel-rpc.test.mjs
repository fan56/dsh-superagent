import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'

test('panel rpc handles workspace CRUD, config updates, and metrics', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rpc-'))
  try {
    const fakeCtx = {
      get: () => undefined,
      on: () => () => {},
      logger: { info: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir })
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
    })
    assert.equal(updated.settings.decisionEnabled, true)
    assert.equal(updated.settings.questionPolicy, 'router_triage')
    assert.equal(updated.settings.maxConcurrentWorkers, 8)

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
