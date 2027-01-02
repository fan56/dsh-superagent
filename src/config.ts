/**
 * Cordis configuration schema and defaults for `@aiwayds/dsh-superagent`.
 *
 * Notice all Decision-layer switches default to OFF so a fresh install makes
 * zero external calls and stays strictly on the LLM/human path until opted in.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { DecisionProtocol, DecisionProviderId, SuperAgentSettings } from './types.ts'
import { normalizeAccountList } from './tickets.ts'

export const DEFAULT_STATE_DIR = path.join(homedir(), '.dsh', 'superagent')
export const DEFAULT_TRACKS_DIR = path.join(DEFAULT_STATE_DIR, 'tracks')
export const DEFAULT_SCRATCH_ROOT = path.join(DEFAULT_STATE_DIR, 'scratch')
export const DEFAULT_NEW_PROJECT_ROOT = path.join(homedir(), 'workspace', 'projects')
export const DEFAULT_ORCHESTRATOR_PROVIDER = 'dsh-orchestrator'
export const DEFAULT_ORCHESTRATOR_COMBO = 'orchestrator'
export const DEFAULT_WORKSPACE_CONCURRENCY = 10

export type DecisionProviderPreset = {
  id: DecisionProviderId
  label: string
  endpoint: string
  defaultModel: string
  protocol: DecisionProtocol
  keyEnv: string
  credentialRef: string
  keychainService: string
  requiresKey: boolean
}

export const DECISION_PROVIDER_IDS = ['opencode-go', 'typesafe', 'openrouter', 'custom'] as const

export const DECISION_PROVIDER_PRESETS: Readonly<Record<DecisionProviderId, DecisionProviderPreset>> = {
  'opencode-go': {
    id: 'opencode-go',
    label: 'opencode go',
    endpoint: 'https://opencode.ai/inference/go/systemone/v1/systemone',
    defaultModel: 'jev-1.14',
    protocol: 'systemone',
    keyEnv: 'OPENCODE_GO_API_KEY',
    credentialRef: 'OPENCODE_GO_API_KEY',
    keychainService: 'opencode-go',
    requiresKey: true,
  },
  typesafe: {
    id: 'typesafe',
    label: 'TypeSafe',
    endpoint: 'https://api.typesafe.ai/v1/systemone',
    defaultModel: 'jev-1.13.0',
    protocol: 'systemone',
    keyEnv: 'TYPESAFE_API_KEY',
    credentialRef: 'TYPESAFE_API_KEY',
    keychainService: 'typesafe.ai',
    requiresKey: true,
  },
  openrouter: {
    id: 'openrouter',
    label: 'openrouter',
    endpoint: 'https://openrouter.ai/api/alpha/decisions',
    defaultModel: 'typesafe/jev-1.13',
    protocol: 'systemone',
    keyEnv: 'OPENROUTER_API_KEY',
    credentialRef: 'OPENROUTER_API_KEY',
    keychainService: 'openrouter-inference',
    requiresKey: true,
  },
  custom: {
    id: 'custom',
    label: '自定义',
    endpoint: '',
    defaultModel: '',
    protocol: 'openai',
    keyEnv: '',
    credentialRef: '',
    keychainService: '',
    requiresKey: false,
  },
}

export function isDecisionProviderId(value: unknown): value is DecisionProviderId {
  return typeof value === 'string' && (DECISION_PROVIDER_IDS as readonly string[]).includes(value)
}

export function normalizeOrchestratorCombo(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || trimmed === DEFAULT_ORCHESTRATOR_PROVIDER) return DEFAULT_ORCHESTRATOR_COMBO
  return trimmed
}

export function expandHome(input: string): string {
  if (input === '~' || input === '～') return homedir()
  if (input.startsWith('~/') || input.startsWith('～/') || input.startsWith('~\\') || input.startsWith('～\\')) {
    return path.join(homedir(), input.slice(2))
  }
  return input
}

/** Normalize a configured worktree root without touching the filesystem. */
export function resolveWorktreeRoot(raw: string): string {
  let trimmed = String(raw ?? '').trim()
  if (!trimmed) return ''
  if (trimmed.length >= 2 && (
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || (trimmed.startsWith("'") && trimmed.endsWith("'"))
  )) {
    trimmed = trimmed.slice(1, -1).trim()
  }
  if (!trimmed) return ''
  if (trimmed.includes('\0')) {
    throw new Error('路径不能包含空字符')
  }
  const expanded = expandHome(trimmed)
  if (expanded.startsWith('~') || expanded.startsWith('～')) {
    throw new Error(`不支持的目录写法「${raw}」：不支持 ~用户名 形式，请使用 ~/... 或绝对路径`)
  }
  return path.resolve(expanded)
}

export const DEFAULT_SETTINGS: SuperAgentSettings = {
  stateDir: DEFAULT_STATE_DIR,
  maxConcurrentWorkers: 10,
  defaultWorkerOrchestrator: true,
  defaultOrchestratorCombo: DEFAULT_ORCHESTRATOR_COMBO,
  defaultWorktreeIsolation: true,
  worktreeRoot: '',
  worktreeRetentionDays: 14,
  worktreeMaxCount: 200,
  routerProvider: '',
  routerModel: '',
  routerEffort: '',
  routerRotateTurns: 40,
  routerRotateTokens: 60_000,
  workerProvider: '',
  workerModel: '',
  workerEffort: '',
  questionPolicy: 'human_only',
  routerTriageTimeoutMs: 15_000,
  decisionEnabled: false,
  decisionBackend: 'systemone',
  decisionSystemOneProvider: 'native',
  decisionProvider: 'opencode-go',
  decisionBaseUrl: '',
  decisionProtocol: 'systemone',
  decisionModel: '',
  decisionEffort: '',
  decisionTimeoutMs: 3_000,
  decisionSiteIntakeTriage: true,
  decisionSiteQuestionTriage: true,
  decisionSiteSessionMatcher: false,
  decisionSiteDeliveryGate: false,
  decisionConfidenceThreshold: 0.75,
  decisionMarginThreshold: 0.15,
  telemetryEnabled: true,
  telemetryRetentionDays: 30,
  gitlabEnabled: false,
  gitlabHost: '',
  gitlabAuthMode: 'token',
  gitlabUsername: '',
  gitlabAllowInsecureTls: false,
  gitlabPollIntervalSec: 30,
  gitlabPollConcurrency: 5,
  gitlabWatchIssueCreate: true,
  gitlabWatchIssueComment: true,
  gitlabRequireLabelOrMention: false,
  gitlabIssueLabels: 'superagent',
  gitlabTrustedLabels: 'muse',
  gitlabGroupScope: '',
  githubEnabled: false,
  githubHost: 'https://github.com',
  githubUsername: '',
  githubScope: '',
  githubAllowInsecureTls: false,
  githubPollIntervalSec: 30,
  githubPollConcurrency: 5,
  githubWatchIssueCreate: true,
  githubWatchIssueComment: true,
  githubWatchPrCreate: true,
  githubRequireLabelOrMention: false,
  githubIssueLabels: 'superagent',
  githubTrustedLabels: 'muse',
  githubPrLabel: 'superagent',
  newProjectRoot: DEFAULT_NEW_PROJECT_ROOT,
  scratchRoot: DEFAULT_SCRATCH_ROOT,
  tracksDir: DEFAULT_TRACKS_DIR,
  scratchRetentionDays: 7,
  prepareCommand: 'cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"',
  notifyScope: 'with_done',
  notifyDesktop: true,
  notifyGitlabComment: true,
  notifyGitHubComment: true,
  notifyFeishuPush: false,
  maxConcurrentRemoteTickets: 5,
  maxRemoteIntakeQueue: 50,
  maxRemoteTicketStartsPerHour: 30,
  maxConcurrentSessionsPerTicket: 4,
  maxQueuedSessionsPerTicket: 100,
  githubAllowedAccounts: ['muse'],
  gitlabAllowedAccounts: ['muse'],
  routerContextAwareAttach: true,
  syncLocalTicketsToRemoteIssue: false,
  syncDecisionRequestsToRemote: true,
  autoCloseRemoteIssueOnComplete: false,
}

export const Config = z.object({
  stateDir: z.string().default(DEFAULT_STATE_DIR),
  maxConcurrentWorkers: z.number().default(10),
  defaultWorkerOrchestrator: z.boolean().default(true),
  defaultOrchestratorCombo: z.string().default(DEFAULT_ORCHESTRATOR_COMBO),
  defaultWorktreeIsolation: z.boolean().default(true),
  worktreeRoot: z.string().default(''),
  worktreeRetentionDays: z.number().default(14),
  worktreeMaxCount: z.number().default(200),
  routerProvider: z.string().default(''),
  routerModel: z.string().default(''),
  routerEffort: z.string().default(''),
  routerRotateTurns: z.number().default(40),
  routerRotateTokens: z.number().default(60_000),
  workerProvider: z.string().default(''),
  workerModel: z.string().default(''),
  workerEffort: z.string().default(''),
  questionPolicy: z.union(['human_only', 'router_triage', 'router_first']).default('human_only'),
  routerTriageTimeoutMs: z.number().default(15_000),
  decisionEnabled: z.boolean().default(false),
  decisionBackend: z.union(['systemone', 'small-llm']).default('systemone'),
  decisionSystemOneProvider: z.union(['native', 'go']).default('native'),
  decisionProvider: z.union(['opencode-go', 'typesafe', 'openrouter', 'custom']).default('opencode-go'),
  decisionBaseUrl: z.string().default(''),
  decisionProtocol: z.union(['systemone', 'openai']).default('systemone'),
  decisionModel: z.string().default(''),
  decisionEffort: z.string().default(''),
  decisionTimeoutMs: z.number().default(3_000),
  decisionSiteIntakeTriage: z.boolean().default(true),
  decisionSiteQuestionTriage: z.boolean().default(true),
  decisionSiteSessionMatcher: z.boolean().default(false),
  decisionSiteDeliveryGate: z.boolean().default(false),
  decisionConfidenceThreshold: z.number().default(0.75),
  decisionMarginThreshold: z.number().default(0.15),
  telemetryEnabled: z.boolean().default(true),
  telemetryRetentionDays: z.number().default(30),
  gitlabEnabled: z.boolean().default(false),
  gitlabHost: z.string().default(''),
  gitlabAuthMode: z.union(['token', 'glab']).default('token'),
  gitlabUsername: z.string().default(''),
  gitlabAllowInsecureTls: z.boolean().default(false),
  gitlabPollIntervalSec: z.number().default(30),
  gitlabPollConcurrency: z.number().default(5),
  gitlabWatchIssueCreate: z.boolean().default(true),
  gitlabWatchIssueComment: z.boolean().default(true),
  gitlabRequireLabelOrMention: z.boolean().default(false),
  gitlabIssueLabels: z.string().default('superagent'),
  gitlabTrustedLabels: z.string().default('muse'),
  gitlabGroupScope: z.string().default(''),
  githubEnabled: z.boolean().default(false),
  githubHost: z.string().default('https://github.com'),
  githubUsername: z.string().default(''),
  githubScope: z.string().default(''),
  githubAllowInsecureTls: z.boolean().default(false),
  githubPollIntervalSec: z.number().default(30),
  githubPollConcurrency: z.number().default(5),
  githubWatchIssueCreate: z.boolean().default(true),
  githubWatchIssueComment: z.boolean().default(true),
  githubWatchPrCreate: z.boolean().default(true),
  githubRequireLabelOrMention: z.boolean().default(false),
  githubIssueLabels: z.string().default('superagent'),
  githubTrustedLabels: z.string().default('muse'),
  githubPrLabel: z.string().default('superagent'),
  newProjectRoot: z.string().default(DEFAULT_NEW_PROJECT_ROOT),
  scratchRoot: z.string().default(DEFAULT_SCRATCH_ROOT),
  tracksDir: z.string().default(DEFAULT_TRACKS_DIR),
  scratchRetentionDays: z.number().default(7),
  prepareCommand: z.string().default('cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"'),
  notifyScope: z.union(['attention_only', 'with_done', 'mute']).default('with_done'),
  notifyDesktop: z.boolean().default(true),
  notifyGitlabComment: z.boolean().default(true),
  notifyGitHubComment: z.boolean().default(true),
  notifyFeishuPush: z.boolean().default(false),
  maxConcurrentRemoteTickets: z.number().default(5),
  maxRemoteIntakeQueue: z.number().default(50),
  maxRemoteTicketStartsPerHour: z.number().default(30),
  maxConcurrentSessionsPerTicket: z.number().default(4),
  maxQueuedSessionsPerTicket: z.number().default(100),
  githubAllowedAccounts: z.union([z.array(z.string()), z.string()]).default(['muse']),
  gitlabAllowedAccounts: z.union([z.array(z.string()), z.string()]).default(['muse']),
  routerContextAwareAttach: z.boolean().default(true),
  syncLocalTicketsToRemoteIssue: z.boolean().default(false),
  syncDecisionRequestsToRemote: z.boolean().default(true),
  autoCloseRemoteIssueOnComplete: z.boolean().default(false),
})

export function resolveSettings(raw?: Partial<SuperAgentSettings>): SuperAgentSettings {
  const merged: SuperAgentSettings = {
    ...DEFAULT_SETTINGS,
    ...(raw ?? {}),
  }
  merged.stateDir = path.resolve(expandHome(merged.stateDir || DEFAULT_STATE_DIR))
  merged.defaultOrchestratorCombo = normalizeOrchestratorCombo(merged.defaultOrchestratorCombo)
  merged.maxConcurrentWorkers = Math.max(1, Math.min(64, Math.floor(merged.maxConcurrentWorkers || 10)))
  merged.routerEffort = String(merged.routerEffort ?? '').trim()
  merged.workerEffort = String(merged.workerEffort ?? '').trim()
  merged.decisionEffort = String(merged.decisionEffort ?? '').trim()
  merged.decisionProvider = isDecisionProviderId(merged.decisionProvider) ? merged.decisionProvider : 'opencode-go'
  merged.decisionProtocol = merged.decisionProtocol === 'openai' || merged.decisionProtocol === 'systemone'
    ? merged.decisionProtocol
    : 'systemone'
  merged.decisionBaseUrl = String(merged.decisionBaseUrl ?? '').trim()
  merged.routerRotateTurns = Math.max(5, Math.min(200, Math.floor(merged.routerRotateTurns || 40)))
  merged.routerRotateTokens = Math.max(10_000, Math.min(500_000, Math.floor(merged.routerRotateTokens || 60_000)))
  merged.routerTriageTimeoutMs = Math.max(2_000, Math.min(120_000, Math.floor(merged.routerTriageTimeoutMs || 15_000)))
  merged.decisionTimeoutMs = Math.max(500, Math.min(30_000, Math.floor(merged.decisionTimeoutMs || 3_000)))
  merged.decisionConfidenceThreshold = Math.max(0, Math.min(1, Number(merged.decisionConfidenceThreshold ?? 0.75)))
  merged.decisionMarginThreshold = Math.max(0, Math.min(1, Number(merged.decisionMarginThreshold ?? 0.15)))
  merged.telemetryRetentionDays = Math.max(1, Math.min(365, Math.floor(merged.telemetryRetentionDays || 30)))
  merged.gitlabHost = String(merged.gitlabHost ?? '').trim()
  merged.gitlabUsername = String(merged.gitlabUsername ?? '').trim().replace(/^@/, '')
  merged.gitlabIssueLabels = String(merged.gitlabIssueLabels ?? 'superagent').trim()
  merged.gitlabTrustedLabels = String(merged.gitlabTrustedLabels ?? 'muse').trim()
  merged.gitlabPollIntervalSec = Math.max(10, Math.min(600, Math.floor(merged.gitlabPollIntervalSec || 30)))
  merged.gitlabGroupScope = String(merged.gitlabGroupScope ?? '').trim()
  merged.githubHost = String(merged.githubHost ?? '').trim()
  merged.githubUsername = String(merged.githubUsername ?? '').trim().replace(/^@/, '')
  merged.githubScope = String(merged.githubScope ?? '').trim()
  merged.githubWatchPrCreate = merged.githubWatchPrCreate !== false
  merged.githubIssueLabels = String(merged.githubIssueLabels ?? 'superagent').trim()
  merged.githubTrustedLabels = String(merged.githubTrustedLabels ?? 'muse').trim()
  merged.githubPrLabel = String(merged.githubPrLabel ?? 'superagent').trim() || 'superagent'
  merged.githubPollIntervalSec = Math.max(10, Math.min(600, Math.floor(merged.githubPollIntervalSec || 30)))
  merged.scratchRetentionDays = Math.max(1, Math.min(90, Math.floor(merged.scratchRetentionDays || 7)))
  const rawWtRoot = String(merged.worktreeRoot ?? '').trim()
  merged.worktreeRoot = rawWtRoot
    ? (() => {
      try { return resolveWorktreeRoot(rawWtRoot) } catch { return '' }
    })()
    : ''
  merged.worktreeRetentionDays = Math.max(1, Math.min(365, Math.floor(merged.worktreeRetentionDays || 14)))
  merged.worktreeMaxCount = Math.max(1, Math.min(2000, Math.floor(merged.worktreeMaxCount || 200)))
  merged.newProjectRoot = path.resolve(expandHome(merged.newProjectRoot || DEFAULT_NEW_PROJECT_ROOT))
  const rawStateDir = typeof (raw as any)?.stateDir === 'string' ? String((raw as any).stateDir) : undefined
  const customStateDir = Boolean(rawStateDir) && path.resolve(expandHome(rawStateDir!)) !== path.resolve(expandHome(DEFAULT_STATE_DIR))
  const rawScratch = (raw as any)?.scratchRoot
  const rawTracks = (raw as any)?.tracksDir
  merged.scratchRoot = typeof rawScratch === 'string' && rawScratch.trim()
    ? path.resolve(expandHome(rawScratch))
    : (customStateDir ? path.join(merged.stateDir, 'scratch') : path.resolve(expandHome(DEFAULT_SCRATCH_ROOT)))
  merged.tracksDir = typeof rawTracks === 'string' && rawTracks.trim()
    ? path.resolve(expandHome(rawTracks))
    : (customStateDir ? path.join(merged.stateDir, 'tracks') : path.resolve(expandHome(DEFAULT_TRACKS_DIR)))
  merged.prepareCommand = String(merged.prepareCommand ?? '')
  const numOr = (v: unknown, fallback: number): number => {
    if (v === undefined || v === null || v === '') return fallback
    const n = Number(v)
    return Number.isFinite(n) ? Math.floor(n) : fallback
  }
  merged.maxConcurrentRemoteTickets = Math.max(1, Math.min(64, numOr(merged.maxConcurrentRemoteTickets, 5)))
  merged.maxRemoteIntakeQueue = Math.max(0, Math.min(1000, numOr(merged.maxRemoteIntakeQueue, 50)))
  merged.maxRemoteTicketStartsPerHour = Math.max(0, Math.min(10_000, numOr(merged.maxRemoteTicketStartsPerHour, 30)))
  merged.maxConcurrentSessionsPerTicket = Math.max(1, Math.min(32, numOr(merged.maxConcurrentSessionsPerTicket, 4)))
  merged.maxQueuedSessionsPerTicket = Math.max(0, Math.min(1000, numOr(merged.maxQueuedSessionsPerTicket, 100)))
  merged.gitlabPollConcurrency = Math.max(1, Math.min(50, numOr(merged.gitlabPollConcurrency, 5)))
  merged.githubPollConcurrency = Math.max(1, Math.min(50, numOr(merged.githubPollConcurrency, 5)))
  merged.githubAllowedAccounts = normalizeAccountList(merged.githubAllowedAccounts)
  merged.gitlabAllowedAccounts = normalizeAccountList(merged.gitlabAllowedAccounts)
  merged.routerContextAwareAttach = merged.routerContextAwareAttach !== false
  merged.syncLocalTicketsToRemoteIssue = merged.syncLocalTicketsToRemoteIssue === true
  merged.syncDecisionRequestsToRemote = merged.syncDecisionRequestsToRemote !== false
  merged.autoCloseRemoteIssueOnComplete = merged.autoCloseRemoteIssueOnComplete === true
  merged.githubRequireLabelOrMention = merged.githubRequireLabelOrMention === true
  merged.gitlabRequireLabelOrMention = merged.gitlabRequireLabelOrMention === true
  return merged
}

export function settingsFilePath(stateDir: string): string {
  return path.join(stateDir, 'settings.json')
}

export function readPersistedSettings(stateDir: string): Partial<SuperAgentSettings> {
  const filePath = settingsFilePath(stateDir)
  if (!existsSync(filePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const copy = { ...(raw as Record<string, unknown>) }
    delete copy.stateDir
    delete copy.decisionApiKey
    if (!isDecisionProviderId(copy.decisionProvider)) {
      if (copy.decisionSystemOneProvider === 'go') copy.decisionProvider = 'opencode-go'
      else if (copy.decisionSystemOneProvider === 'native') copy.decisionProvider = 'typesafe'
      else delete copy.decisionProvider
    }
    return copy as Partial<SuperAgentSettings>
  } catch {
    return {}
  }
}

export function writePersistedSettings(stateDir: string, settings: SuperAgentSettings): void {
  const filePath = settingsFilePath(stateDir)
  mkdirSync(path.dirname(filePath), { recursive: true })
  const copy = { ...settings } as Record<string, unknown>
  delete copy.stateDir
  delete copy.decisionApiKey
  const tmp = `${filePath}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(copy, null, 2), 'utf8')
  renameSync(tmp, filePath)
}

export function decisionKeysFilePath(stateDir: string): string {
  return path.join(stateDir, 'decision-keys.json')
}

export function readDecisionKeys(stateDir: string): Partial<Record<DecisionProviderId, string>> {
  const filePath = decisionKeysFilePath(stateDir)
  if (!existsSync(filePath)) return {}
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const out: Partial<Record<DecisionProviderId, string>> = {}
    for (const id of DECISION_PROVIDER_IDS) {
      const value = (raw as Record<string, unknown>)[id]
      if (typeof value === 'string' && value.trim() !== '') out[id] = value.trim()
    }
    return out
  } catch {
    return {}
  }
}

export function writeDecisionKey(stateDir: string, provider: DecisionProviderId, apiKey: string): void {
  if (!isDecisionProviderId(provider)) throw new Error(`unknown decision provider: ${String(provider)}`)
  const filePath = decisionKeysFilePath(stateDir)
  const keys = readDecisionKeys(stateDir)
  const trimmed = String(apiKey ?? '').trim()
  if (trimmed) keys[provider] = trimmed
  else delete keys[provider]
  if (Object.keys(keys).length === 0) {
    if (existsSync(filePath)) rmSync(filePath, { force: true })
    return
  }
  mkdirSync(stateDir, { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(keys, null, 2), { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
  try { chmodSync(filePath, 0o600) } catch { /* ignore on non-POSIX */ }
}
