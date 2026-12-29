import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { TelemetryCollector, redactText } from '../lib/index.js'

test('telemetry redacts secrets, aggregates metrics, and exports CSV/JSONL', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-tel-'))
  try {
    assert.equal(redactText('key sk-1234567890abcdefghijklmnop'), 'key [REDACTED]')
    const tel = new TelemetryCollector(dir, { enabled: true })
    tel.emit({ event: 'request.created', requestId: 'r1' })
    tel.emit({ event: 'session.started', requestId: 'r1', workerId: 'ws1', sessionId: 's1' })
    tel.emit({ event: 'question.raised', requestId: 'r1', workerId: 'ws1', sessionId: 's1', questionId: 'q1', data: { category: 'requirement', apiKey: 'sk-should-redact-1234567890' } })
    tel.emit({ event: 'question.answered', requestId: 'r1', workerId: 'ws1', sessionId: 's1', questionId: 'q1', data: { answeredBy: 'router', waitMs: 200 } })
    tel.emit({ event: 'question.overridden', requestId: 'r1', workerId: 'ws1', sessionId: 's1', questionId: 'q1' })
    tel.emit({ event: 'session.ended', requestId: 'r1', workerId: 'ws1', sessionId: 's1', data: { state: 'done', durationMs: 5000 } })

    const raw = tel.exportEvents(7, 'jsonl')
    assert.equal(raw.includes('sk-should-redact'), false)

    const report = tel.computeMetrics(7, [{ id: 'ws1', name: 'Main', cwd: dir, description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1 }])
    assert.equal(report.attention.questionsRaised, 1)
    assert.equal(report.attention.interceptRate, 1)
    assert.equal(report.attention.overrideRate, 1)
    assert.equal(report.execution.completionRate, 1)
    assert.equal(report.byWorkspace[0].name, 'Main')

    const csv = tel.exportEvents(7, 'csv')
    assert.ok(csv.startsWith('ts,event,requestId,'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
