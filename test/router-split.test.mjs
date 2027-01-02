import test from 'node:test'
import assert from 'node:assert/strict'
import {
  extractSplitPlanJson,
  buildRequirementSplitPrompt,
  normalizeRequirementSplitPlan,
} from '../lib/index.js'

test('extractSplitPlanJson parses fenced JSON, embedded prose JSON, and rejects malformed inputs', () => {
  assert.equal(extractSplitPlanJson(''), undefined)
  assert.equal(extractSplitPlanJson('not json at all'), undefined)
  assert.equal(extractSplitPlanJson('{"subRequirements":[]}'), undefined)
  assert.equal(extractSplitPlanJson('["a","b"]'), undefined)

  const fenced = '```json\n{"subRequirements":[{"title":"A","mandate":"fix a","action":"create"}]}\n```'
  const r1 = extractSplitPlanJson(fenced)
  assert.ok(r1)
  assert.equal(r1.subRequirements.length, 1)

  const prose = 'Here is the plan:\n{"subRequirements":[{"title":"Quote \\"x\\"","mandate":"fix {nested}","action":"create"}]}\nThanks!'
  const r2 = extractSplitPlanJson(prose)
  assert.ok(r2)
  assert.equal(r2.subRequirements[0].title, 'Quote "x"')
  assert.equal(r2.subRequirements[0].mandate, 'fix {nested}')
})

test('buildRequirementSplitPrompt includes repo, policy, skills, existing issues, and requirement text', () => {
  const { systemPrompt, userPrompt } = buildRequirementSplitPrompt({
    repo: 'fan56/demo',
    provider: 'github',
    issuePolicy: 'auto',
    requestedSkills: ['tdd'],
    existingIssues: [
      { repo: 'fan56/demo', iid: 42, title: 'Search bug', state: 'open', labels: ['superagent'], body: 'Sorting broken\non page 2', url: 'https://github.com/fan56/demo/issues/42' },
    ],
    text: 'Fix sorting and add pagination test',
  })
  assert.match(systemPrompt, /subRequirements/)
  assert.match(systemPrompt, /force_new/)
  assert.match(userPrompt, /Target repo: fan56\/demo \(provider=github\)/)
  assert.match(userPrompt, /Requested skills: tdd/)
  assert.match(userPrompt, /#42 \[open\] Search bug/)
  assert.match(userPrompt, /Sorting broken on page 2/)
  assert.match(userPrompt, /Fix sorting and add pagination test/)

  const empty = buildRequirementSplitPrompt({
    repo: 'fan56/demo',
    provider: 'gitlab',
    existingIssues: [],
    text: 'Brand new task',
  })
  assert.match(empty.userPrompt, /\(none\)/)
})

test('normalizeRequirementSplitPlan splits independent tasks, downgrades invalid updates, and merges coupled/overflow items', () => {
  const existingIssues = [
    { repo: 'fan56/demo', iid: 10, title: 'Open issue', state: 'open', url: 'https://github.com/fan56/demo/issues/10' },
    { repo: 'fan56/demo', iid: 11, title: 'Closed issue', state: 'closed', url: 'https://github.com/fan56/demo/issues/11' },
    { repo: 'fan56/demo', iid: 12, title: 'PR not issue', state: 'open', kind: 'pr', url: 'https://github.com/fan56/demo/pull/12' },
  ]

  // 1. Invalid/empty input falls back cleanly to single_create.
  const fb1 = normalizeRequirementSplitPlan('invalid', { text: 'Original demand', repo: 'fan56/demo', existingIssues })
  assert.equal(fb1.fallbackUsed, true)
  assert.equal(fb1.kind, 'single_create')
  assert.equal(fb1.subRequirements.length, 1)
  assert.equal(fb1.subRequirements[0].mandate, 'Original demand')

  const fb2 = normalizeRequirementSplitPlan({ subRequirements: [{ title: 'No mandate' }, 123] }, { text: 'Keep me', repo: 'fan56/demo', existingIssues })
  assert.equal(fb2.fallbackUsed, true)
  assert.equal(fb2.subRequirements[0].mandate, 'Keep me')

  // 2. Two independent tasks stay split in parallel.
  const split = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'Fix search', mandate: 'Fix search sorting', action: 'update', targetIssueId: 10, confidence: 0.9, reason: 'Same sorting bug', files: ['src/search.ts'] },
      { title: 'Fix export', mandate: 'Fix CSV encoding', action: 'create', confidence: 1, reason: 'Separate feature', files: ['src/export.ts'] },
    ],
  }, { text: 'Two tasks', repo: 'fan56/demo', existingIssues })
  assert.equal(split.fallbackUsed, false)
  assert.equal(split.subRequirements.length, 2)
  assert.equal(split.subRequirements[0].action, 'update')
  assert.equal(split.subRequirements[0].targetIssueId, 10)
  assert.equal(split.subRequirements[1].action, 'create')

  // 3. Invalid updates downgrade to create (force_new, closed issue, low confidence, missing reason, PR target).
  const dg = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'Closed target', mandate: 'm1', action: 'update', targetIssueId: 11, confidence: 0.95, reason: 'closed' },
      { title: 'Low conf', mandate: 'm2', action: 'update', targetIssueId: 10, confidence: 0.3, reason: 'weak' },
      { title: 'No reason', mandate: 'm3', action: 'update', targetIssueId: 10, confidence: 0.95, reason: '' },
      { title: 'PR target', mandate: 'm4', action: 'update', targetIssueId: 12, confidence: 0.95, reason: 'is pr' },
    ],
  }, { text: 'Downgrades', repo: 'fan56/demo', existingIssues })
  assert.ok(dg.subRequirements.every(s => s.action === 'create'))
  assert.ok(dg.adjustments.length >= 4)

  const forcedNew = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'Valid target', mandate: 'm1', action: 'update', targetIssueId: 10, confidence: 0.95, reason: 'match' },
    ],
  }, { text: 'Force new', repo: 'fan56/demo', existingIssues, issuePolicy: 'force_new' })
  assert.equal(forcedNew.subRequirements[0].action, 'create')

  // 4. Merge by dependsOn, overlapping files, and same update target.
  const mergedDep = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'Base', mandate: 'step 1', action: 'create', dependsOn: [0, 99], files: ['src/a.ts'] },
      { title: 'Child', mandate: 'step 2', action: 'create', dependsOn: [0], files: ['src/b.ts'] },
    ],
  }, { text: 'Dep', repo: 'fan56/demo', existingIssues })
  assert.equal(mergedDep.subRequirements.length, 1)
  assert.match(mergedDep.subRequirements[0].mandate, /step 1[\s\S]*step 2/)

  const mergedFiles = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'A', mandate: 'edit shared', action: 'create', files: ['src/shared.ts'] },
      { title: 'B', mandate: 'also edit shared', action: 'create', files: ['src/shared.ts'] },
    ],
  }, { text: 'Files', repo: 'fan56/demo', existingIssues })
  assert.equal(mergedFiles.subRequirements.length, 1)

  const mergedSameTarget = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'U1', mandate: 'update 1', action: 'update', targetIssueId: 10, confidence: 0.9, reason: 'same issue', files: ['src/u1.ts'] },
      { title: 'U2', mandate: 'update 2', action: 'update', targetIssueId: 10, confidence: 0.85, reason: 'same issue too', files: ['src/u2.ts'] },
    ],
  }, { text: 'Same target', repo: 'fan56/demo', existingIssues })
  assert.equal(mergedSameTarget.subRequirements.length, 1)
  assert.equal(mergedSameTarget.subRequirements[0].action, 'update')
  assert.equal(mergedSameTarget.subRequirements[0].targetIssueId, 10)

  // 5. Cap overflow items into last kept unit (maxSubtasks=2).
  const capped = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'One', mandate: 'm1', action: 'create', files: ['src/1.ts'] },
      { title: 'Two', mandate: 'm2', action: 'create', files: ['src/2.ts'] },
      { title: 'Three', mandate: 'm3', action: 'create', files: ['src/3.ts'] },
    ],
  }, { text: 'Cap', repo: 'fan56/demo', existingIssues, maxSubtasks: 2 })
  assert.equal(capped.subRequirements.length, 2)
  assert.match(capped.subRequirements[1].mandate, /m2[\s\S]*m3/)
})
