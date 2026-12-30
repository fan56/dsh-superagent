import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createLocalTrack,
  gcExpiredScratchDirs,
  provisionNewProjectDir,
  provisionScratchDir,
  readLocalTrackFile,
  slugifyProjectName,
  syncLocalTrackFile,
} from '../lib/tracks.js'

test('local tracks create, sync sub-ticket status, and read TRACK.md', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-trk-'))
  try {
    const track = createLocalTrack(dir, {
      id: 'TRK-1',
      title: 'Cross-repo tracing',
      requirement: 'Add trace id to alert-service and ops-console',
      mode: 'cross-repo',
      repos: ['team-a/alert-service', 'team-a/ops-console'],
    })
    assert.ok(existsSync(track.trackFile))
    assert.ok(existsSync(path.join(track.trackDir, 'artifacts')))
    track.sessionIds.push('s1', 's2')
    syncLocalTrackFile(track, [
      { id: 's1', ticketKey: 'T-1', workspaceId: 'w1', trackId: 'TRK-1', title: 'Backend trace', state: 'done', orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1 },
      { id: 's2', ticketKey: 'T-2', workspaceId: 'w2', trackId: 'TRK-1', title: 'Frontend trace', state: 'done', orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1 },
    ])
    assert.equal(track.state, 'done')
    const md = readLocalTrackFile(track)
    assert.ok(md.includes('[x] **T-1** (done)'))
    assert.ok(md.includes('[x] **T-2** (done)'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('new project provisioning, scratch provisioning, and expired scratch GC', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-prov-'))
  try {
    assert.equal(slugifyProjectName('My Cool CLI!'), 'my-cool-cli')
    const proj = await provisionNewProjectDir(path.join(dir, 'projects'), 'Metric Exporter')
    assert.ok(existsSync(proj.cwd))
    assert.ok(existsSync(path.join(proj.cwd, '.git')))

    const scratchRoot = path.join(dir, 'scratch')
    const oldScratch = provisionScratchDir(scratchRoot, 'SCRATCH-1')
    const activeScratch = provisionScratchDir(scratchRoot, 'SCRATCH-2')
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000)
    utimesSync(oldScratch.cwd, tenDaysAgo, tenDaysAgo)
    utimesSync(activeScratch.cwd, tenDaysAgo, tenDaysAgo)

    const extraDir = path.join(scratchRoot, 'SCRATCH-3')
    mkdirSync(extraDir, { recursive: true })

    const removed = gcExpiredScratchDirs(scratchRoot, 7, [
      { id: 's-active', ticketKey: 'SCRATCH-2', targetMode: 'scratch', workspaceId: 'w', title: 'x', state: 'running', orchestratorEnabled: false, turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1 },
    ])
    assert.deepEqual(removed, [oldScratch.cwd])
    assert.equal(existsSync(oldScratch.cwd), false)
    assert.equal(existsSync(activeScratch.cwd), true)
    assert.equal(existsSync(extraDir), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
