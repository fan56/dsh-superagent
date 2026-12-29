/**
 * Cordis configuration schema and defaults for `@aiwayds/dsh-superagent`.
 *
 * Notice all Decision-layer switches default to OFF so a fresh install makes
 * zero external calls and stays strictly on the LLM/human path until opted in.
 */

import { homedir } from 'node:os'
import path from 'node:path'
import z from '@deepseek-ai/schemastery'
import type { SuperAgentSettings } from './types.ts'

export const DEFAULT_STATE_DIR = path.join(homedir(), '.dsh', 'superagent')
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
}

export const Config = z.object({
  stateDir: z.string().default(DEFAULT_STATE_DIR),
  maxConcurrentWorkers: z.number().default(10),
  defaultWorkerOrchestrator: z.boolean().default(true),
  defaultOrchestratorCombo: z.string().default(DEFAULT_ORCHESTRATOR_COMBO),
  defaultWorktreeIsolation: z.boolean().default(true),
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
  return merged
}
