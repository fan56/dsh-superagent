// Independent T-20 acceptance test helpers (mock provider + fake host).
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'

export function msgText(msg) {
  if (!msg) return ''
  if (typeof msg === 'string') return msg
  return (msg.content ?? []).map(p => (typeof p === 'string' ? p : (p.text ?? ''))).join('\n')
}

export function createFakeHost(opts = {}) {
  const agents = new Map()
  const prompts = []
  const created = []
  const agentsBound = []
  let seq = 0
  const listeners = new Map()
  const llmCalls = { stream: 0 }
  const toolsByAgent = new Map()
  const ensureAgent = (id, preset) => {
    if (!agents.has(id)) {
      const tools = { defs: new Map(), guards: [] }
      const agent = {
        id,
        preset,
        ctx: {
          tools: {
            register: (def) => {
              tools.defs.set(def.name, def)
              return () => { tools.defs.delete(def.name) }
            },
            guard: (fn) => {
              tools.guards.push(fn)
              return () => { const i = tools.guards.indexOf(fn); if (i >= 0) tools.guards.splice(i, 1) }
            },
          },
        },
        steer: async (msg) => { prompts.push({ id, kind: 'steer', text: msgText(msg), raw: msg }) },
        followup: async (msg) => {
          if (opts.hangFollowup) await new Promise(() => {})
          prompts.push({ id, kind: 'followup', text: msgText(msg), raw: msg })
        },
      }
      agents.set(id, agent)
      toolsByAgent.set(id, tools)
      agentsBound.push(id)
    }
    return agents.get(id)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${agentPreset}_${++seq}`
      created.push({ id, agentPreset })
      ensureAgent(id, agentPreset)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: async () => {},
  }
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({}),
    stream: async function* () {
      llmCalls.stream++
      if (opts.hangLlm) await new Promise(() => {})
      yield { type: 'text-delta', text: '' }
    },
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }), list: () => [] }
      if (name === 'llm') return llm
      return undefined
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event) ?? []
        listeners.set(event, list.filter(x => x !== fn))
      }
    },
    logger: { info: () => {}, warn: () => {} },
  }
  const emit = (event, ...args) => {
    for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
  }
  return { ctx, agents, created, prompts, toolsByAgent, llmCalls, emit, ensureAgent }
}

export function createMockGitHub(initial = {}) {
  const state = {
    issues: [...(initial.issues ?? [])],
    pulls: { ...(initial.pulls ?? {}) },
    comments: { ...(initial.commentsByNumber ?? {}) },
    checks: { ...(initial.checks ?? {}) },
    tags: new Set(initial.tags ?? []),
    packageVersion: initial.packageVersion ?? '1.2.3',
    packageVersions: { ...(initial.packageVersions ?? {}) },
    nextCommentId: 9000,
    nextIssueNumber: initial.nextIssueNumber ?? 500,
    requests: [],
    postedComments: [],
    updatedComments: [],
    createdIssues: [],
    createdLabels: [],
    addedLabels: [],
    merges: [],
    releases: [],
    closedIssues: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : undefined
      const url = new URL(req.url, 'http://local')
      const p = url.pathname
      state.requests.push({ method: req.method, path: p + url.search, body })
      const json = (obj, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(obj))
      }
      if (p === '/api/v3/user' && req.method === 'GET') return json({ login: 'fan56', name: 'Owner' })

      let m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/.exec(p)
      if (m) {
        if (req.method === 'GET') {
          const openOnly = url.searchParams.get('state') !== 'all'
          return json(state.issues.filter(i => !openOnly || i.state !== 'closed'))
        }
        if (req.method === 'POST') {
          const num = state.nextIssueNumber++
          const issue = {
            number: num, title: body.title, body: body.body ?? '', state: 'open',
            labels: (body.labels ?? []).map(name => ({ name })),
            html_url: `http://mock/${m[1]}/${num}`,
            user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString(),
          }
          state.issues.push(issue)
          state.createdIssues.push({ repo: m[1], number: num, title: body.title, body: body.body, labels: body.labels ?? [] })
          return json({ id: 7000 + num, number: num, title: body.title, html_url: issue.html_url, state: 'open' }, 201)
        }
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(p)
      if (m) {
        const num = Number(m[2])
        const list = state.comments[num] ?? (state.comments[num] = [])
        if (req.method === 'GET') return json(list)
        if (req.method === 'POST') {
          const id = state.nextCommentId++
          const c = { id, body: body.body, user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() }
          list.push(c)
          state.postedComments.push({ number: num, id, body: body.body })
          return json(c, 201)
        }
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/comments\/(\d+)$/.exec(p)
      if (m && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const id = Number(m[2])
        let found
        for (const list of Object.values(state.comments)) {
          const c = list.find(x => Number(x.id) === id)
          if (c) { found = c; if (req.method === 'PATCH') c.body = body.body }
        }
        if (!found) return json({ message: 'Not Found' }, 404)
        state.updatedComments.push({ id, body: body?.body })
        return json(found)
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)$/.exec(p)
      if (m && req.method === 'PATCH') {
        state.closedIssues.push(Number(m[2]))
        const issue = state.issues.find(i => i.number === Number(m[2]))
        if (issue) issue.state = body?.state ?? issue.state
        return json({ number: Number(m[2]), state: body?.state ?? 'closed' })
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(p)
      if (m && req.method === 'GET') {
        const num = Number(m[2])
        const pull = state.pulls[num]
        if (!pull) return json({ message: 'Not Found' }, 404)
        const mergeCommitSha = pull.mergeCommitSha ?? pull.merge_commit_sha
          ?? ((pull.merged || pull.merged_at || pull.state === 'merged') ? `merge_sha_${num}` : null)
        return json({
          number: num,
          title: pull.title ?? `PR #${num}`,
          state: pull.state ?? 'open',
          draft: Boolean(pull.draft),
          merged_at: pull.merged_at ?? null,
          merge_commit_sha: mergeCommitSha,
          base: { ref: pull.baseRef ?? pull.base_ref ?? 'main' },
          mergeable: pull.mergeable !== false,
          html_url: pull.html_url ?? `http://mock/${m[1]}/pull/${num}`,
          head: {
            ref: pull.headBranch ?? pull.branch ?? 'main',
            sha: pull.headSha ?? pull.sha ?? `sha${num}`,
            repo: pull.headRepo === null ? null : { full_name: pull.headRepo ?? m[1] },
          },
          body: pull.body ?? '',
          labels: (pull.labels ?? []).map(name => ({ name })),
          user: { login: pull.author ?? 'fan56', type: 'User' },
        })
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/pulls$/.exec(p)
      if (m && req.method === 'GET') {
        return json(Object.entries(state.pulls).map(([num, pull]) => ({
          number: Number(num), title: pull.title ?? `PR #${num}`, state: pull.state ?? 'open',
          html_url: pull.html_url ?? `http://mock/${m[1]}/pull/${num}`,
          head: { ref: pull.headBranch ?? 'main', sha: pull.headSha ?? `sha${num}`, repo: { full_name: pull.headRepo ?? m[1] } },
          user: { login: pull.author ?? 'fan56' }, body: pull.body ?? '', draft: Boolean(pull.draft),
        })))
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)\/merge$/.exec(p)
      if (m && req.method === 'PUT') {
        const num = Number(m[2])
        state.merges.push({ repo: m[1], number: num, body })
        const pull = state.pulls[num]
        if (pull) {
          pull.state = 'closed'
          pull.merged_at = new Date().toISOString()
          pull.merged = true
          pull.merge_commit_sha = pull.merge_commit_sha ?? `merge_sha_${num}`
        }
        return json({ merged: true, message: 'merged' })
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/contents\/package\.json$/.exec(p)
      if (m && req.method === 'GET') {
        const version = state.packageVersions[m[1]] ?? state.packageVersion
        return json({
          encoding: 'base64',
          content: Buffer.from(JSON.stringify({ name: 'mock-pkg', version })).toString('base64'),
        })
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/commits\/([^/]+)\/check-runs$/.exec(p)
      if (m && req.method === 'GET') {
        const sha = decodeURIComponent(m[2])
        const runs = state.checks[sha] ?? [{ status: 'completed', conclusion: 'success' }]
        return json({ total_count: runs.length, check_runs: runs })
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/git\/ref\/tags\/(.+)$/.exec(p)
      if (m && req.method === 'GET') {
        const tag = decodeURIComponent(m[2])
        if (state.tags.has(tag)) return json({ ref: `refs/tags/${tag}` })
        return json({ message: 'Not Found' }, 404)
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/releases$/.exec(p)
      if (m && req.method === 'POST') {
        state.releases.push({ repo: m[1], tag: body.tag_name, body: body.body, targetCommitish: body.target_commitish })
        state.tags.add(body.tag_name)
        return json({ id: 8000 + state.releases.length, html_url: `http://mock/${m[1]}/releases/${body.tag_name}` }, 201)
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/labels$/.exec(p)
      if (m && req.method === 'POST') {
        state.createdLabels.push({ repo: m[1], ...body })
        return json(body, 201)
      }
      m = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/labels$/.exec(p)
      if (m && req.method === 'POST') {
        state.addedLabels.push({ repo: m[1], number: Number(m[2]), labels: body.labels ?? [] })
        return json((body.labels ?? []).map(name => ({ name })))
      }
      return json({ message: `unhandled ${req.method} ${p}` }, 404)
    })
  })
  return { server, state }
}

export function createMockGitLab(initial = {}) {
  const state = {
    issues: [...(initial.issues ?? [])],
    notes: { ...(initial.notes ?? {}) },
    mrs: { ...(initial.mrs ?? {}) },
    tags: new Set(initial.tags ?? []),
    releases: [],
    packageVersion: initial.packageVersion ?? '0.2.0',
    requests: [],
    postedNotes: [],
    updatedNotes: [],
    createdIssues: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : undefined
      const url = new URL(req.url, 'http://local')
      const p = url.pathname
      state.requests.push({ method: req.method, path: p + url.search, body })
      const json = (obj, status = 200) => {
        res.statusCode = status
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(obj))
      }
      if (p === '/api/v4/user' && req.method === 'GET') return json({ username: 'fan56', name: 'Owner' })
      let m = /^\/api\/v4\/projects\/([^/]+)$/.exec(p)
      if (m && req.method === 'GET') {
        const repo = decodeURIComponent(m[1])
        return json({ id: 1, default_branch: 'main', path_with_namespace: repo })
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/repository\/files\/package\.json$/.exec(p)
      if (m && req.method === 'GET') {
        return json({
          encoding: 'base64',
          content: Buffer.from(JSON.stringify({ name: 'gl-pkg', version: state.packageVersion })).toString('base64'),
        })
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/repository\/tags\/(.+)$/.exec(p)
      if (m && req.method === 'GET') {
        const tag = decodeURIComponent(m[2])
        if (state.tags.has(tag)) return json({ name: tag })
        return json({ message: '404 Not found' }, 404)
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/releases$/.exec(p)
      if (m && req.method === 'POST') {
        const repo = decodeURIComponent(m[1])
        state.releases.push({ repo, tag: body.tag_name, ref: body.ref })
        state.tags.add(body.tag_name)
        return json({ tag_name: body.tag_name, _links: { self: `http://mock/release/${body.tag_name}` } }, 201)
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/issues$/.exec(p)
      if (m) {
        if (req.method === 'GET') return json(state.issues)
        if (req.method === 'POST') {
          const iid = state.issues.length + 1
          const issue = { iid, title: body.title, description: body.description ?? '', state: 'opened', labels: String(body.labels ?? '').split(',').filter(Boolean), web_url: `http://mock/gl/${iid}`, author: { username: 'fan56' } }
          state.issues.push(issue)
          state.createdIssues.push({ iid, ...body })
          return json(issue, 201)
        }
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/issues\/(\d+)\/notes$/.exec(p)
      if (m) {
        const iid = Number(m[2])
        const list = state.notes[iid] ?? (state.notes[iid] = [])
        if (req.method === 'GET') return json(list)
        if (req.method === 'POST') {
          const note = { id: 5000 + state.postedNotes.length + 1, body: body.body, system: false, author: { username: 'fan56' }, created_at: new Date().toISOString() }
          list.push(note)
          state.postedNotes.push({ iid, id: note.id, body: body.body })
          return json(note, 201)
        }
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/issues\/(\d+)\/notes\/(\d+)$/.exec(p)
      if (m && (req.method === 'PUT' || req.method === 'PATCH')) {
        const iid = Number(m[2]); const id = Number(m[3])
        const note = (state.notes[iid] ?? []).find(n => Number(n.id) === id)
        if (!note) return json({ message: '404 Not found' }, 404)
        note.body = body.body
        state.updatedNotes.push({ iid, id, body: body.body })
        return json(note)
      }
      m = /^\/api\/v4\/projects\/([^/]+)\/merge_requests$/.exec(p)
      if (m && req.method === 'GET') return json(Object.entries(state.mrs).map(([iid, mr]) => ({ iid: Number(iid), ...mr })))
      m = /^\/api\/v4\/projects\/([^/]+)\/merge_requests\/(\d+)$/.exec(p)
      if (m && req.method === 'GET') {
        const iid = Number(m[2]); const mr = state.mrs[iid]
        if (!mr) return json({ message: '404 Not found' }, 404)
        const payload = { iid, state: 'opened', sha: `mr_sha_${iid}`, ...mr }
        if (payload.state === 'merged') payload.merge_commit_sha = payload.merge_commit_sha ?? `gl_merge_sha_${iid}`
        return json(payload)
      }
      if (/\/merge_requests\/\d+\/pipelines$/.test(p) && req.method === 'GET') return json([])
      return json({ message: `unhandled ${req.method} ${p}` }, 404)
    })
  })
  return { server, state }
}

export async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${server.address().port}`
}

export async function close(server) {
  await new Promise(resolve => server.close(() => resolve()))
}

export async function bootRuntime(host, opts = {}) {
  const stateDir = opts.stateDir ?? mkdtempSync(path.join(tmpdir(), 'sa-ind20-'))
  const runtime = new SuperAgentRuntime(host.ctx, {
    stateDir,
    tracksDir: path.join(stateDir, 'tracks'),
    scratchRoot: path.join(stateDir, 'scratch'),
    decisionEnabled: false,
    defaultWorktreeIsolation: false,
    githubPollIntervalSec: 36000,
    gitlabPollIntervalSec: 36000,
    githubRequireLabelOrMention: false,
    gitlabRequireLabelOrMention: false,
    githubUsername: 'fan56',
    githubAllowedAccounts: ['muse'],
    gitlabAllowedAccounts: ['muse'],
    githubWatchIssueCreate: true,
    githubWatchPrCreate: true,
    githubWatchIssueComment: true,
    gitlabWatchIssueCreate: true,
    gitlabWatchIssueComment: true,
    google: undefined,
    ...opts.settings,
  })
  if (opts.githubBase) {
    runtime.setGitHubToken('ghp_independent_token')
    await dispatchRpc(runtime, 'config/update', {
      githubEnabled: true,
      githubHost: opts.githubBase,
      githubAllowInsecureTls: true,
    })
    for (const repo of opts.githubRepos ?? []) {
      runtime.store.data.githubRepos.push({
        repo, localPath: stateDir, branch: 'main', enabled: true, status: 'healthy',
        arrived24h: 0, filtered24h: 0, aliases: [], labelOverride: '',
      })
    }
  }
  if (opts.gitlabBase) {
    runtime.setGitLabToken('glpat_independent_token')
    await dispatchRpc(runtime, 'config/update', {
      gitlabEnabled: true,
      gitlabHost: opts.gitlabBase,
      gitlabAuthMode: 'token',
      gitlabAllowInsecureTls: true,
    })
    for (const repo of opts.gitlabRepos ?? []) {
      runtime.store.data.gitlabRepos.push({
        repo, localPath: stateDir, branch: 'main', enabled: true, status: 'healthy',
        arrived24h: 0, filtered24h: 0, aliases: [], labelOverride: '',
      })
    }
  }
  runtime.start()
  if (opts.withWorkspace !== false) {
    runtime.store.upsertWorkspace({
      id: 'ws_ind', name: 'ind', cwd: stateDir, description: 'independent', tags: [],
      defaultOrchestrator: false, maxConcurrency: 10, worktreeIsolation: false,
      createdAt: Date.now(), updatedAt: Date.now(),
    })
  }
  return { runtime, stateDir }
}

export async function cleanup(host, mock, stateDir) {
  try { host.runtime?.stop?.() } catch {}
  try { mock?.server && await close(mock.server) } catch {}
  try { stateDir && rmSync(stateDir, { recursive: true, force: true }) } catch {}
}

export function tick(ms = 20) { return new Promise(r => setTimeout(r, ms)) }

export async function waitFor(fn, timeoutMs = 2000, label = 'condition') {
  const end = Date.now() + timeoutMs
  let last
  while (Date.now() < end) {
    try {
      last = await fn()
      if (last) return last
    } catch (e) { last = e }
    await tick(10)
  }
  throw new Error(`waitFor timeout: ${label} (last=${String(last)})`)
}

export function makeTicket(over = {}) {
  return {
    id: 'T-20', title: 'ticket', requirement: 'req', kindHint: 'execution',
    repos: ['fan56/dsh-superagent'], repoScopes: [{ provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent' }],
    writeAccess: true,
    origin: { requestId: 'req_20', provider: 'chat' },
    threads: [], ownPrs: [], relatedRefs: [], assignments: [], status: 'open',
    createdAt: 1, updatedAt: 1,
    ...over,
  }
}
