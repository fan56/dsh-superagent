import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** Create an isolated temp directory and always remove it when `fn` finishes. */
export async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  try {
    return await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

/** Initialize a minimal git repository with one commit (and optional package.json). */
export function initTempGitRepo(baseDir, opts = {}) {
  const repoDir = path.join(baseDir, opts.dirName ?? 'repo')
  execFileSync('mkdir', ['-p', repoDir])
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  writeFileSync(path.join(repoDir, 'README.md'), opts.readme ?? 'hello\n', 'utf8')
  const files = ['README.md']
  if (opts.packageJson) {
    writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify(opts.packageJson, null, 2), 'utf8')
    files.push('package.json')
  }
  execFileSync('git', ['add', ...files], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

/** Minimal fake host ctx with sessionController, workspaceRegistry, and event emitter. */
export function createMockRuntimeHost(opts = {}) {
  const agents = new Map()
  const created = []
  const prompts = []
  const listeners = new Map()
  let seq = 0

  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        status: 'running',
        steer: async (msg) => { prompts.push({ kind: 'steer', id, msg }) },
        followup: async (msg) => { prompts.push({ kind: 'followup', id, msg }) },
      })
    }
    return agents.get(id)
  }

  const controller = {
    create: async ({ agentPreset, cwd }) => {
      const id = `${opts.sessionPrefix ?? 'sess'}_${++seq}`
      created.push({ id, agentPreset, cwd })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => {
      const key = String(id)
      if (opts.resolveAgent) return await opts.resolveAgent(key, ensureAgent)
      return { agent: ensureAgent(key) }
    },
    cancel: () => {},
  }

  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') {
        return {
          create: async (cwd, title) => ({ id: `hs_${title}`, title, cwd }),
          list: () => [],
        }
      }
      if (opts.services && Object.prototype.hasOwnProperty.call(opts.services, name)) {
        return opts.services[name]
      }
      return undefined
    },
    on: (eventName, fn) => {
      const list = listeners.get(eventName) ?? []
      list.push(fn)
      listeners.set(eventName, list)
      return () => {
        const cur = listeners.get(eventName) ?? []
        listeners.set(eventName, cur.filter(x => x !== fn))
      }
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  }

  const emit = (eventName, ...args) => {
    for (const fn of [...(listeners.get(eventName) ?? [])]) fn(...args)
  }

  return { ctx, controller, agents, created, prompts, emit, ensureAgent }
}

/** Minimal valid TicketRecord builder. */
export function makeTestTicket(overrides = {}) {
  const now = overrides.createdAt ?? Date.now()
  return {
    id: 'T-1',
    title: 'Sample ticket',
    requirement: 'Sample requirement',
    repos: ['fan56/demo'],
    writeAccess: true,
    origin: { requestId: 'req_1', provider: 'chat' },
    threads: [],
    ownPrs: [],
    relatedRefs: [],
    assignments: [],
    inputs: [],
    status: 'open',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

/** Minimal valid ManagedSession builder. */
export function makeTestSession(overrides = {}) {
  const now = overrides.createdAt ?? Date.now()
  return {
    id: 'sess_1',
    ticketKey: 'T-1',
    workspaceId: 'ws_1',
    title: 'Sample session',
    state: 'idle',
    orchestratorEnabled: false,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    pendingQuestionCount: 0,
    holdsSlot: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}
