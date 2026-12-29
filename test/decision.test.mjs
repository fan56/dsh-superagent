import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DecisionClient, TelemetryCollector } from '../lib/index.js'
import { DEFAULT_SETTINGS } from '../lib/config.js'

test('decision layer returns off when disabled and makes zero calls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec-'))
  try {
    const telemetry = new TelemetryCollector(dir, { enabled: true })
    let called = 0
    const client = new DecisionClient({
      getSettings: () => ({ ...DEFAULT_SETTINGS, decisionEnabled: false }),
      telemetry,
      smallLlm: async () => { called++; return '{}' },
    })
    const res = await client.classify({
      site: 'intake_triage',
      state: 'hello',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(res.kind, 'off')
    assert.equal(called, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('decision layer supports small-llm happy path and fails open on error', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-dec2-'))
  try {
    const telemetry = new TelemetryCollector(dir, { enabled: true })
    let seenEffort
    const okClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        decisionEnabled: true,
        decisionBackend: 'small-llm',
        decisionModel: 'deepseek/deepseek-flash',
        decisionEffort: 'low',
      }),
      telemetry,
      smallLlm: async ({ reasoningEffort }) => {
        seenEffort = reasoningEffort
        return JSON.stringify({
          answers: {
            target_workspace: { type: 'choice', selected: 'ws_ui', probabilities: { ws_ui: 0.91, ws_api: 0.09 } },
            action: { type: 'choice', selected: 'new', probabilities: { new: 0.9, continue: 0.1 } },
            use_orchestrator: { type: 'noul', value: 0.85 },
          },
        })
      },
    })
    const hint = await okClient.triageIntake('fix navbar', [
      { id: 'ws_ui', name: 'ui', cwd: '/ui', description: 'web ui', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
      { id: 'ws_api', name: 'api', cwd: '/api', description: 'backend', tags: [], defaultOrchestrator: true, maxConcurrency: 10, createdAt: 1, updatedAt: 1 },
    ], [])
    assert.equal(seenEffort, 'low')
    assert.equal(hint?.targetWorkspaceId, 'ws_ui')
    assert.equal(hint?.backend, 'small-llm')

    const failClient = new DecisionClient({
      getSettings: () => ({
        ...DEFAULT_SETTINGS,
        decisionEnabled: true,
        decisionBackend: 'small-llm',
        decisionModel: 'deepseek/deepseek-flash',
      }),
      telemetry,
      smallLlm: async () => { throw new Error('network down') },
    })
    const failRes = await failClient.classify({
      site: 'intake_triage',
      state: 'hi',
      questions: { q: { type: 'noul', criteria: { true: 'yes', false: 'no' } } },
    })
    assert.equal(failRes.kind, 'failed')
    assert.equal(telemetry.computeMetrics(7).decision.failed, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
