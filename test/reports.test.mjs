import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  answerIssueQuestionWithLlm,
  appendQaTurns,
  discoverProofForSession,
  evaluateSessionAcceptance,
  extractSummaryLead,
  getTrackQaPath,
  loadTalkLikeHumanSkill,
  parseQaActionDirective,
  readProofArtifactFile,
  readQaHistory,
  readReportArtifactFile,
  readSessionReportFile,
  resolveReportArtifactPath,
  synthesizeTrackSummaryWithLlm,
  writeSessionReport,
} from '../lib/index.js'

function makeSession(overrides = {}) {
  return {
    id: 'sess_t1',
    ticketKey: 'T-1',
    workspaceId: 'ws_1',
    title: 'Sample task',
    state: 'idle',
    orchestratorEnabled: false,
    turns: 3,
    inputTokens: 100,
    outputTokens: 50,
    pendingQuestionCount: 0,
    holdsSlot: false,
    createdAt: Date.now() - 60_000,
    startedAt: Date.now() - 50_000,
    updatedAt: Date.now(),
    ...overrides,
  }
}

test('loadTalkLikeHumanSkill loads bundled markdown skill without frontmatter', () => {
  const rules = loadTalkLikeHumanSkill()
  assert.ok(rules.includes('说人话'))
  assert.ok(rules.includes('第一句说结论或结果'))
  assert.equal(rules.startsWith('---'), false)
  assert.equal(/volvo/i.test(rules), false)
})

test('writeSessionReport preserves full multiline Markdown while redacting secrets', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rep-'))
  try {
    const md = [
      '## 检查结论',
      '',
      '| 服务 | 状态 | 备注 |',
      '|---|---|---|',
      '| svc-a | Running | ok |',
      '',
      '```bash',
      'curl -H "Authorization: Bearer super_secret_token_value_12345" https://example.com',
      'echo glpat-abcdef1234567890',
      '```',
      '',
      'x'.repeat(250),
    ].join('\n')

    const reportPath = writeSessionReport(dir, 'T-18', md)
    const saved = readSessionReportFile(reportPath)
    assert.ok(saved.includes('\n| svc-a | Running | ok |\n'))
    assert.ok(saved.includes('x'.repeat(250)))
    assert.equal(saved.includes('super_secret_token_value_12345'), false)
    assert.equal(saved.includes('glpat-abcdef1234567890'), false)
    assert.ok(saved.includes('Bearer [REDACTED]'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('evaluateSessionAcceptance parses PASS/FAIL proof, flags missing proof on code changes, and spots attention markers', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-proof-'))
  try {
    // 1. PASS proof
    const passDir = path.join(dir, '.proof', 't-1-ok')
    mkdirSync(passDir, { recursive: true })
    writeFileSync(path.join(passDir, 'report.md'), [
      'Gate: PASS | Profile: FEATURE | Change ref: abc1234',
      'Result: PASS',
      'Assertion total N: 2',
      'Assertion status: A1: PASS | A2: PASS',
    ].join('\n'), 'utf8')
    writeFileSync(path.join(passDir, '02-run.log'), 'HTTP 200 OK\n', 'utf8')

    const passAcc = evaluateSessionAcceptance(makeSession({ ticketKey: 'T-1' }), 'done', dir)
    assert.equal(passAcc.verdict, 'pass')
    assert.equal(passAcc.proof.gate, 'PASS')
    assert.equal(passAcc.proof.profile, 'FEATURE')
    assert.equal(passAcc.proof.changeRef, 'abc1234')
    assert.equal(passAcc.proof.assertionsPassed, 2)
    assert.equal(passAcc.proof.assertionsTotal, 2)
    assert.ok(passAcc.proof.artifacts.some(a => a.name === '02-run.log'))

    // 2. FAIL proof
    const failDir = path.join(dir, '.proof', 't-2-bad')
    mkdirSync(failDir, { recursive: true })
    writeFileSync(path.join(failDir, 'report.md'), [
      'Gate: FAIL | Profile: FEATURE | Change ref: def5678',
      'Result: FAIL',
      'Assertion status: A1: PASS | A2: FAIL',
    ].join('\n'), 'utf8')
    const failAcc = evaluateSessionAcceptance(makeSession({ ticketKey: 'T-2' }), 'failed', dir)
    assert.equal(failAcc.verdict, 'fail')
    assert.equal(failAcc.proof.assertionsFailed, 1)

    // 3. Code changes without proof -> missing (soft gate)
    const emptyRepo = path.join(dir, 'empty-repo')
    mkdirSync(emptyRepo, { recursive: true })
    const missAcc = evaluateSessionAcceptance(
      makeSession({
        ticketKey: 'T-3',
        worktree: { path: emptyRepo, branch: 'sa/t-3', baseRepo: emptyRepo, state: 'dirty_retained', unmergedCommits: 1, dirtyCount: 0 },
      }),
      'modified files',
      emptyRepo,
    )
    assert.equal(missAcc.verdict, 'missing')
    assert.equal(missAcc.hasCodeChanges, true)

    // 4. Read-only check with warning marker -> attention
    const attAcc = evaluateSessionAcceptance(
      makeSession({ ticketKey: 'T-4' }),
      '## 检查结论\n🟡 6 个服务正常，有 2 个关注项需要确认。',
      emptyRepo,
    )
    assert.equal(attAcc.verdict, 'attention')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('readProofArtifactFile reads valid text/image artifacts and rejects path traversal', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-art-'))
  try {
    const proofDir = path.join(dir, '.proof', 't-9-check')
    mkdirSync(proofDir, { recursive: true })
    const logPath = path.join(proofDir, '02-run.log')
    writeFileSync(logPath, 'ok line 1\ntoken=mysecretvalue999\n', 'utf8')
    const imgPath = path.join(proofDir, 'shot.png')
    writeFileSync(imgPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const outsidePath = path.join(dir, 'secret.txt')
    writeFileSync(outsidePath, 'nope', 'utf8')

    const logRes = readProofArtifactFile([proofDir], logPath)
    assert.equal(logRes.kind, 'log')
    assert.ok(logRes.content.includes('ok line 1'))
    assert.equal(logRes.content.includes('mysecretvalue999'), false)

    const imgRes = readProofArtifactFile([proofDir], imgPath)
    assert.equal(imgRes.kind, 'image')
    assert.ok(imgRes.dataUrl.startsWith('data:image/png;base64,'))

    assert.throws(() => readProofArtifactFile([proofDir], outsidePath), /Access denied/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('synthesizeTrackSummaryWithLlm injects talk-like-human skill, preserves proof links, and falls back deterministically', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-trk-sum-'))
  try {
    const track = {
      id: 'TRK-2',
      title: 'Check QA services',
      requirement: 'Check QA services after refactor',
      mode: 'cross-repo',
      trackDir: dir,
      trackFile: path.join(dir, 'TRACK.md'),
      repos: ['svc-a', 'svc-b'],
      sessionIds: ['s1', 's2'],
      issues: [],
      followUps: [{ id: 'fu_1', text: '是否会导致事件丢失或重复？', createdAt: 1700000000000 }],
      state: 'done',
      createdAt: 1,
      updatedAt: 2,
    }
    const items = [
      {
        session: makeSession({ id: 's1', ticketKey: 'T-12', lastSummary: 'svc-a running' }),
        repo: 'svc-a',
        markdown: 'svc-a all pods healthy',
        acceptance: {
          verdict: 'pass',
          verdictLabel: '已自证 PASS',
          verdictReason: 'Gate PASS',
          proof: { dir, reportPath: path.join(dir, 'report.md'), taskName: 't-12', artifacts: [], updatedAt: 1 },
          evaluatedAt: 1,
        },
      },
      {
        session: makeSession({ id: 's2', ticketKey: 'T-13', lastSummary: 'svc-b warning' }),
        repo: 'svc-b',
        markdown: '🟡 svc-b high memory',
        acceptance: {
          verdict: 'attention',
          verdictLabel: '有关注项',
          verdictReason: '报告包含需关注或风险项',
          evaluatedAt: 1,
        },
      },
    ]

    let capturedPrompt = ''
    let capturedSystem = ''
    const okRes = await synthesizeTrackSummaryWithLlm({
      track,
      items,
      callLlm: async (prompt, systemPrompt) => {
        capturedPrompt = prompt
        capturedSystem = systemPrompt || ''
        return {
          text: '## 总结\n\n整体正常运行，svc-b 内存偏高需关注。\n\n## 各仓结论速览\n\n| 任务 | 仓库 | 验收状态 | Proof | 真实结论 |\n|---|---|---|---|---|\n| [T-12](session://s1) | svc-a | 已自证 PASS | [查看 Proof](proof://s1) | Pod 全部正常 |\n| [T-13](session://s2) | svc-b | 有关注项 | — | 内存偏高 |',
          model: 'test/model',
        }
      },
    })
    assert.ok(capturedSystem.includes('talk-like-human'))
    assert.ok(capturedSystem.includes('第一句说结论或结果'))
    assert.ok(capturedPrompt.includes('## 总结'))
    assert.ok(capturedPrompt.includes('## 追加问题与跟进要求'))
    assert.ok(capturedPrompt.includes('是否会导致事件丢失或重复？'))
    assert.ok(capturedPrompt.includes('proof://s1'))
    assert.equal(okRes.model, 'test/model')
    assert.equal(okRes.verdict, 'attention')
    assert.ok(readFileSync(okRes.summaryFile, 'utf8').includes('[查看 Proof](proof://s1)'))

    // Fallback when LLM fails extracts real repo headlines and records reason
    const fbRes = await synthesizeTrackSummaryWithLlm({
      track,
      items,
      callLlm: async () => { throw new Error('llm offline') },
    })
    assert.equal(fbRes.model, 'deterministic')
    assert.ok(fbRes.markdown.includes('## 总结'))
    assert.ok(fbRes.markdown.includes('svc-a all pods healthy'))
    assert.ok(fbRes.markdown.includes('llm offline'))
    assert.ok(fbRes.markdown.includes('[查看 Proof](proof://s1)'))
    assert.ok(fbRes.markdown.includes('T-13'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('answerIssueQuestionWithLlm injects talk-like-human rules, persists QA history, and falls back cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-qa-'))
  try {
    const proofDir = path.join(dir, '.proof', 't-12')
    mkdirSync(proofDir, { recursive: true })
    const proofPath = path.join(proofDir, 'report.md')
    writeFileSync(proofPath, 'Gate: PASS | Profile: FEATURE\nAssertion status: A1: PASS', 'utf8')

    const items = [
      {
        session: makeSession({ id: 's1', ticketKey: 'T-12', lastSummary: 'svc-a running' }),
        repo: 'svc-a',
        markdown: 'svc-a all pods healthy',
        acceptance: {
          verdict: 'pass',
          verdictLabel: '已自证 PASS',
          verdictReason: 'Gate PASS',
          proof: { dir: proofDir, reportPath: proofPath, taskName: 't-12', artifacts: [], updatedAt: 1 },
          evaluatedAt: 1,
        },
      },
      {
        session: makeSession({ id: 's2', ticketKey: 'T-13', lastSummary: 'svc-b dirty' }),
        repo: 'svc-b',
        markdown: 'edited config',
        acceptance: {
          verdict: 'missing',
          verdictLabel: '缺少 Proof',
          verdictReason: '检测到代码改动，但未找到 .proof/*/report.md',
          evaluatedAt: 1,
        },
      },
    ]

    const qaFile = getTrackQaPath(dir)
    const hist = appendQaTurns(qaFile, [{ id: 'q0', role: 'user', content: '之前的检查过了吗', createdAt: 1 }])
    assert.equal(hist.length, 1)

    let capturedPrompt = ''
    const res = await answerIssueQuestionWithLlm({
      issueKey: 'TRK-2',
      title: 'Check QA',
      requirement: 'Verify QA services',
      summaryMarkdown: '1 pass, 1 missing proof',
      items,
      history: readQaHistory(qaFile),
      question: '现在可以关闭 Issue 吗？',
      callLlm: async (prompt) => {
        capturedPrompt = prompt
        return { text: '暂不建议关闭。T-13 缺少 Proof，请先补充证据。', model: 'test/qa-model' }
      },
    })
    assert.ok(capturedPrompt.includes('talk-like-human'))
    assert.ok(capturedPrompt.includes('之前的检查过了吗'))
    assert.ok(capturedPrompt.includes('Gate: PASS'))
    assert.ok(capturedPrompt.includes('proof://s1'))
    assert.equal(res.model, 'test/qa-model')
    assert.ok(res.answer.includes('暂不建议关闭'))

    const fb = await answerIssueQuestionWithLlm({
      issueKey: 'TRK-2',
      title: 'Check QA',
      requirement: 'Verify QA services',
      items,
      history: [],
      question: '能关闭吗？',
      callLlm: async () => { throw new Error('offline') },
    })
    assert.equal(fb.model, 'deterministic')
    assert.ok(fb.answer.includes('暂不建议直接关闭'))
    assert.ok(fb.answer.includes('[查看 Proof](proof://s1)'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discoverProofForSession discovers ticket-matched proofs under extra global proof roots and ignores unrelated dirs', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-global-proof-'))
  try {
    const repoDir = path.join(dir, 'repo')
    const globalRoot = path.join(dir, 'dsh-proof')
    const matchDir = path.join(globalRoot, 'TRK-2-T13-k8s-health')
    const otherDir = path.join(globalRoot, 'TRK-9-T99-other')
    mkdirSync(repoDir, { recursive: true })
    mkdirSync(matchDir, { recursive: true })
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(path.join(matchDir, 'report.md'), 'Gate: PASS | Profile: FEATURE\nAssertion status: A1: PASS', 'utf8')
    writeFileSync(path.join(otherDir, 'report.md'), 'Gate: FAIL', 'utf8')

    const hit = discoverProofForSession(makeSession({ ticketKey: 'T-13' }), repoDir, [globalRoot])
    assert.ok(hit)
    assert.equal(hit.taskName, 'TRK-2-T13-k8s-health')
    assert.equal(hit.gate, 'PASS')

    const miss = discoverProofForSession(makeSession({ ticketKey: 'T-77' }), repoDir, [globalRoot])
    assert.equal(miss, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseQaActionDirective strips trailing action comment and extracts valid dispatch payload', () => {
  const plain = parseQaActionDirective('一切正常，可以关闭 Issue。')
  assert.equal(plain.text, '一切正常，可以关闭 Issue。')
  assert.equal(plain.dispatch, undefined)

  const withAction = parseQaActionDirective(
    '现有报告未覆盖重启次数，正在派发子任务核查。\n<!--SUPERAGENT_ACTION:{"action":"dispatch","targetRepos":["svc-beta"],"mandate":"检查 svc-beta 最近 24 小时重启次数"}-->',
  )
  assert.equal(withAction.text, '现有报告未覆盖重启次数，正在派发子任务核查。')
  assert.deepEqual(withAction.dispatch, {
    targetRepos: ['svc-beta'],
    mandate: '检查 svc-beta 最近 24 小时重启次数',
  })
})

test('extractSummaryLead extracts the ## 总结 section cleanly up to the next heading', () => {
  const md = [
    '## 总结',
    '',
    '所有服务运行正常，没有阻塞项。',
    'svc-beta 内存偏高已记录。',
    '',
    '## 重点风险与关注项',
    '',
    '- 内存略高',
  ].join('\n')
  const lead = extractSummaryLead(md, 600)
  assert.equal(lead, '所有服务运行正常，没有阻塞项。\nsvc-beta 内存偏高已记录。')
})

test('answerIssueQuestionWithLlm returns dispatch directive only when allowDispatch is true', async () => {
  const items = [
    {
      session: makeSession({ id: 's1', ticketKey: 'T-12', lastSummary: 'svc-a running' }),
      repo: 'svc-a',
      markdown: 'svc-a healthy',
      acceptance: { verdict: 'pass', verdictLabel: '已自证 PASS', verdictReason: 'ok', evaluatedAt: 1 },
    },
  ]
  const rawReply = '现有报告未检查 Redis 连接数，正在派发核查。\n<!--SUPERAGENT_ACTION:{"action":"dispatch","targetRepos":["svc-a"],"mandate":"检查 Redis 连接数"}-->'

  const autoRes = await answerIssueQuestionWithLlm({
    issueKey: 'TRK-1',
    title: 'Check',
    requirement: 'Check services',
    items,
    history: [],
    question: 'Redis 连接数正常吗？',
    allowDispatch: true,
    availableRepos: ['svc-a'],
    callLlm: async () => ({ text: rawReply, model: 'mock/m1' }),
  })
  assert.equal(autoRes.answer, '现有报告未检查 Redis 连接数，正在派发核查。')
  assert.deepEqual(autoRes.dispatch, { targetRepos: ['svc-a'], mandate: '检查 Redis 连接数' })

  const askOnlyRes = await answerIssueQuestionWithLlm({
    issueKey: 'TRK-1',
    title: 'Check',
    requirement: 'Check services',
    items,
    history: [],
    question: 'Redis 连接数正常吗？',
    allowDispatch: false,
    availableRepos: ['svc-a'],
    callLlm: async () => ({ text: rawReply, model: 'mock/m1' }),
  })
  assert.equal(askOnlyRes.answer, '现有报告未检查 Redis 连接数，正在派发核查。')
  assert.equal(askOnlyRes.dispatch, undefined)
})

test('failed or 0-turn error session returns fail acceptance and never picks up unrelated baseline proof', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-proof-t28-'))
  try {
    // Baseline proof belonging to another ticket (T-15), even with fresh mtime.
    const otherDir = path.join(dir, '.proof', 'T-15-artifact-tags')
    mkdirSync(otherDir, { recursive: true })
    writeFileSync(path.join(otherDir, 'report.md'), [
      'Gate: PASS | Profile: FEATURE | Change ref: abc1234',
      'Result: PASS',
      'Assertion total N: 2',
      'Assertion status: A1: PASS | A2: PASS',
    ].join('\n'), 'utf8')

    // 1. discoverProofForSession ignores T-15 proof for T-28.
    const t28Sess = makeSession({
      id: 'sess_t28',
      ticketKey: 'T-28',
      state: 'idle',
      turns: 0,
      startedAt: Date.now() - 10_000,
    })
    assert.equal(discoverProofForSession(t28Sess, dir, []), undefined)

    // 2. Failed session returns fail verdict immediately (never PASS).
    const failedSess = makeSession({
      id: 'sess_t28_fail',
      ticketKey: 'T-28',
      state: 'failed',
      turns: 0,
      error: '[UNSUPPORTED_REASONING_EFFORT] does not support reasoning effort "xhigh"',
      startedAt: Date.now() - 10_000,
    })
    const acc = evaluateSessionAcceptance(failedSess, '', dir)
    assert.equal(acc.verdict, 'fail')
    assert.equal(acc.verdictLabel, '执行异常')
    assert.match(acc.verdictReason, /UNSUPPORTED_REASONING_EFFORT/)

    // 3. Even if state is idle, 0 turns + error still fails closed.
    const zeroTurnErr = makeSession({
      id: 'sess_t28_zero',
      ticketKey: 'T-28',
      state: 'idle',
      turns: 0,
      error: 'model unavailable',
      startedAt: Date.now() - 10_000,
    })
    assert.equal(evaluateSessionAcceptance(zeroTurnErr, 'done', dir).verdict, 'fail')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveReportArtifactPath and readReportArtifactFile handle images, HTML, markdown, text, binary, URL forms, and block escapes', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-report-art-'))
  const outsideDir = mkdtempSync(path.join(tmpdir(), 'sa-report-outside-'))
  try {
    const projectDir = path.join(dir, 'project')
    const designDir = path.join(projectDir, 'design')
    const proofDir = path.join(projectDir, '.proof', 't-33')
    mkdirSync(designDir, { recursive: true })
    mkdirSync(proofDir, { recursive: true })

    // PNG & SVG images
    const pngPath = path.join(proofDir, '01-shot.png')
    writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const svgPath = path.join(proofDir, 'icon.svg')
    writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

    // HTML prototype containing token identifier (must NOT be redacted)
    const htmlPath = path.join(designDir, 'my prototype.html')
    const htmlContent = '<!doctype html><html><body><script>const config = { token: "demo12345678" };</script></body></html>'
    writeFileSync(htmlPath, htmlContent, 'utf8')

    // Markdown & oversized text log with secrets
    const mdPath = path.join(proofDir, 'report.md')
    writeFileSync(mdPath, '# Report\n\ntoken=supersecret999\n\n![shot](./01-shot.png)\n', 'utf8')
    const bigLogPath = path.join(proofDir, 'big.log')
    writeFileSync(bigLogPath, 'A'.repeat(600 * 1024), 'utf8')

    // Binary file
    const binPath = path.join(proofDir, 'blob.bin')
    writeFileSync(binPath, Buffer.from([0x00, 0x01, 0x02, 0xff]))

    // Symlink pointing outside allowed root
    const outsideSecret = path.join(outsideDir, 'secret.txt')
    writeFileSync(outsideSecret, 'top-secret', 'utf8')
    const escapeLink = path.join(projectDir, 'escape.txt')
    symlinkSync(outsideSecret, escapeLink)

    // 1. PNG & SVG
    const pngRes = readReportArtifactFile([projectDir], pngPath)
    assert.equal(pngRes.kind, 'image')
    assert.equal(pngRes.mimeType, 'image/png')
    assert.ok(pngRes.dataUrl.startsWith('data:image/png;base64,'))

    const svgRes = readReportArtifactFile([projectDir], svgPath)
    assert.equal(svgRes.kind, 'image')
    assert.equal(svgRes.mimeType, 'image/svg+xml')
    assert.ok(svgRes.dataUrl.startsWith('data:image/svg+xml;base64,'))

    // 2. HTML unredacted, with file:// URL, percent-encoding (%20), and #fragment/?query stripping
    const htmlFileUrl = `${pathToFileURL(htmlPath).href}?v=1#section`
    const htmlRes = readReportArtifactFile([projectDir], htmlFileUrl)
    assert.equal(htmlRes.kind, 'html')
    assert.equal(htmlRes.content, htmlContent)
    assert.ok(htmlRes.content.includes('demo12345678'))

    // 3. Markdown relative path resolved via baseDirs + secret redacted
    const mdRes = readReportArtifactFile([projectDir], './report.md', [proofDir])
    assert.equal(mdRes.kind, 'markdown')
    assert.equal(mdRes.content.includes('supersecret999'), false)
    assert.ok(mdRes.content.includes('[REDACTED]'))

    // 4. Oversized text truncated
    const logRes = readReportArtifactFile([projectDir], bigLogPath)
    assert.equal(logRes.kind, 'text')
    assert.equal(logRes.truncated, true)
    assert.ok(logRes.content.includes('已截取前 512 KB'))

    // 5. Binary metadata only
    const binRes = readReportArtifactFile([projectDir], binPath)
    assert.equal(binRes.kind, 'binary')
    assert.equal(binRes.sizeBytes, 4)
    assert.equal(binRes.content, undefined)
    assert.equal(binRes.dataUrl, undefined)

    // 6. Security rejections
    assert.throws(() => resolveReportArtifactPath([projectDir], '../outside/secret.txt', [projectDir]), /Access denied/)
    assert.throws(() => resolveReportArtifactPath([projectDir], outsideSecret), /Access denied/)
    assert.throws(() => resolveReportArtifactPath([projectDir], escapeLink), /Access denied/)
    assert.throws(() => resolveReportArtifactPath([projectDir], proofDir), /not a regular file/)
    assert.throws(() => resolveReportArtifactPath([projectDir], 'bad\0path'), /null byte/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  }
})
