/**
 * Cordis configuration schema and defaults for `@aiwayds/dsh-superagent`.
 *
 * Notice all Decision-layer switches default to OFF so a fresh install makes
 * zero external calls and stays strictly on the LLM/human path until opted in.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { SuperAgentSettings } from './types.ts'

export const DEFAULT_STATE_DIR = path.join(homedir(), '.dsh', 'superagent')
export const DEFAULT_TRACKS_DIR = path.join(DEFAULT_STATE_DIR, 'tracks')
export const DEFAULT_SCRATCH_ROOT = path.join(DEFAULT_STATE_DIR, 'scratch')
export const DEFAULT_NEW_PROJECT_ROOT = path.join(homedir(), 'workspace', 'projects')
export const DEFAULT_ORCHESTRATOR_PROVIDER = 'dsh-orchestrator'
export const DEFAULT_ORCHESTRATOR_COMBO = 'orchestrator'
export const DEFAULT_WORKSPACE_CONCURRENCY = 10

export function normalizeOrchestratorCombo(raw?: string): string {
  const trimmed = (raw ?? '').trim()
  if (!trimmed || trimmed === DEFAULT_ORCHESTRATOR_PROVIDER) return DEFAULT_ORCHESTRATOR_COMBO
  return trimmed
}

export function expandHome(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/')) return path.join(homedir(), input.slice(2))
  return input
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
  gitlabWatchIssueCreate: true,
  gitlabWatchIssueComment: true,
  gitlabRequireLabelOrMention: true,
  gitlabIssueLabels: 'superagent',
  newProjectRoot: DEFAULT_NEW_PROJECT_ROOT,
  scratchRoot: DEFAULT_SCRATCH_ROOT,
  tracksDir: DEFAULT_TRACKS_DIR,
  scratchRetentionDays: 7,
  prepareCommand: 'cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"',
  notifyScope: 'with_done',
  notifyDesktop: true,
  notifyGitlabComment: true,
  notifyFeishuPush: false,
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
  gitlabWatchIssueCreate: z.boolean().default(true),
  gitlabWatchIssueComment: z.boolean().default(true),
  gitlabRequireLabelOrMention: z.boolean().default(true),
  gitlabIssueLabels: z.string().default('superagent'),
  newProjectRoot: z.string().default(DEFAULT_NEW_PROJECT_ROOT),
  scratchRoot: z.string().default(DEFAULT_SCRATCH_ROOT),
  tracksDir: z.string().default(DEFAULT_TRACKS_DIR),
  scratchRetentionDays: z.number().default(7),
  prepareCommand: z.string().default('cd "$DSH_SUPERAGENT_DIR" && echo "mode=$DSH_SUPERAGENT_MODE ticket=$DSH_SUPERAGENT_TICKET"'),
  notifyScope: z.union(['attention_only', 'with_done', 'mute']).default('with_done'),
  notifyDesktop: z.boolean().default(true),
  notifyGitlabComment: z.boolean().default(true),
  notifyFeishuPush: z.boolean().default(false),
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
  merged.gitlabPollIntervalSec = Math.max(10, Math.min(600, Math.floor(merged.gitlabPollIntervalSec || 30)))
  merged.scratchRetentionDays = Math.max(1, Math.min(90, Math.floor(merged.scratchRetentionDays || 7)))
  const rawWtRoot = String(merged.worktreeRoot ?? '').trim()
  merged.worktreeRoot = rawWtRoot ? path.resolve(expandHome(rawWtRoot)) : ''
  merged.worktreeRetentionDays = Math.max(1, Math.min(365, Math.floor(merged.worktreeRetentionDays || 14)))
  merged.worktreeMaxCount = Math.max(1, Math.min(2000, Math.floor(merged.worktreeMaxCount || 200)))
  merged.newProjectRoot = path.resolve(expandHome(merged.newProjectRoot || DEFAULT_NEW_PROJECT_ROOT))
  merged.scratchRoot = path.resolve(expandHome(merged.scratchRoot || DEFAULT_SCRATCH_ROOT))
  merged.tracksDir = path.resolve(expandHome(merged.tracksDir || DEFAULT_TRACKS_DIR))
  merged.prepareCommand = String(merged.prepareCommand ?? '')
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
  const tmp = `${filePath}.tmp.${process.pid}`
  writeFileSync(tmp, JSON.stringify(copy, null, 2), 'utf8')
  renameSync(tmp, filePath)
}
