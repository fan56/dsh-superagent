/**
 * Ticket-centric domain vocabulary shared by runtime, outbox, sync, and UI.
 *
 * Tickets are local work items. Remote Issues/PRs are Threads and Channels only;
 * labels are never used for ownership or routing.
 */

import type {
  ChannelAddress,
  RemoteThreadRef,
  SourceProvider,
  TicketAssignmentReport,
  TicketRecord,
  TicketStage,
  TrustAuthorRole,
  TrustEvaluation,
} from './types.ts'

export const BOT_MARKER = '<!-- superagent:bot -->'
export const TICKET_MARKER_PREFIX = 'dsh-superagent:ticket='
export const MSG_MARKER_PREFIX = 'dsh-superagent:msg='
export const ASK_MARKER_PREFIX = 'dsh-superagent:ask='
export const STATUS_CARD_MARKER = '<!-- dsh-superagent:status-card -->'

const TICKET_MARKER_RE = /<!--\s*dsh-superagent:ticket=([A-Za-z0-9-]+)\s*-->/
const MSG_MARKER_RE = /<!--\s*dsh-superagent:msg=([^\s]+)\s*-->/
const ASK_MARKER_RE = /<!--\s*dsh-superagent:ask=([^\s]+)\s*-->/
const TICKET_ANCHOR_RE = /^sa\/(t-\d+)(?:-|$)/i
const LEGACY_TRACK_LINE_RE = /^\s*SuperAgent-Track\s*:\s*(TRK-\d+)\s*$/im

export function ticketMarker(ticketId: string): string {
  return `<!-- dsh-superagent:ticket=${String(ticketId).trim().toUpperCase()} -->`
}

export function msgMarker(messageId: string): string {
  return `<!-- dsh-superagent:msg=${String(messageId).trim()} -->`
}

export function askMarker(questionId: string): string {
  return `<!-- dsh-superagent:ask=${String(questionId).trim()} -->`
}

export function parseTicketIdFromBody(text: string | null | undefined): string | undefined {
  const m = TICKET_MARKER_RE.exec(String(text ?? ''))
  return m ? m[1].trim().toUpperCase() : undefined
}

/** Migration-only reader for the retired `SuperAgent-Track: TRK-n` line. */
export function parseLegacyTrackMarker(text: string | null | undefined): string | undefined {
  const m = LEGACY_TRACK_LINE_RE.exec(String(text ?? ''))
  return m ? m[1].toUpperCase() : undefined
}

export function parseMessageMarker(text: string | null | undefined): string | undefined {
  const m = MSG_MARKER_RE.exec(String(text ?? ''))
  return m ? m[1].trim() : undefined
}

export function parseAskMarker(text: string | null | undefined): string | undefined {
  const m = ASK_MARKER_RE.exec(String(text ?? ''))
  return m ? m[1].trim() : undefined
}

export function hasOwnMessageMarker(text: string | null | undefined): boolean {
  return parseMessageMarker(text) !== undefined
}

export function parseTicketAnchorFromBranch(ref: string | null | undefined): string | undefined {
  const m = TICKET_ANCHOR_RE.exec(String(ref ?? '').trim())
  return m ? m[1].toUpperCase() : undefined
}

export function normalizeTicketId(raw: string | null | undefined): string | undefined {
  const s = String(raw ?? '').trim().replace(/^#/, '').toUpperCase()
  return /^T-\d+$/.test(s) ? s : undefined
}

export function normalizeHostKey(raw: string | null | undefined): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : `https://${s}`)
    return u.host.toLowerCase()
  } catch {
    return s.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase()
  }
}

/** Hosts that must never be accepted as real remote coordinates (production guard). */
export function isLoopbackOrTestHost(host: string): boolean {
  const key = normalizeHostKey(host)
  if (!key) return true
  const hostname = key.startsWith('[') ? key.slice(1, key.indexOf(']')) : key.split(':')[0]
  if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '0.0.0.0') return true
  if (hostname.endsWith('.test') || hostname.endsWith('.example') || hostname === 'example.com') return true
  return false
}

export function deterministicRequestId(input:
  | { provider: SourceProvider; kind: 'issue' | 'pr'; host: string; repo: string; number: number }
  | { provider: SourceProvider; kind: 'comment'; host: string; commentId: string | number }
): string {
  const host = normalizeHostKey(input.host)
  if (input.kind === 'comment') {
    return `${input.provider === 'github' ? 'gh' : 'gl'}:comment:${host}:${input.commentId}`
  }
  const prefix = input.provider === 'github' ? 'gh' : 'gl'
  return `${prefix}:${input.kind}:${host}:${input.repo.trim()}#${input.number}`
}

export function threadKey(ref: Pick<RemoteThreadRef, 'provider' | 'host' | 'repo' | 'number' | 'kind'> | undefined | null): string {
  if (!ref) return ''
  return `${ref.provider}:${normalizeHostKey(ref.host)}:${ref.repo.toLowerCase()}#${ref.number}:${ref.kind}`
}

export function sameThread(a: RemoteThreadRef | undefined | null, b: RemoteThreadRef | undefined | null): boolean {
  return threadKey(a) !== '' && threadKey(a) === threadKey(b)
}

export function sameChannel(a: ChannelAddress | undefined | null, b: ChannelAddress | undefined | null): boolean {
  return sameThread(a, b)
}

export function normalizeAccountList(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : [])
  const out: string[] = []
  for (const item of parts) {
    if (typeof item !== 'string') continue
    const clean = item.trim().replace(/^@/, '').toLowerCase()
    if (!clean || out.includes(clean)) continue
    out.push(clean)
  }
  return out
}

export function normalizeLabelList(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : [])
  return [...new Set(parts.map(v => String(v ?? '').trim().toLowerCase()).filter(Boolean))]
}

export interface TrustInput {
  author?: string | null
  labels?: readonly string[]
  threadSubscribed?: boolean
  selfLogin?: string | null
  /** Additional authenticated/configured login for the owner account. */
  username?: string | null
  allowedAccounts?: readonly string[] | string
  allowedLabels?: readonly string[] | string
  isSystem?: boolean
}

/**
 * Two-condition whitelist:
 * 1) account is in allowedAccounts or is the authenticated/configured owner;
 * 2) the Thread carries an allowed label or is already formally subscribed by a local Ticket.
 * The owner is inherently trusted; other allowed accounts need both conditions to act as
 * the user's trusted proxy. Strangers are always read-only.
 */
export function evaluateTrust(input: TrustInput): TrustEvaluation {
  if (input.isSystem) {
    return {
      allowedAccount: true,
      allowedLabelOrSubscribed: true,
      trustedHumanInstruction: true,
      canWrite: true,
      canCommentPublicly: true,
      authorRole: 'system',
    }
  }
  const selfLogins = normalizeAccountList([input.selfLogin ?? '', input.username ?? ''])
  const allowed = normalizeAccountList(input.allowedAccounts).filter(a => !selfLogins.includes(a))
  const author = String(input.author ?? '').trim().replace(/^@/, '').toLowerCase()
  const isSelf = Boolean(author && selfLogins.includes(author))
  const allowedAccount = Boolean(author && (isSelf || allowed.includes(author)))
  const labels = normalizeLabelList(input.labels)
  const allowedLabels = normalizeLabelList(input.allowedLabels)
  const hasAllowedLabel = allowedLabels.some(l => labels.includes(l))
  const allowedLabelOrSubscribed = hasAllowedLabel || input.threadSubscribed === true
  const trustedHumanInstruction = allowedAccount && (isSelf || allowedLabelOrSubscribed)
  const canWrite = trustedHumanInstruction && (isSelf || hasAllowedLabel || input.threadSubscribed === true)
  const authorRole: TrustAuthorRole = isSelf
    ? 'self_user'
    : (allowedAccount ? 'whitelisted_bot' : 'untrusted')
  let reason: string | undefined
  if (!allowedAccount) reason = 'account-not-allowed'
  else if (!trustedHumanInstruction) reason = 'missing-allowed-label-or-subscription'
  return {
    allowedAccount,
    allowedLabelOrSubscribed,
    trustedHumanInstruction,
    canWrite,
    canCommentPublicly: trustedHumanInstruction,
    authorRole,
    ...(reason ? { reason } : {}),
  }
}

/**
 * Initial write permission for a newly accepted Ticket. Owner or trusted whitelist
 * accounts with label/subscription may write; every other source starts read-only.
 */
export function initialWriteAccess(trust: TrustEvaluation): boolean {
  return trust.canWrite === true
}

export function latestReportOf(ticket: Pick<TicketRecord, 'lastReport' | 'assignments'>): TicketAssignmentReport | undefined {
  if (ticket.lastReport) return ticket.lastReport
  let latest: TicketAssignmentReport | undefined
  for (const a of ticket.assignments) {
    if (a.report && (!latest || a.report.at >= latest.at)) latest = a.report
  }
  return latest
}

export function deriveTicketStage(
  ticket: TicketRecord,
  ctx: { openQuestions?: number; running?: boolean; queued?: boolean; failed?: boolean } = {},
): TicketStage {
  if (ticket.status === 'ended') return 'idle'
  if ((ctx.openQuestions ?? 0) > 0) return 'ask_user'
  const report = latestReportOf(ticket)
  if (ctx.failed || Boolean(ticket.lastError) || (report && (report.state === 'blocked' || report.state === 'failed'))) return 'blocked-failed'
  if (ctx.queued || ticket.queueReason) return 'queued'
  if (report && report.state === 'ready') return 'review'
  if (ctx.running) return 'working'
  return 'idle'
}

export function stageLabel(stage: TicketStage): string {
  switch (stage) {
    case 'ask_user': return '⏳ 等待你的回答'
    case 'blocked-failed': return '⛔ 受阻 / 失败待决'
    case 'review': return '👀 等待你的审阅 / 合并决定'
    case 'queued': return '🕐 排队中'
    case 'working': return '⚙️ 执行中'
    default: return '💤 空闲'
  }
}

export function buildStatusCard(ticket: TicketRecord, opts: {
  summary?: string
  pendingDecision?: string
  prSummaries?: string[]
  syncLinks?: string[]
  now?: number
} = {}): string {
  const now = opts.now ?? Date.now()
  const report = latestReportOf(ticket)
  const prs = opts.prSummaries ?? ticket.ownPrs.map(pr => {
    const state = pr.state === 'merged' ? '已合并' : pr.state === 'closed' ? '已关闭' : (pr.ciState === 'success' ? 'CI ✅ 通过 · 未合并' : pr.ciState === 'failure' ? 'CI ❌ 失败 · 未合并' : '未合并')
    return `#${pr.number}（${state}）`
  })
  const lines = [
    STATUS_CARD_MARKER,
    ticketMarker(ticket.id),
    '### 🤖 SuperAgent 状态卡（自动更新）',
    `- **本地 Ticket**：\`${ticket.id}\` · **当前阶段**：${stageLabel(deriveTicketStage(ticket, { openQuestions: ticket.remoteAskComments && Object.values(ticket.remoteAskComments).some(a => a.state === 'open') ? 1 : 0 }))}`,
    `- **进展摘要**：${(opts.summary ?? report?.summary ?? ticket.title).replace(/\s+/g, ' ').slice(0, 600)}`,
    `- **关联 PR**：${prs.length ? prs.join('、') : '无'}`,
  ]
  if (opts.syncLinks && opts.syncLinks.length > 1) {
    lines.push(`- **同步关联**：${opts.syncLinks.join(' ↔ ')}`)
  }
  if (ticket.lastError && ticket.status !== 'ended') {
    const errTag = ticket.lastError.code ? `${ticket.lastError.source} / ${ticket.lastError.code}` : ticket.lastError.source
    lines.push(`- **异常详情**：\`${errTag}\` ${ticket.lastError.message.replace(/\s+/g, ' ').slice(0, 400)}`)
  }
  if (opts.pendingDecision) lines.push(`- **当前待你决定**：${opts.pendingDecision}`)
  lines.push('- **如何回复**：直接在本 Issue/PR 下回复即可（你本人或白名单账号的回复会被自动接收并继续执行）。')
  lines.push(`<!-- dsh-superagent:msg=status-${ticket.id} -->`)
  lines.push(`<!-- dsh-superagent:updated=${now} -->`)
  return lines.join('\n')
}

export function buildAskComment(opts: {
  ticketId: string
  questionId: string
  background: string
  question: string
  options?: Array<{ label: string; description?: string }>
  recommendation?: string
  replyHint?: string
}): string {
  const lines = [
    askMarker(opts.questionId),
    `### ❓ SuperAgent 需要你的判断（${opts.ticketId}）`,
    '',
    '**背景**',
    opts.background.trim() || 'Worker 在继续执行前需要你的决定。',
    '',
    '**需要你决定**',
    opts.question.trim(),
  ]
  if (opts.options && opts.options.length > 0) {
    lines.push('', '**选项**')
    for (const o of opts.options) {
      lines.push(`- **${o.label}**${o.description ? `：${o.description}` : ''}`)
    }
  }
  if (opts.recommendation) lines.push('', `**SuperAgent 建议**：${opts.recommendation}`)
  lines.push('', `**如何回复**：${opts.replyHint ?? '直接在本 Issue 下回复你的选择或补充信息即可。'}`)
  return lines.join('\n')
}

export function buildConsumedAskText(originalText: string, opts: { by: string; decision: string; at: number }): string {
  const when = new Date(opts.at).toISOString()
  const banner = `> ✅ 已收到 @${opts.by} 的决定：「${opts.decision.replace(/\s+/g, ' ').slice(0, 500)}」（${when}），SuperAgent 已继续执行。`
  const body = originalText.replace(ASK_MARKER_RE, '').trim()
  return `${banner}\n\n${body}`
}

export function ticketDecisionPending(ticket: TicketRecord): string | undefined {
  if (ticket.mergeAuthorization && ticket.mergeAuthorization.consumedPrs === undefined) return undefined
  const report = latestReportOf(ticket)
  if (report?.state === 'ready') {
    const open = ticket.ownPrs.filter(p => p.state === 'open')
    if (open.length > 0) return open.map(p => `PR #${p.number}`).join('、') + ' 是否现在合并？（回复「合并」或「合并并发版」即可）'
    return '结果已交付，是否确认完成？（回复「结束」即可）'
  }
  if (report?.state === 'blocked' || report?.state === 'failed') return report.summary
  return undefined
}
