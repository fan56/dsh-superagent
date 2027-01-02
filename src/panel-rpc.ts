/**
 * Authenticated Host `/api/superagent/*` routes registered via
 * `ctx.connection.fetch.register`, mirroring the proven `dsh-topics-memory`
 * `client-request` / `server-response` RPC envelope.
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import {
  DECISION_PROVIDER_PRESETS,
  DEFAULT_WORKSPACE_CONCURRENCY,
  isDecisionProviderId,
  normalizeOrchestratorCombo,
} from './config.ts'
import type { SuperAgentRuntime } from './runtime.ts'
import type { GitLabRepoMonitor, IssuePolicy, QuestionAnswerPayload, SuperAgentSettings, WorkspaceConfig } from './types.ts'
import { formatSkillRequirementHint } from './skills.ts'
import type { GitHubRepoMonitor } from './types.ts'
import { classifyRemoteHost, hostKeyOfHost, readLocalOriginHost } from './gitlab.ts'
import { createWorktreeRootDir, inspectWorktreeRoot } from './worktree.ts'
import { grantMergeAuthorization } from './merge-release.ts'

export const API_PREFIX = '/api/superagent'

export const API_ENDPOINTS = [
  'snapshot',
  'submit',
  'request/disambiguate',
  'request/confirm-repo',
  'request/cancel',
  'request/retry',
  'question/answer',
  'session/steer',
  'session/stop',
  'session/finish',
  'session/approve',
  'session/report',
  'session/ask',
  'session/proof-file',
  'session/request-proof',
  'artifact/read',
  'artifact/open-external',
  'worktree/inspect',
  'worktree/cleanup',
  'worktree/gc',
  'worktree/validate',
  'workspace/upsert',
  'workspace/remove',
  'workspace/import',
  'config/update',
  'decision/key/set',
  'decision/test',
  'runtime/halt',
  'runtime/resume',
  'completions/mark-read',
  'gitlab/test',
  'gitlab/glab/status',
  'gitlab/glab/install',
  'gitlab/token/set',
  'gitlab/repo/upsert',
  'gitlab/repo/upsert-batch',
  'gitlab/repo/toggle',
  'gitlab/repo/remove',
  'gitlab/repo/discover',
  'gitlab/projects/search',
  'gitlab/local/search',
  'gitlab/repo/clone',
  'gitlab/poll',
  'github/test',
  'github/token/set',
  'github/repo/upsert',
  'github/repo/toggle',
  'github/repo/remove',
  'github/repo/discover',
  'github/repos/search',
  'github/poll',
  'skills/list',
  'track/read',
  'track/report',
  'track/ask',
  'issue/reply',
  'ticket/reply',
  'ticket/enable-execution',
  'ticket/spawn-session',
  'ticket/retry-fresh',
  'ticket/merge-request',
  'ticket/merge-authorize',
  'ticket/report',
  'remote-queue/promote',
  'remote-queue/release-filtered',
  'remote-queue/clear-filtered',
  'track/finish',
  'track/cancel',
  'metrics',
  'metrics/export',
] as const

export type SuperAgentEndpoint = (typeof API_ENDPOINTS)[number]

interface ClientEnvelope {
  type: 'client-request'
  rpcId: string
  method: string
  payload: unknown
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

async function resolveBodyOriginHost(
  body: Record<string, unknown>,
  localPath: string,
): Promise<string | undefined> {
  if (typeof body.host === 'string' && body.host.trim()) {
    const key = hostKeyOfHost(body.host)
    if (key) return key
  }
  if (localPath) return await readLocalOriginHost(localPath)
  return undefined
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

export async function dispatchRpc(
  runtime: SuperAgentRuntime,
  endpoint: SuperAgentEndpoint,
  payload: unknown,
): Promise<unknown> {
  const body = isRecord(payload) ? payload : {}
  switch (endpoint) {
    case 'snapshot':
      return await runtime.snapshotAsync()

    case 'submit': {
      const text = typeof body.text === 'string' ? body.text : ''
      const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId ? body.workspaceId : undefined
      const targetSessionId = typeof body.targetSessionId === 'string' && body.targetSessionId ? body.targetSessionId : undefined
      const targetTrackId = typeof body.targetTrackId === 'string' && body.targetTrackId.trim() ? body.targetTrackId.trim() : undefined
      const targetTicketId = typeof body.targetTicketId === 'string' && body.targetTicketId.trim() ? body.targetTicketId.trim() : undefined
      const contextTicketId = typeof body.contextTicketId === 'string' && body.contextTicketId.trim() ? body.contextTicketId.trim() : undefined
      const targetSpec = typeof body.targetSpec === 'string' && body.targetSpec ? body.targetSpec : undefined
      const targetRepos = Array.isArray(body.targetRepos) ? body.targetRepos.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : undefined
      const issuePolicy: IssuePolicy | undefined = (body.issuePolicy === 'auto' || body.issuePolicy === 'force_new' || body.issuePolicy === 'issue_only') ? body.issuePolicy : undefined
      const projectSlug = typeof body.projectSlug === 'string' && body.projectSlug.trim() ? body.projectSlug.trim() : undefined
      const issueTitle = typeof body.issueTitle === 'string' && body.issueTitle.trim() ? body.issueTitle.trim() : undefined
      const issueLabels = Array.isArray(body.issueLabels) ? body.issueLabels.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : undefined
      const forceOrchestrator = typeof body.forceOrchestrator === 'boolean' ? body.forceOrchestrator : undefined
      const mode = body.mode === 'wayfinder' ? 'wayfinder' : 'fast'
      const attachments = await runtime.savePromptImages(body.images)
      const requestedSkills = Array.isArray(body.requestedSkills)
        ? body.requestedSkills.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined
      const card = await runtime.submitRequest({ text, workspaceId, targetSessionId, targetTrackId, ...(targetTicketId ? { targetTicketId } : {}), ...(contextTicketId ? { contextTicketId } : {}), targetSpec, targetRepos, issuePolicy, projectSlug, issueTitle, issueLabels, forceOrchestrator, mode, attachments, requestedSkills })
      return { card, snapshot: await runtime.snapshotAsync() }
    }

    case 'request/confirm-repo': {
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const targets = Array.isArray(body.targets) ? body.targets.filter((s): s is string => typeof s === 'string' && s.trim().length > 0) : []
      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined
      const images = await runtime.savePromptImages(body.images)
      const res = await runtime.confirmRepoForRequest({ requestId, targets, ...(note ? { note } : {}), ...(images.length > 0 ? { images } : {}) })
      if (!res.ok) throw new Error(String(res.error ?? 'confirm-repo failed'))
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'request/cancel': {
      const requestId = typeof body.requestId === 'string' ? body.requestId.trim() : ''
      if (!requestId) throw new Error('requestId is required')
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
      const request = await runtime.cancelRequest(requestId, reason)
      if (!request) throw new Error(`Request ${requestId} not found`)
      return { request, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/finish': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
      if (!sessionId) throw new Error('sessionId is required')
      const session = await runtime.finishSession(sessionId)
      if (!session) throw new Error(`Session ${sessionId} not found`)
      return { session, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/approve': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      const session = runtime.approveSession(sessionId)
      return { session, snapshot: await runtime.snapshotAsync() }
    }

    case 'completions/mark-read': {
      const count = runtime.markCompletionsRead()
      return { count, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/test': {
      const result = await runtime.testGitLabConnection()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'decision/key/set': {
      const provider = isDecisionProviderId(body.provider) ? body.provider : runtime.getSettings().decisionProvider
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
      const status = runtime.setDecisionApiKey(provider, apiKey)
      return { status, snapshot: await runtime.snapshotAsync() }
    }

    case 'decision/test': {
      const result = await runtime.testDecisionConnection()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/glab/status': {
      const status = await runtime.getGlabStatus()
      return { status, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/glab/install': {
      const syncLogin = body.syncLogin === true
      const result = await runtime.installGlabCli(syncLogin)
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/token/set': {
      const token = typeof body.token === 'string' ? body.token : ''
      const status = runtime.setGitLabToken(token)
      return { status, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/repo/upsert': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const localPath = typeof body.localPath === 'string' ? body.localPath.trim() : ''
      if (!repo) throw new Error('repo is required')
      const settings = runtime.getSettings()
      const hosts = { gitlabHost: settings.gitlabHost, githubHost: settings.githubHost }
      const cls = classifyRemoteHost(await resolveBodyOriginHost(body, localPath), hosts)
      if (cls === 'github') {
        const ghExisting = runtime.store.data.githubRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
        const ghAliases = Array.isArray(body.aliases)
          ? body.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : (ghExisting?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
        const ghMonitor: GitHubRepoMonitor = {
          provider: 'github',
          repo,
          localPath: localPath || ghExisting?.localPath || '',
          branch: (typeof body.branch === 'string' && body.branch.trim()) ? body.branch.trim() : (ghExisting?.branch ?? 'main'),
          enabled: typeof body.enabled === 'boolean' ? body.enabled : (ghExisting?.enabled ?? true),
          status: ghExisting?.status ?? 'healthy',
          ...(ghExisting?.statusNote ? { statusNote: ghExisting.statusNote } : {}),
          ...(ghExisting?.lastPollAt ? { lastPollAt: ghExisting.lastPollAt } : {}),
          ...(ghExisting?.cursorIso ? { cursorIso: ghExisting.cursorIso } : {}),
          arrived24h: ghExisting?.arrived24h ?? 0,
          filtered24h: ghExisting?.filtered24h ?? 0,
          ...(typeof body.labelOverride === 'string'
            ? { labelOverride: body.labelOverride.trim() }
            : (ghExisting?.labelOverride ? { labelOverride: ghExisting.labelOverride } : {})),
          aliases: ghAliases,
        }
        runtime.store.upsertGitHubRepo(ghMonitor)
        return { repo: ghMonitor, provider: 'github', routed: true, snapshot: await runtime.snapshotAsync() }
      }
      const existing = runtime.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
      const aliases = Array.isArray(body.aliases)
        ? body.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : (existing?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
      const monitor: GitLabRepoMonitor = {
        provider: 'gitlab',
        repo,
        localPath: localPath || existing?.localPath || '',
        branch: (typeof body.branch === 'string' && body.branch.trim()) ? body.branch.trim() : (existing?.branch ?? 'main'),
        enabled: typeof body.enabled === 'boolean' ? body.enabled : (existing?.enabled ?? true),
        status: existing?.status ?? 'healthy',
        ...(existing?.statusNote ? { statusNote: existing.statusNote } : {}),
        ...(existing?.lastPollAt ? { lastPollAt: existing.lastPollAt } : {}),
        ...(existing?.cursorIso ? { cursorIso: existing.cursorIso } : {}),
        arrived24h: existing?.arrived24h ?? 0,
        filtered24h: existing?.filtered24h ?? 0,
        ...(typeof body.labelOverride === 'string' ? { labelOverride: body.labelOverride.trim() } : (existing?.labelOverride ? { labelOverride: existing.labelOverride } : {})),
        aliases,
      }
      runtime.store.upsertGitLabRepo(monitor)
      return { repo: monitor, provider: 'gitlab', snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/repo/upsert-batch': {
      const items = Array.isArray(body.repos) ? body.repos : []
      let count = 0
      let gitlabCount = 0
      let githubCount = 0
      const settings = runtime.getSettings()
      const hosts = { gitlabHost: settings.gitlabHost, githubHost: settings.githubHost }
      for (const raw of items) {
        if (!isRecord(raw)) continue
        const repo = typeof raw.repo === 'string' ? raw.repo.trim() : ''
        if (!repo) continue
        const localPath = typeof raw.localPath === 'string' ? raw.localPath.trim() : ''
        const cls = classifyRemoteHost(await resolveBodyOriginHost(raw, localPath), hosts)
        if (cls === 'github') {
          const ghExisting = runtime.store.data.githubRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
          const ghAliases = Array.isArray(raw.aliases)
            ? raw.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
            : (ghExisting?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
          const ghMonitor: GitHubRepoMonitor = {
            provider: 'github',
            repo,
            localPath: localPath || ghExisting?.localPath || '',
            branch: (typeof raw.branch === 'string' && raw.branch.trim()) ? raw.branch.trim() : (ghExisting?.branch ?? 'main'),
            enabled: typeof raw.enabled === 'boolean' ? raw.enabled : (ghExisting?.enabled ?? true),
            status: ghExisting?.status ?? 'healthy',
            ...(ghExisting?.statusNote ? { statusNote: ghExisting.statusNote } : {}),
            ...(ghExisting?.lastPollAt ? { lastPollAt: ghExisting.lastPollAt } : {}),
            ...(ghExisting?.cursorIso ? { cursorIso: ghExisting.cursorIso } : {}),
            arrived24h: ghExisting?.arrived24h ?? 0,
            filtered24h: ghExisting?.filtered24h ?? 0,
            ...(typeof raw.labelOverride === 'string' && raw.labelOverride.trim()
              ? { labelOverride: raw.labelOverride.trim() }
              : (ghExisting?.labelOverride ? { labelOverride: ghExisting.labelOverride } : {})),
            aliases: ghAliases,
          }
          runtime.store.upsertGitHubRepo(ghMonitor)
          githubCount++
          count++
          continue
        }
        const existing = runtime.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
        const aliases = Array.isArray(raw.aliases)
          ? raw.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : (existing?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
        const monitor: GitLabRepoMonitor = {
          provider: 'gitlab',
          repo,
          localPath: localPath || existing?.localPath || '',
          branch: (typeof raw.branch === 'string' && raw.branch.trim()) ? raw.branch.trim() : (existing?.branch ?? 'main'),
          enabled: typeof raw.enabled === 'boolean' ? raw.enabled : (existing?.enabled ?? true),
          status: existing?.status ?? 'healthy',
          ...(existing?.statusNote ? { statusNote: existing.statusNote } : {}),
          ...(existing?.lastPollAt ? { lastPollAt: existing.lastPollAt } : {}),
          ...(existing?.cursorIso ? { cursorIso: existing.cursorIso } : {}),
          arrived24h: existing?.arrived24h ?? 0,
          filtered24h: existing?.filtered24h ?? 0,
          ...(typeof raw.labelOverride === 'string' && raw.labelOverride.trim()
            ? { labelOverride: raw.labelOverride.trim() }
            : (existing?.labelOverride ? { labelOverride: existing.labelOverride } : {})),
          aliases,
        }
        runtime.store.upsertGitLabRepo(monitor)
        gitlabCount++
        count++
      }
      return { count, gitlabCount, githubCount, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/repo/toggle': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const existing = runtime.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
      if (!existing) throw new Error(`GitLab repo ${repo} not found`)
      existing.enabled = typeof body.enabled === 'boolean' ? body.enabled : !existing.enabled
      runtime.store.upsertGitLabRepo(existing)
      return { repo: existing, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/repo/remove': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      runtime.store.removeGitLabRepo(repo)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/repo/discover': {
      const discovered = await runtime.discoverGitLabRepos()
      return { discovered, snapshot: await runtime.snapshotAsync() }
    }

    case 'gitlab/projects/search': {
      const query = typeof body.query === 'string' ? body.query : ''
      return await runtime.searchGitLabRemoteProjects(query)
    }

    case 'gitlab/local/search': {
      const query = typeof body.query === 'string' ? body.query : ''
      const dirs = await runtime.searchLocalRepoDirs(query, 80, 'gitlab')
      return { dirs }
    }

    case 'gitlab/repo/clone': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const targetDir = typeof body.targetDir === 'string' && body.targetDir.trim() ? body.targetDir.trim() : undefined
      const cloneUrl = typeof body.cloneUrl === 'string' && body.cloneUrl.trim() ? body.cloneUrl.trim() : undefined
      if (!repo) throw new Error('repo is required')
      const result = await runtime.cloneGitLabRepoLocal({ repo, targetDir, cloneUrl })
      return { result }
    }

    case 'gitlab/poll': {
      const repo = typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined
      const result = await runtime.pollGitLabNow(repo)
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/test': {
      const result = await runtime.testGitHubConnection()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/token/set': {
      const token = typeof body.token === 'string' ? body.token : ''
      const status = runtime.setGitHubToken(token)
      return { status, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/repo/upsert': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const localPath = typeof body.localPath === 'string' ? body.localPath.trim() : ''
      if (!repo) throw new Error('repo is required')
      const settings = runtime.getSettings()
      const hosts = { gitlabHost: settings.gitlabHost, githubHost: settings.githubHost }
      const cls = classifyRemoteHost(await resolveBodyOriginHost(body, localPath), hosts)
      if (cls === 'gitlab') {
        const glExisting = runtime.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
        const glAliases = Array.isArray(body.aliases)
          ? body.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
          : (glExisting?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
        const glMonitor: GitLabRepoMonitor = {
          provider: 'gitlab',
          repo,
          localPath: localPath || glExisting?.localPath || '',
          branch: (typeof body.branch === 'string' && body.branch.trim()) ? body.branch.trim() : (glExisting?.branch ?? 'main'),
          enabled: typeof body.enabled === 'boolean' ? body.enabled : (glExisting?.enabled ?? true),
          status: glExisting?.status ?? 'healthy',
          ...(glExisting?.statusNote ? { statusNote: glExisting.statusNote } : {}),
          ...(glExisting?.lastPollAt ? { lastPollAt: glExisting.lastPollAt } : {}),
          ...(glExisting?.cursorIso ? { cursorIso: glExisting.cursorIso } : {}),
          arrived24h: glExisting?.arrived24h ?? 0,
          filtered24h: glExisting?.filtered24h ?? 0,
          ...(typeof body.labelOverride === 'string'
            ? { labelOverride: body.labelOverride.trim() }
            : (glExisting?.labelOverride ? { labelOverride: glExisting.labelOverride } : {})),
          aliases: glAliases,
        }
        runtime.store.upsertGitLabRepo(glMonitor)
        return { repo: glMonitor, provider: 'gitlab', routed: true, snapshot: await runtime.snapshotAsync() }
      }
      const existing = runtime.store.data.githubRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
      const aliases = Array.isArray(body.aliases)
        ? body.aliases.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : (existing?.aliases ?? repo.split(/[/_-]+/).filter(Boolean))
      const monitor: GitHubRepoMonitor = {
        provider: 'github',
        repo,
        localPath: localPath || existing?.localPath || '',
        branch: (typeof body.branch === 'string' && body.branch.trim()) ? body.branch.trim() : (existing?.branch ?? 'main'),
        enabled: typeof body.enabled === 'boolean' ? body.enabled : (existing?.enabled ?? true),
        status: existing?.status ?? 'healthy',
        ...(existing?.statusNote ? { statusNote: existing.statusNote } : {}),
        ...(existing?.lastPollAt ? { lastPollAt: existing.lastPollAt } : {}),
        ...(existing?.cursorIso ? { cursorIso: existing.cursorIso } : {}),
        arrived24h: existing?.arrived24h ?? 0,
        filtered24h: existing?.filtered24h ?? 0,
        ...(typeof body.labelOverride === 'string'
          ? { labelOverride: body.labelOverride.trim() }
          : (existing?.labelOverride ? { labelOverride: existing.labelOverride } : {})),
        aliases,
      }
      runtime.store.upsertGitHubRepo(monitor)
      return { repo: monitor, provider: 'github', snapshot: await runtime.snapshotAsync() }
    }

    case 'github/repo/toggle': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const existing = runtime.store.data.githubRepos.find(r => r.repo.toLowerCase() === repo.toLowerCase())
      if (!existing) throw new Error(`GitHub repo ${repo} not found`)
      existing.enabled = typeof body.enabled === 'boolean' ? body.enabled : !existing.enabled
      runtime.store.upsertGitHubRepo(existing)
      return { repo: existing, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/repo/remove': {
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      runtime.store.removeGitHubRepo(repo)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/repo/discover': {
      const discovered = await runtime.discoverGitHubRepos()
      return { discovered, snapshot: await runtime.snapshotAsync() }
    }

    case 'github/repos/search': {
      const query = typeof body.query === 'string' ? body.query : ''
      return await runtime.searchGitHubRemoteRepos(query)
    }

    case 'github/poll': {
      const repo = typeof body.repo === 'string' && body.repo.trim() ? body.repo.trim() : undefined
      const result = await runtime.pollGitHubNow(repo)
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'skills/list': {
      const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? body.cwd.trim() : undefined
      return await runtime.listSkills(cwd)
    }

    case 'track/read': {
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : ''
      if (!trackId) throw new Error('trackId is required')
      const res = runtime.readTrack(trackId)
      if (!res) throw new Error(`Track ${trackId} not found`)
      return res
    }

    case 'track/report': {
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : ''
      const regenerate = body.regenerate === true
      if (!trackId) throw new Error('trackId is required')
      const res = await runtime.getTrackReport(trackId, regenerate)
      if (!res) throw new Error(`Track ${trackId} not found`)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'track/ask': {
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : ''
      const question = typeof body.question === 'string' ? body.question.trim() : ''
      const mode = body.mode === 'ask_only' || body.mode === 'dispatch' ? body.mode : 'auto'
      if (!trackId || !question) throw new Error('trackId and question are required')
      const res = await runtime.askTrack(trackId, question, { mode })
      if (!res) throw new Error(`Track ${trackId} not found`)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/reply': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      const text = typeof body.text === 'string' ? body.text.trim() : ''
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
      if (!ticketId || !text) throw new Error('ticketId and text are required')
      const res = await runtime.replyTicket({ ticketId, text, by: 'user', ...(sessionId ? { sessionId } : {}) })
      if (!res.ok && res.error) throw new Error(res.error)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/enable-execution': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      if (!ticketId) throw new Error('ticketId is required')
      const repos = Array.isArray(body.repos)
        ? body.repos.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined
      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined
      const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : undefined
      const notifyLead = typeof body.notifyLead === 'boolean' ? body.notifyLead : true
      const res = await runtime.enableTicketExecution({
        ticketId,
        by: 'user',
        ...(reason ? { reason } : {}),
        ...(repos ? { repos } : {}),
        ...(note ? { note } : {}),
        notifyLead,
      })
      if (!res.ok && res.error) throw new Error(res.error)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/spawn-session': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      const repo = typeof body.repo === 'string' ? body.repo.trim() : ''
      const title = typeof body.title === 'string' ? body.title.trim() : ''
      const mandate = typeof body.mandate === 'string' ? body.mandate.trim() : ''
      const workspaceId = typeof body.workspaceId === 'string' && body.workspaceId.trim() ? body.workspaceId.trim() : undefined
      const parentSessionId = typeof body.parentSessionId === 'string' && body.parentSessionId.trim() ? body.parentSessionId.trim() : undefined
      if (!ticketId || !repo || !title || !mandate) {
        throw new Error('ticketId, repo, title and mandate are required')
      }
      const res = await runtime.spawnTicketWorkerSession({
        ticketId,
        repo,
        title,
        mandate,
        ...(workspaceId ? { workspaceId } : {}),
        ...(parentSessionId ? { parentSessionId } : {}),
      })
      if (!res.ok && res.error) throw new Error(res.error)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'request/retry': {
      const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined
      const result = await runtime.retryFailedRequests(requestId)
      return { ok: result.ok, result, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/retry-fresh': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined
      if (!ticketId) throw new Error('ticketId is required')
      const res = await runtime.retryTicketFresh(ticketId, note)
      if (!res.ok && res.error) throw new Error(res.error)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/merge-request': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      if (!ticketId) throw new Error('ticketId is required')
      const res = await runtime.processMergeAuthorization(ticketId)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/merge-authorize': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      if (!ticketId) throw new Error('ticketId is required')
      const ticket = runtime.store.getTicket(ticketId)
      if (!ticket) throw new Error(`Ticket ${ticketId} not found`)
      const scope = body.scope === 'merge_and_release' || body.release === true ? 'merge_and_release' : 'merge'
      // Reason text: prefer `quote`, fall back to the legacy `text` field, then the default.
      const rawQuote = typeof body.quote === 'string' && body.quote.trim()
        ? body.quote.trim()
        : (typeof body.text === 'string' && body.text.trim() ? body.text.trim() : '')
      const quote = rawQuote || (scope === 'merge_and_release' ? '合并并发版' : '合并')
      // Snapshot fresh head shas before the grant is persisted. If the provider read fails
      // the PR keeps its (possibly undefined) head and processMergeAuthorization refuses it.
      try { await runtime.refreshOwnPrHeadShas(ticket) } catch { /* fail-closed at merge time */ }
      grantMergeAuthorization(ticket, {
        grantedBy: 'user',
        quote,
        scope,
        ...(body.releaseOnly === true ? { releaseOnly: true } : {}),
        ...(Array.isArray(body.targetPrs) ? {
          targetPrs: body.targetPrs.flatMap(p => isRecord(p) && typeof p.repo === 'string' && typeof p.number === 'number' ? [{ repo: p.repo, number: p.number }] : []),
        } : {}),
      })
      runtime.store.upsertTicket(ticket)
      const res = await runtime.processMergeAuthorization(ticketId)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'ticket/report': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId : undefined
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : undefined
      const state = typeof body.state === 'string' ? body.state : 'progress'
      const summary = typeof body.summary === 'string' ? body.summary : ''
      if ((!ticketId && !sessionId) || !summary) throw new Error('ticketId or sessionId plus summary is required')
      const res = await runtime.reportTicketProgress({
        ...(ticketId ? { ticketId } : {}),
        ...(sessionId ? { sessionId } : {}),
        state: state as import('./types.ts').ReportState,
        summary,
        ...(Array.isArray(body.prs) ? { prs: body.prs as Array<{ repo?: string; number?: number; url?: string }> } : {}),
      })
      if (!res.ok) throw new Error(res.error ?? 'report failed')
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'remote-queue/promote': {
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : ''
      if (!ticketId) throw new Error('ticketId is required')
      const ok = await runtime.promoteRemoteTicket(ticketId)
      return { ok, snapshot: await runtime.snapshotAsync() }
    }

    case 'remote-queue/release-filtered': {
      const entryId = typeof body.entryId === 'string' ? body.entryId.trim() : ''
      if (!entryId) throw new Error('entryId is required')
      const res = await runtime.releaseFilteredRemoteTicket(entryId)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'remote-queue/clear-filtered': {
      runtime.store.data.githubFiltered = runtime.store.data.githubFiltered.filter(f => !/remote_queue_full/.test(f.reason))
      runtime.store.data.gitlabFiltered = runtime.store.data.gitlabFiltered.filter(f => !/remote_queue_full/.test(f.reason))
      runtime.store.save()
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'issue/reply': {
      const text = typeof body.text === 'string' ? body.text : ''
      const trackId = typeof body.trackId === 'string' && body.trackId.trim() ? body.trackId.trim() : undefined
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
      const images = await runtime.savePromptImages(body.images)
      if (!text.trim() && images.length === 0) throw new Error('text is required')
      const res = await runtime.replyInIssue({
        ...(trackId ? { trackId } : {}),
        ...(sessionId ? { sessionId } : {}),
        text,
        ...(images.length > 0 ? { images } : {}),
      })
      if (!res.ok) throw new Error(res.error || 'issue/reply failed')
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'track/finish': {
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : ''
      if (!trackId) throw new Error('trackId is required')
      const track = await runtime.finishTrack(trackId)
      if (!track) throw new Error(`Track ${trackId} not found`)
      return { track, snapshot: await runtime.snapshotAsync() }
    }

    case 'track/cancel': {
      const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : ''
      if (!trackId) throw new Error('trackId is required')
      const track = await runtime.cancelTrack(trackId)
      if (!track) throw new Error(`Track ${trackId} not found`)
      return { track, snapshot: await runtime.snapshotAsync() }
    }

    case 'request/disambiguate': {
      const requestId = typeof body.requestId === 'string' ? body.requestId : ''
      const choice = body.choice === 'new' ? 'new' : 'attach'
      const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : undefined
      const res = await runtime.disambiguateRequest({ requestId, choice, sessionId })
      if (!res.ok) throw new Error(String(res.error ?? 'disambiguate failed'))
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'question/answer': {
      const questionId = typeof body.questionId === 'string' ? body.questionId : ''
      const rawAnswers = Array.isArray(body.answers) ? body.answers : []
      const answer: QuestionAnswerPayload = {
        answers: rawAnswers.flatMap(a => {
          if (!isRecord(a) || typeof a.id !== 'string') return []
          const selected = Array.isArray(a.selected) ? a.selected.filter((s): s is string => typeof s === 'string') : []
          const custom = typeof a.custom === 'string' ? a.custom : undefined
          return [{ id: a.id, selected, ...(custom ? { custom } : {}) }]
        }),
      }
      const res = await runtime.questions.answer(questionId, answer, 'dashboard')
      if (!res.ok) throw new Error(res.error)
      return { question: res.question, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/steer': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      if (!sessionId) throw new Error('sessionId and message or images are required')
      const images = await runtime.savePromptImages(body.images)
      if (!message && images.length === 0) throw new Error('sessionId and message or images are required')
      const requestedSkills = Array.isArray(body.requestedSkills)
        ? body.requestedSkills.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
        : []
      const steerText = `${message || '请查看并处理这些图片。'}${formatSkillRequirementHint(requestedSkills)}`
      await runtime.steerSession(sessionId, steerText, images)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/stop': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      await runtime.stopSession(sessionId)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/report': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      const res = await runtime.getSessionReport(sessionId)
      if (!res) throw new Error(`Session ${sessionId} not found`)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/ask': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
      const question = typeof body.question === 'string' ? body.question.trim() : ''
      const mode = body.mode === 'ask_only' || body.mode === 'dispatch' ? body.mode : 'auto'
      if (!sessionId || !question) throw new Error('sessionId and question are required')
      const res = await runtime.askSession(sessionId, question, { mode })
      if (!res) throw new Error(`Session ${sessionId} not found`)
      return { ...res, snapshot: await runtime.snapshotAsync() }
    }

    case 'session/proof-file': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const filePath = typeof body.filePath === 'string' ? body.filePath : ''
      if (!sessionId || !filePath) throw new Error('sessionId and filePath are required')
      return await runtime.readSessionProofFile(sessionId, filePath)
    }

    case 'artifact/read': {
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
      if (!filePath) throw new Error('filePath is required')
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
      const trackId = typeof body.trackId === 'string' && body.trackId.trim() ? body.trackId.trim() : undefined
      const ticketId = typeof body.ticketId === 'string' && body.ticketId.trim() ? body.ticketId.trim() : undefined
      const baseDir = typeof body.baseDir === 'string' && body.baseDir.trim() ? body.baseDir.trim() : undefined
      return await runtime.readReportArtifact({ filePath, sessionId, trackId, ticketId, baseDir })
    }

    case 'artifact/open-external': {
      const filePath = typeof body.filePath === 'string' ? body.filePath.trim() : ''
      if (!filePath) throw new Error('filePath is required')
      const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined
      const trackId = typeof body.trackId === 'string' && body.trackId.trim() ? body.trackId.trim() : undefined
      const ticketId = typeof body.ticketId === 'string' && body.ticketId.trim() ? body.ticketId.trim() : undefined
      const baseDir = typeof body.baseDir === 'string' && body.baseDir.trim() ? body.baseDir.trim() : undefined
      return await runtime.openReportArtifactExternal({ filePath, sessionId, trackId, ticketId, baseDir })
    }

    case 'session/request-proof': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : undefined
      if (!sessionId) throw new Error('sessionId is required')
      const session = await runtime.requestSessionProof(sessionId, note)
      if (!session) throw new Error(`Session ${sessionId} not found`)
      return { session, snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/inspect': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      if (!sessionId) throw new Error('sessionId is required')
      const worktree = await runtime.inspectSessionWorktree(sessionId)
      return { worktree, snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/cleanup': {
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
      const force = body.force === true
      if (!sessionId) throw new Error('sessionId is required')
      const worktree = await runtime.cleanupSessionWorktree(sessionId, force)
      return { worktree, snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/gc': {
      const result = await runtime.runWorktreeGc()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/upsert': {
      const cwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
      if (!cwd) throw new Error('cwd is required')
      const now = Date.now()
      const existingId = typeof body.id === 'string' && body.id ? body.id : undefined
      const existing = existingId ? runtime.store.getWorkspace(existingId) : runtime.store.getWorkspaceByCwd(cwd)
      const rawCombo = typeof body.orchestratorCombo === 'string' ? body.orchestratorCombo.trim() : undefined
      const orchestratorCombo = rawCombo === undefined
        ? (existing?.orchestratorCombo ? normalizeOrchestratorCombo(existing.orchestratorCombo) : '')
        : (rawCombo === '' ? '' : normalizeOrchestratorCombo(rawCombo))
      const ws: WorkspaceConfig = {
        id: existing?.id ?? existingId ?? `ws_${randomUUID().slice(0, 8)}`,
        name: (typeof body.name === 'string' && body.name.trim()) ? body.name.trim() : (cwd.split('/').filter(Boolean).pop() ?? 'workspace'),
        cwd,
        description: typeof body.description === 'string' ? body.description.trim() : (existing?.description ?? ''),
        tags: Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === 'string') : (existing?.tags ?? []),
        defaultOrchestrator: typeof body.defaultOrchestrator === 'boolean' ? body.defaultOrchestrator : (existing?.defaultOrchestrator ?? runtime.getSettings().defaultWorkerOrchestrator),
        orchestratorCombo,
        maxConcurrency: typeof body.maxConcurrency === 'number' && Number.isFinite(body.maxConcurrency) && body.maxConcurrency >= 1
          ? Math.min(64, Math.floor(body.maxConcurrency))
          : (existing?.maxConcurrency ?? DEFAULT_WORKSPACE_CONCURRENCY),
        worktreeIsolation: typeof body.worktreeIsolation === 'boolean'
          ? body.worktreeIsolation
          : (existing?.worktreeIsolation ?? runtime.getSettings().defaultWorktreeIsolation),
        paused: typeof body.paused === 'boolean' ? body.paused : (existing?.paused ?? false),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      }
      runtime.store.upsertWorkspace(ws)
      await runtime.drainQueuedSessions()
      return { workspace: ws, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/remove': {
      const id = typeof body.id === 'string' ? body.id : ''
      runtime.store.removeWorkspace(id)
      return { ok: true, snapshot: await runtime.snapshotAsync() }
    }

    case 'workspace/import': {
      const imported = await runtime.importDshWorkspaces()
      return { imported, snapshot: await runtime.snapshotAsync() }
    }

    case 'runtime/halt': {
      const result = await runtime.haltAllWork()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'runtime/resume': {
      const result = await runtime.resumeAllWork()
      return { result, snapshot: await runtime.snapshotAsync() }
    }

    case 'config/update': {
      if (typeof body.paused === 'boolean') {
        runtime.store.data.runtime.paused = body.paused
        runtime.store.data.runtime.routerState = body.paused ? 'paused' : 'idle'
        runtime.store.save()
      }
      const patch: Partial<SuperAgentSettings> = {}
      const keys: Array<keyof SuperAgentSettings> = [
        'maxConcurrentWorkers',
        'maxConcurrentRemoteTickets',
        'maxRemoteIntakeQueue',
        'maxRemoteTicketStartsPerHour',
        'maxConcurrentSessionsPerTicket',
        'maxQueuedSessionsPerTicket',
        'defaultWorkerOrchestrator',
        'defaultOrchestratorCombo',
        'defaultWorktreeIsolation',
        'worktreeRoot',
        'worktreeRetentionDays',
        'worktreeMaxCount',
        'routerProvider',
        'routerModel',
        'routerEffort',
        'routerRotateTurns',
        'routerRotateTokens',
        'workerProvider',
        'workerModel',
        'workerEffort',
        'questionPolicy',
        'routerTriageTimeoutMs',
        'decisionEnabled',
        'decisionBackend',
        'decisionSystemOneProvider',
        'decisionProvider',
        'decisionBaseUrl',
        'decisionProtocol',
        'decisionModel',
        'decisionEffort',
        'decisionTimeoutMs',
        'decisionSiteIntakeTriage',
        'decisionSiteQuestionTriage',
        'decisionSiteSessionMatcher',
        'decisionSiteDeliveryGate',
        'decisionConfidenceThreshold',
        'decisionMarginThreshold',
        'telemetryEnabled',
        'telemetryRetentionDays',
        'gitlabEnabled',
        'gitlabHost',
        'gitlabAuthMode',
        'gitlabUsername',
        'gitlabAllowInsecureTls',
        'gitlabPollIntervalSec',
        'gitlabPollConcurrency',
        'gitlabWatchIssueCreate',
        'gitlabWatchIssueComment',
        'gitlabRequireLabelOrMention',
        'gitlabAllowedAccounts',
        'gitlabIssueLabels',
        'gitlabTrustedLabels',
        'gitlabGroupScope',
        'githubEnabled',
        'githubHost',
        'githubUsername',
        'githubScope',
        'githubAllowInsecureTls',
        'githubPollIntervalSec',
        'githubPollConcurrency',
        'githubWatchIssueCreate',
        'githubWatchIssueComment',
        'githubWatchPrCreate',
        'githubRequireLabelOrMention',
        'githubAllowedAccounts',
        'githubIssueLabels',
        'githubTrustedLabels',
        'githubPrLabel',
        'newProjectRoot',
        'scratchRoot',
        'tracksDir',
        'scratchRetentionDays',
        'prepareCommand',
        'notifyScope',
        'notifyDesktop',
        'notifyGitlabComment',
        'notifyGitHubComment',
        'notifyFeishuPush',
        'routerContextAwareAttach',
        'syncLocalTicketsToRemoteIssue',
        'syncDecisionRequestsToRemote',
        'autoCloseRemoteIssueOnComplete',
      ]
      for (const k of keys) {
        if (k in body && body[k] !== undefined) {
          ;(patch as Record<string, unknown>)[k] = body[k]
        }
      }
      if (patch.decisionProvider !== undefined && isDecisionProviderId(patch.decisionProvider) && patch.decisionProtocol === undefined) {
        patch.decisionProtocol = DECISION_PROVIDER_PRESETS[patch.decisionProvider].protocol
      }
      const createWorktreeRoot = body.createWorktreeRoot === true
      if ('worktreeRoot' in patch) {
        const check = inspectWorktreeRoot(String(patch.worktreeRoot ?? ''))
        if (!check.ok) {
          throw new Error(check.error || 'Worktree 目录不可用')
        }
        if (check.needsCreate && !createWorktreeRoot) {
          return {
            requiresWorktreeRootConfirmation: true,
            resolvedWorktreeRoot: check.path,
            settings: runtime.getSettings(),
            snapshot: await runtime.snapshotAsync(),
          }
        }
        patch.worktreeRoot = check.needsCreate ? createWorktreeRootDir(check.path) : check.path
      }
      const settings = runtime.updateSettings(patch)
      if (typeof body.decisionApiKey === 'string' && body.decisionApiKey.trim()) {
        runtime.setDecisionApiKey(settings.decisionProvider, body.decisionApiKey)
      }
      if (patch.routerProvider !== undefined || patch.routerModel !== undefined || patch.routerEffort !== undefined) {
        await runtime.applyRouterModel()
      }
      if (patch.maxConcurrentWorkers !== undefined || patch.maxConcurrentSessionsPerTicket !== undefined || body.paused === false) {
        await runtime.drainQueuedSessions()
      }
      return { settings: runtime.getSettings(), snapshot: await runtime.snapshotAsync() }
    }

    case 'worktree/validate':
      return inspectWorktreeRoot(typeof body.path === 'string' ? body.path : '')

    case 'metrics': {
      const windowDays = typeof body.windowDays === 'number' ? Math.max(1, Math.min(90, body.windowDays)) : 7
      return runtime.telemetry.computeMetrics(windowDays, runtime.store.data.workspaces)
    }

    case 'metrics/export': {
      const windowDays = typeof body.windowDays === 'number' ? Math.max(1, Math.min(90, body.windowDays)) : 7
      const format = body.format === 'csv' ? 'csv' : 'jsonl'
      return {
        format,
        filename: `superagent-telemetry-${windowDays}d.${format}`,
        content: runtime.telemetry.exportEvents(windowDays, format),
      }
    }
  }
}

export function registerPanelRpc(ctx: Context, runtime: SuperAgentRuntime): void {
  const conn = ctx.get('connection') as {
    fetch?: {
      register(route: {
        path: string
        methods: readonly string[]
        requestBody: 'buffered'
        fetch(request: Request): Promise<Response>
      }): void
    }
  } | undefined
  if (!conn?.fetch?.register) return

  for (const endpoint of API_ENDPOINTS) {
    conn.fetch.register({
      path: `${API_PREFIX}/${endpoint}`,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request): Promise<Response> {
        let envelope: ClientEnvelope
        try {
          const parsed = (await request.json()) as Partial<ClientEnvelope>
          if (parsed.type !== 'client-request' || typeof parsed.rpcId !== 'string') {
            return jsonResponse({
              type: 'server-response',
              rpcId: typeof parsed.rpcId === 'string' ? parsed.rpcId : 'unknown',
              result: { ok: false, error: { code: 'BAD_ENVELOPE', message: 'Invalid client-request envelope' } },
            }, 400)
          }
          envelope = {
            type: 'client-request',
            rpcId: parsed.rpcId,
            method: typeof parsed.method === 'string' ? parsed.method : endpoint,
            payload: parsed.payload,
          }
        } catch (err) {
          return jsonResponse({
            type: 'server-response',
            rpcId: 'unknown',
            result: { ok: false, error: { code: 'INVALID_JSON', message: err instanceof Error ? err.message : String(err) } },
          }, 400)
        }

        try {
          const value = await dispatchRpc(runtime, endpoint, envelope.payload)
          return jsonResponse({
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: true, value },
          })
        } catch (err) {
          return jsonResponse({
            type: 'server-response',
            rpcId: envelope.rpcId,
            result: { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
          })
        }
      },
    })
  }
}
