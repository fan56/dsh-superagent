import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentRuntime,
  dispatchRpc,
  listAvailableSkills,
  formatSkillRequirementHint,
  extractSkillTokensFromText,
} from '../lib/index.js'

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')

function createFakeHost() {
  let seq = 0
  let saved = 0
  const agents = new Map()
  const calls = { created: [], followedUp: [], steered: [], promptCalls: [] }
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
        steer: async (msg) => { calls.steered.push({ id, msg }) },
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${++seq}`
      calls.created.push({ id, agentPreset })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async (req) => req,
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    prompt: async (request) => { calls.promptCalls.push(request); return { accepted: true } },
    cancel: () => {},
  }
  const wsRegistry = { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) }
  const attachments = {
    imageLimits: { maxImagesPerMessage: 8, maxImageBytes: 10 * 1024 * 1024 },
    saveImages: async (inputs) => inputs.map(input => ({
      attachmentId: `att_${++saved}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...(input.name ? { name: input.name } : {}),
    })),
  }
  const skills = {
    list: async () => [
      { name: 'grilling', description: '需求澄清', invocation: { modelInvocable: true, userInvocable: true } },
      { name: 'tdd', description: '测试驱动开发', invocation: { modelInvocable: true, userInvocable: true } },
      { name: 'wayfinder', description: '需求地图', invocation: { modelInvocable: true, userInvocable: false } },
    ],
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return wsRegistry
      if (name === 'attachments') return attachments
      if (name === 'skills') return skills
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, calls, attachments, agents }
}

function msgText(msg) {
  return (msg?.content ?? []).map(part => part.text ?? '').join('\n')
}

test('formatSkillRequirementHint emits the exact Chinese instruction and handles empty lists', () => {
  assert.equal(formatSkillRequirementHint([]), '')
  assert.equal(formatSkillRequirementHint(undefined), '')
  const hint = formatSkillRequirementHint(['grilling', 'wayfinder', 'grilling', ''])
  assert.ok(hint.includes('需求指定使用 skill：grilling、wayfinder（请加载并使用该 skill 完成需求）'))
  assert.ok(hint.includes('[Specified Skills]'))
  assert.ok(hint.includes('NOT executed there'))
  assert.ok(hint.includes('`grilling`'))
})

test('extractSkillTokensFromText respects known skill names and ignores paths/URLs', () => {
  assert.deepEqual(
    extractSkillTokensFromText('/grilling 做个功能，再用 /tdd 补测试', ['grilling', 'tdd']),
    ['grilling', 'tdd'],
  )
  assert.deepEqual(
    extractSkillTokensFromText('/grilling 调用 /api/v1 接口 以及 /Users/me 路径', ['grilling', 'tdd']),
    ['grilling'],
  )
  assert.deepEqual(
    extractSkillTokensFromText('请用 /grilling，然后 /tdd。', ['grilling', 'tdd']),
    ['grilling', 'tdd'],
  )
  assert.deepEqual(extractSkillTokensFromText('普通文本没有 skill', ['grilling']), [])
})

test('listAvailableSkills maps registry summaries and falls back to filesystem SKILL.md discovery', async () => {
  const host = createFakeHost()
  const reg = await listAvailableSkills(host.ctx)
  assert.equal(reg.error, undefined)
  assert.deepEqual(reg.skills.map(s => s.name), ['grilling', 'tdd', 'wayfinder'])
  assert.equal(reg.skills.find(s => s.name === 'wayfinder').userInvocable, false)
  assert.equal(reg.skills.find(s => s.name === 'grilling').modelInvocable, true)

  const dir = mkdtempSync(path.join(tmpdir(), 'sa-skills-fs-'))
  try {
    const skillDir = path.join(dir, '.dsh', 'skills', 'demo-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo from filesystem\n---\n# Demo\n')
    const fallback = await listAvailableSkills({ get: () => undefined }, dir)
    const demo = fallback.skills.find(s => s.name === 'demo-skill')
    assert.ok(demo, 'demo-skill should be discovered from cwd/.dsh/skills')
    assert.equal(demo.description, 'Demo from filesystem')
    assert.equal(demo.modelInvocable, true)
    assert.equal(demo.userInvocable, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime carries requested skills and images through Router, Worker, attach, and steer prompts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-skills-rt-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 4, defaultWorktreeIsolation: false })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [], defaultOrchestrator: false,
      maxConcurrency: 4, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })

    const skillsList = await dispatchRpc(runtime, 'skills/list', {})
    assert.deepEqual(skillsList.skills.map(s => s.name), ['grilling', 'tdd', 'wayfinder'])

    const refs = await runtime.savePromptImages([{ mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' }])
    const card = await runtime.submitRequest({
      text: '请用 /grilling 明确范围，并用 /tdd 实现需求',
      targetSpec: 'auto',
      attachments: refs,
    })
    assert.deepEqual(card.requestedSkills, ['grilling', 'tdd'])
    // Async Router pump: wait for the queued batch to be delivered.
    await runtime.pumpRouterQueue()

    // Router creation prompt includes the specified skill hint AND the image attachment.
    const routerCall = host.calls.created.find(c => c.agentPreset === 'superagent-router')
    assert.ok(routerCall, 'router session should be created')
    const routerMsg = host.calls.followedUp.find(m => m.id === routerCall.id)
    assert.ok(routerMsg)
    assert.ok(msgText(routerMsg.msg).includes('需求指定使用 skill：grilling、tdd（请加载并使用该 skill 完成需求）'))
    assert.ok(msgText(routerMsg.msg).includes('Preserve the user-specified skill names'))
    const routerImages = routerMsg.msg.content.filter(part => part.type === 'image')
    assert.equal(routerImages.length, 1)
    assert.equal(routerImages[0].attachment.attachmentId, 'att_1')

    // Dispatch to a Worker (bound to a real Ticket): the worker prompt includes the same hint inside the mandate context.
    const cardTicket = runtime.store.createTicketForRequest({ requestId: card.id, title: 'Implement feature', requirement: card.text, repos: [] }).ticket
    const dispatched = await runtime.dispatchTask({
      requestId: card.id,
      ticketId: cardTicket.id,
      workspaceId: 'ws_1',
      title: 'Implement feature',
      mandate: 'Implement the requested feature',
      mode: 'new',
    })
    assert.equal(dispatched.ok, true)
    const workerMsg = host.calls.followedUp.find(m => m.id === dispatched.sessionId)
    assert.ok(workerMsg)
    const workerText = msgText(workerMsg.msg)
    assert.ok(workerText.includes('# Mandate'))
    assert.ok(workerText.includes('需求指定使用 skill：grilling、tdd（请加载并使用该 skill 完成需求）'))
    const workerImages = workerMsg.msg.content.filter(part => part.type === 'image')
    assert.equal(workerImages.length, 1)
    assert.equal(workerImages[0].attachment.attachmentId, 'att_1')

    // session/steer with requestedSkills appends the hint; images are passed through too.
    const steer = await dispatchRpc(runtime, 'session/steer', {
      sessionId: dispatched.sessionId,
      message: '继续按指定 skill 补齐',
      requestedSkills: ['grilling', 'tdd'],
      images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'second.png' }],
    })
    assert.equal(steer.ok, true)
    const steered = host.calls.steered[host.calls.steered.length - 1]
    assert.ok(msgText(steered.msg).includes('需求指定使用 skill：grilling、tdd（请加载并使用该 skill 完成需求）'))
    assert.ok(msgText(steered.msg).includes('继续按指定 skill 补齐'))
    assert.equal(steered.msg.content.filter(part => part.type === 'image').length, 1)
    assert.equal(steered.msg.content.find(part => part.type === 'image').attachment.attachmentId, 'att_2')

    // Explicit attach/follow-up path (also used by issue/reply) carries skills + images.
    const reply = await dispatchRpc(runtime, 'issue/reply', {
      sessionId: dispatched.sessionId,
      text: '补充要求：用 /grilling 再确认范围',
      images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'third.png' }],
    })
    assert.equal(reply.ok, true)
    const follow = host.calls.steered[host.calls.steered.length - 1]
    assert.ok(msgText(follow.msg).includes('需求指定使用 skill：grilling（请加载并使用该 skill 完成需求）'))
    assert.ok(msgText(follow.msg).includes('补充要求：用 /grilling 再确认范围'))
    assert.equal(follow.msg.content.filter(part => part.type === 'image').length, 1)
    assert.equal(follow.msg.content.find(part => part.type === 'image').attachment.attachmentId, 'att_3')

    // Unknown /name tokens in plain text are not treated as skills.
    const plain = await runtime.submitRequest({ text: '/not-a-skill 普通文本需求', targetSpec: 'auto' })
    assert.equal(plain.requestedSkills, undefined)
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
