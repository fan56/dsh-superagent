import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractExplicitTicketKey,
  extractEntities,
  extractTouchedPath,
  rankSessionCandidates,
} from '../lib/index.js'

test('extractExplicitTicketKey parses #T-n and standalone T-n case-insensitively', () => {
  assert.equal(extractExplicitTicketKey('帮我追问 #T-12 的进展'), 'T-12')
  assert.equal(extractExplicitTicketKey('t-7 顺便改一下超时'), 'T-7')
  assert.equal(extractExplicitTicketKey('检查 cs-geely alert 告警'), undefined)
  assert.equal(extractExplicitTicketKey('hello world 123'), undefined)
})

test('extractEntities and extractTouchedPath produce compact normalized fingerprints', () => {
  const ents = extractEntities('排查 cn.prod 环境 cs-geely-alert 服务的报错')
  assert.ok(ents.includes('cn.prod'))
  assert.ok(ents.includes('cs-geely-alert'))

  assert.equal(extractTouchedPath('read_file', { path: '/Users/demo/repo/src/runtime.ts' }), 'src/runtime.ts')
  assert.equal(extractTouchedPath('edit_file', { filePath: 'packages/core/index.js' }), 'core/index.js')
  assert.equal(extractTouchedPath('bash', { command: 'ls -la' }), undefined)
})

test('rankSessionCandidates prioritizes explicit ticket, entities, files, and follow-up nudge', () => {
  const now = Date.now()
  const sessions = [
    {
      id: 's1', ticketKey: 'T-1', workspaceId: 'ws1', title: 'UI theme polish',
      goal: 'Adjust Nordic slate colors', entities: ['nordic', 'client.ts'],
      touchedFiles: ['src/client.ts'], state: 'idle', orchestratorEnabled: true,
      turns: 3, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false,
      createdAt: now - 3600_000, updatedAt: now - 3600_000,
    },
    {
      id: 's2', ticketKey: 'T-2', workspaceId: 'ws1', title: 'cs-geely prod check',
      goal: '只读核查 cn.prod cs-geely alert', entities: ['cn.prod', 'cs-geely', 'alert'],
      touchedFiles: ['deploy/alert.yaml'], state: 'running', orchestratorEnabled: true,
      timeline: { doneCount: 1, totalCount: 3, blockedCount: 0, activeTask: '核查 alert 日志', updatedAt: now },
      turns: 5, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true,
      createdAt: now - 300_000, updatedAt: now - 60_000,
    },
  ]

  // L0 explicit ticket wins even with unrelated text.
  const exact = rankSessionCandidates('#T-1 顺便看一下', sessions, now)
  assert.equal(exact[0].session.ticketKey, 'T-1')
  assert.equal(exact[0].score, 100)
  assert.ok(exact[0].reasons.includes('explicit_ticket'))

  // Entity + recency + live state + followup intent hits T-2 first.
  const byEnt = rankSessionCandidates('cs-geely cn.prod 为什么不继续？', sessions, now)
  assert.equal(byEnt[0].session.ticketKey, 'T-2')
  assert.ok(byEnt[0].reasons.some(r => r.startsWith('entity:cn.prod')))
  assert.ok(byEnt[0].reasons.includes('followup_intent'))

  // Touched file hits T-1.
  const byFile = rankSessionCandidates('顺便把 client.ts 里的边距调小', sessions, now)
  assert.equal(byFile[0].session.ticketKey, 'T-1')
  assert.ok(byFile[0].reasons.includes('file:client.ts'))
})
