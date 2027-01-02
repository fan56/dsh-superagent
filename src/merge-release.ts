/**
 * Controlled merge / release authorization checks.
 *
 * Only PRs owned by the Ticket (claimed via claimPull) may be merged, and only
 * when a persisted user authorization explicitly covers the PR, CI is green,
 * the PR is open, not draft, mergeable, and its head has not changed since the
 * authorization. The runtime (never the Worker shell) performs the actual API call.
 *
 * Fail-closed by design: ambiguous text, missing head snapshots, unknown CI and
 * uncomputed mergeability all deny the merge until a human re-confirms.
 */

import type { MergeAuthorization, TicketAssignmentReport, TicketPrRecord, TicketRecord } from './types.ts'

export type MergeDenyCode =
  | 'no-authorization'
  | 'authorization-mismatch'
  | 'not-own-pr'
  | 'already-consumed'
  | 'pr-not-open'
  | 'pr-draft'
  | 'pr-not-mergeable'
  | 'ci-not-green'
  | 'ci-check-failed'
  | 'head-changed'

export interface MergeDecision {
  allowed: boolean
  code: 'ok' | MergeDenyCode
  reason?: string
  release?: boolean
}

export interface MergeCheckInput {
  ticket: TicketRecord
  pr: TicketPrRecord
  /** CI result observed from provider API; omitted falls back to pr.ciState. */
  ciState?: TicketPrRecord['ciState']
  /** Set when the live CI lookup itself failed; fail-closed (never reuse a cached ciState). */
  ciCheckError?: string
  /** Alias for ciCheckError (older/alternate callers): a CI lookup error always denies. */
  ciError?: string
  /** Live head sha observed from provider API; compared against the authorized snapshot. */
  headSha?: string
  /** Expected head sha recorded at authorization (defaults to auth.authorizedHeadShas). */
  expectedHeadSha?: string
  /** Explicitly verified test-pass evidence for the current head (derived from lastReport when omitted). */
  testEvidenceVerified?: boolean
  now?: number
}

/** Canonical key for a target PR inside an authorization (`repo#number`, lowercase repo). */
export function mergeTargetKey(p: { repo: string; number: number }): string {
  return `${String(p.repo).trim().toLowerCase()}#${p.number}`
}

/**
 * Whether a persisted authorization still covers this PR.
 * No target snapshot (absent or empty) covers NOTHING — an authorization is never unbounded.
 * A consumed target is no longer covered; once every target is consumed nothing is covered.
 */
export function authorizationCovers(pr: Pick<TicketPrRecord, 'repo' | 'number'>, auth: MergeAuthorization | undefined): boolean {
  if (!auth) return false
  const targets = auth.targetPrs ?? []
  if (targets.length === 0) return false
  const key = mergeTargetKey(pr)
  if (!targets.some(p => mergeTargetKey(p) === key)) return false
  if (auth.consumedPrs?.some(p => mergeTargetKey(p) === key)) return false
  return true
}

const TEST_TOPIC_RE = /(test|tests|testing|check|checks|spec|specs|lint|typecheck|tsc|vitest|jest|mocha|pytest|npm\s+(run\s+)?(check|test|build)|pnpm\s+(run\s+)?(check|test)|yarn\s+(check|test)|\b\d+\s*passed\b|测试|检查|校验|用例|单测)/i
const TEST_FAIL_RE = /(fail(?:ed|ure|ing|s)?|error|报错|失败|未通过|不通过|❌|✗|✘)/i
const TEST_PASS_RE = /(pass(?:ed|es|ing)?|success(?:ful(?:ly)?)?|succeed(?:ed)?|green|\bok\b|通过|成功|全绿|✅)/i

/** Explicit test/check pass evidence; "ready" alone or failure wording never counts. */
export function isTestPassEvidence(evidence: string | undefined): boolean {
  const text = String(evidence ?? '').trim()
  if (!text) return false
  // Neutralize "0 failed / 0 errors" before looking for failure wording.
  const cleaned = text
    .replace(/\b0\s*(failed|failures?|errors?)\b/gi, ' ')
    .replace(/0\s*(个)?(失败|错误)/g, ' ')
  if (TEST_FAIL_RE.test(cleaned)) return false
  return TEST_TOPIC_RE.test(text) && TEST_PASS_RE.test(cleaned)
}

/**
 * Whether lastReport carries explicit test-pass evidence for this PR's current head.
 * When the report recorded PR head shas, the evidence must match the live head.
 */
export function testEvidenceCovers(report: TicketAssignmentReport | undefined, pr: { repo: string; number: number }, liveHead: string | undefined): boolean {
  if (!report) return false
  if (report.state !== 'ready') return false
  if (!isTestPassEvidence(report.evidence)) return false
  const heads = report.evidenceHeadShas
  if (heads && Object.keys(heads).length > 0) {
    const expected = liveHead ?? undefined
    const recorded = heads[mergeTargetKey(pr)]
    return Boolean(expected && recorded && recorded === expected)
  }
  // Legacy/remote reports without head metadata: the explicit pass evidence still has to be present.
  return true
}

/** Evaluates the merge gate without performing I/O. */
export function evaluateMerge(input: MergeCheckInput): MergeDecision {
  const { ticket, pr } = input
  const auth = ticket.mergeAuthorization
  if (!auth) return { allowed: false, code: 'no-authorization', reason: '没有 user 的明确合并授权，停在等待 user 做决定' }
  const key = mergeTargetKey(pr)
  if (auth.consumedPrs?.some(p => mergeTargetKey(p) === key)) {
    return { allowed: false, code: 'already-consumed', reason: `PR #${pr.number} 已被该授权消费，拒绝重复合并` }
  }
  const targets = auth.targetPrs ?? []
  if (targets.length === 0) {
    return { allowed: false, code: 'authorization-mismatch', reason: `授权没有记录任何目标 PR，不能覆盖 PR #${pr.number}` }
  }
  if (!targets.some(p => mergeTargetKey(p) === key)) {
    return { allowed: false, code: 'authorization-mismatch', reason: `授权未覆盖 PR #${pr.number}` }
  }
  const owned = ticket.ownPrs.find(p =>
    p.provider === pr.provider && p.repo.toLowerCase() === pr.repo.toLowerCase() && p.number === pr.number)
  if (!owned) {
    return { allowed: false, code: 'not-own-pr', reason: '只能合并本 Ticket 自有 ownPrs（经 claimPull 认领校验）' }
  }
  if (pr.state !== 'open') return { allowed: false, code: 'pr-not-open', reason: `PR #${pr.number} 当前不是 open（${pr.state}）` }
  if (pr.draft) return { allowed: false, code: 'pr-draft', reason: `PR #${pr.number} 仍是 draft` }
  if (pr.mergeable !== true) {
    return {
      allowed: false,
      code: 'pr-not-mergeable',
      reason: pr.mergeable === false
        ? `PR #${pr.number} 存在合并冲突`
        : `PR #${pr.number} 的 mergeable 状态尚未计算完成（null/undefined），暂不能合并`,
    }
  }
  const ciLookupError = input.ciCheckError || input.ciError
  if (ciLookupError) {
    return { allowed: false, code: 'ci-check-failed', reason: `PR #${pr.number} CI 状态拉取失败，无法确认检查通过（${ciLookupError}），禁止合并` }
  }
  const ci = input.ciState ?? pr.ciState ?? 'unknown'
  if (ci === 'failure') return { allowed: false, code: 'ci-not-green', reason: `PR #${pr.number} CI 失败，禁止合并` }
  if (ci === 'pending') return { allowed: false, code: 'ci-not-green', reason: `PR #${pr.number} CI 仍在运行` }
  const hasLiveHeadInput = Object.prototype.hasOwnProperty.call(input, 'headSha')
  const liveForEvidence = hasLiveHeadInput ? input.headSha : pr.headSha
  if (ci !== 'success') {
    const verified = input.testEvidenceVerified !== undefined
      ? input.testEvidenceVerified
      : testEvidenceCovers(ticket.lastReport, pr, liveForEvidence)
    if (!verified) {
      return {
        allowed: false,
        code: 'ci-not-green',
        reason: ci === 'unknown'
          ? '仓库无可用 CI 结果，且缺少针对当前 head 的明确测试通过证据'
          : `PR #${pr.number} CI 状态未知（${ci}），禁止合并`,
      }
    }
  }
  const expected = input.expectedHeadSha ?? auth.authorizedHeadShas?.[key]
  const live = hasLiveHeadInput ? input.headSha : pr.headSha
  if (!expected) {
    return { allowed: false, code: 'head-changed', reason: `PR #${pr.number} 缺少授权时的 head 快照，无法证明 head 未变，需要 user 重新确认` }
  }
  if (!live) {
    return { allowed: false, code: 'head-changed', reason: `PR #${pr.number} 当前缺少 head sha，无法证明与授权时一致，需要 user 重新确认` }
  }
  if (expected !== live) {
    return {
      allowed: false,
      code: 'head-changed',
      reason: `PR #${pr.number} 在授权后又有新提交（授权 ${expected.slice(0, 12)} → 当前 ${live.slice(0, 12)}），需要重新确认或重跑检查`,
    }
  }
  return { allowed: true, code: 'ok', release: auth.scope === 'merge_and_release' }
}

/** Records PR consumption on the authorization after a successful merge; idempotent. */
export function consumeMergeAuthorization(ticket: TicketRecord, pr: Pick<TicketPrRecord, 'repo' | 'number'>, now = Date.now()): void {
  const auth = ticket.mergeAuthorization
  if (!auth) return
  auth.consumedPrs = auth.consumedPrs ?? []
  if (!auth.consumedPrs.some(p => mergeTargetKey(p) === mergeTargetKey(pr))) {
    auth.consumedPrs.push({ repo: pr.repo, number: pr.number })
  }
  const owned = ticket.ownPrs.find(p => p.repo.toLowerCase() === pr.repo.toLowerCase() && p.number === pr.number)
  if (owned) {
    owned.state = 'merged'
    owned.mergedAt = now
  }
  ticket.updatedAt = now
}

export interface AuthorizationIntent {
  scope: 'merge' | 'merge_and_release'
  releaseOnly?: boolean
  explicitTargets?: Array<{ repo: string; number: number }>
}

// ---- Authorization-intent parsing (fail-closed) ----
//
// A message authorizes only when it is an explicit AFFIRMATIVE directive.
// Any question/relay-question, negation/refusal, deferred condition, or quoted
// historical negation anywhere in the message makes the parse return undefined.

const INTENT_NEGATION_RE = new RegExp([
  // Chinese: negation / stop word within a short window before a merge/release verb.
  '(不|没|未|别|勿|禁止|阻止|取消|拒绝|停止|暂停|暂缓|推迟|避免|防止)[^，。；;！!？?\\n]{0,10}?(合并|合入|发版|发布|上线|打\\s*tag|tag|bump|release|publish|ship|merge|land)',
  // Merge/release verb followed by a negative or deferred decision.
  '(合并|合入|发版|发布|上线|merge|release)[^，。；;！!？?\\n]{0,8}?(不行|不可以|不能|不要|不必|不用|算了|暂缓|推迟|以后再说|之后再说|先等等|再说)',
  // Unambiguous refusal / hold / not-ready wording anywhere in the message.
  '(先别|暂别|别再|先不|暂时不|暂不|还不(可以|能|行|要)|不可以|不能|不准|不许|禁止|取消|拒绝|算了|不用了|不需要|先不急|不急|别急|未就绪|还没准备好|没准备好|未完成|没完成)',
  // English negation / holding wording.
  "\\b(don'?t|do\\s+not|never|cannot|can'?t|won'?t|shouldn'?t|must\\s+not|not\\s+(yet|now|ready|allowed|authorized|approved)|no\\s+(merge|release)|hold(\\s+off)?|cancel|stop|reject|deny|decline|block(ed)?|wait|later|pending)\\b",
].join('|'), 'i')

const INTENT_DEFER_RE = /(等\s*(ci|测试|tests?|check|结果|确认|通过|绿|绿灯|一下|一等|review|批准|审查)|再等等|等等|稍后|待定|之后再说|以后再说|回头再说|晚点|改天|先等|再议|暂缓|推迟|再合并|再发布|再发版|(合并|合入|发布|上线)(完成|成功)?(后|之后|以后)|(完成|通过|成功)(后|之后|以后)|lgtm\s*not|after\s+(ci|tests?|review|merge|merging|release|releasing|this)|wait\s+(for|until)|once\s+(ci|tests?|merged)\b|when\s+(ci|tests?)\b|not\s+yet|\byet\b)/i

// Hold / defer / conditional wording anywhere in the message makes an otherwise
// affirmative-looking directive non-executable. This is deliberately broad and
// fail-closed: a missed authorization only costs a human re-confirmation on the
// dashboard, while a wrong grant would merge without the user's go-ahead.
const INTENT_HOLD_RE = /(缓缓|缓一缓|缓一下|放一放|先放|搁置|先搁|不是现在|不是此刻|先等等|等[^，。；;！!？?\n]{0,12}(后|之后|以后|再)|之后|以后|通过后|测试后|检查后|批准后|审批后|就绪|准备好|条件|如果|要是|除非|等到|稍后|晚点|回头再说|改天|\b(when|whenever|once|after|before|until|unless|if|pending|await|awaiting|approval|approve[ds]?|ready|conditional|provided|assuming)\b)/i

const INTENT_QUESTION_RE = /([?？]|是否|要不要|能不能|可不可以|行不行|可以吗|好吗|行吗|对不对|是不是|怎么样|咋样|如何|用户问|用户想知道|对方问|对方想知道|咨询|问一下|吗|呢|\b(whether|should\s+(i|we)|can\s+(i|we|you)|could\s+(i|we|you)|would\s+you|do\s+you|are\s+we|is\s+it\s+(ok|okay|safe|ready)|ready\s+to\s+(merge|release)|what\s+about)\b)/i

const INTENT_MERGE_RE = /(合并|合入|拉进去|\bmerge\b|\bmerge\s+it\b|\bland\s+it\b)/i
const INTENT_RELEASE_RE = /(发版|发布|上线|打\s*tag\b|\btag\b|\bbump\b|升版本|升级版本|\brelease\b|\bpublish\b|\bship\b|\bdeploy\b)/i

const INTENT_AFFIRM_RE = /(可以|可|请|帮我|帮忙|麻烦|直接|立即|立刻|马上|现在|开始|执行|同意|批准|授权|允许|确认|决定|没问题|好的|好|行|就|去|ok|okay|yes|please|go\s+ahead|approved|proceed|do\s+it|let's|you\s+(can|may|should)|should|now|lgtm)\s*[^，。；;！!？?\n]{0,16}?(合并|合入|发版|发布|上线|打\s*tag|tag|bump|release|publish|ship|merge|land)/i

const INTENT_STARTS_WITH_VERB_RE = /^(合并|合入|发版|发布|上线|打\s*tag|\btag\b|\bbump\b|\bmerge\b|\brelease\b|\bpublish\b|\bship\b)/i

function stripLeadingFillers(s: string): string {
  let out = s.trim()
  for (let i = 0; i < 3; i++) {
    const next = out
      .replace(/^[\s>"'“”‘’【】\[\]()（）*_`~\-]+/, '')
      .replace(/^(好的|好|行|可以|嗯|那|那就|请|帮我|帮忙|麻烦|please|ok|okay|yes|go\s+ahead|lgtm)[，,。.!！\s]+/i, '')
      .replace(/^[\s"'“”‘’*_`~\-]+/, '')
    if (next === out) break
    out = next
  }
  return out
}

/** Best-effort extraction of explicit target PRs: `#13`, `PR #13`, `owner/repo#13`. */
function parseExplicitTargets(text: string): Array<{ repo: string; number: number }> | undefined {
  const out: Array<{ repo: string; number: number }> = []
  const re = /(?:([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?))?\s*#\s*(\d+)\b/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const number = Number(m[2])
    if (!Number.isInteger(number) || number <= 0) continue
    let repo = m[1] ?? ''
    if (/^(pr|mr|pull|pullrequest|issue|no|number|第)$/i.test(repo)) repo = ''
    if (!out.some(t => t.number === number && t.repo.toLowerCase() === repo.toLowerCase())) out.push({ repo, number })
  }
  return out.length > 0 ? out : undefined
}

/**
 * Parses an explicit user request for merge/release from text. Returns undefined when
 * the message is not an unambiguous affirmative directive (questions, negations,
 * deferrals and relayed questions all stay at "wait for user").
 */
export function parseMergeAuthorizationIntent(text: string): AuthorizationIntent | undefined {
  const raw = String(text ?? '').trim()
  if (!raw) return undefined
  const s = raw.slice(0, 4000)
  if (INTENT_QUESTION_RE.test(s)) return undefined
  if (INTENT_NEGATION_RE.test(s)) return undefined
  if (INTENT_DEFER_RE.test(s)) return undefined
  if (INTENT_HOLD_RE.test(s)) return undefined
  const asksMerge = INTENT_MERGE_RE.test(s)
  const asksRelease = INTENT_RELEASE_RE.test(s)
  // A directive that mentions neither merge nor release authorizes nothing.
  if (!asksMerge && !asksRelease) return undefined
  const stripped = stripLeadingFillers(s)
  const affirmative = INTENT_AFFIRM_RE.test(s) || INTENT_STARTS_WITH_VERB_RE.test(stripped)
  if (!affirmative) return undefined
  const explicitTargets = parseExplicitTargets(s)
  // Pure release wording authorizes releasing already-merged targets only; it never
  // authorizes merging an open PR.
  if (!asksMerge && asksRelease) {
    return { scope: 'merge_and_release', releaseOnly: true, ...(explicitTargets ? { explicitTargets } : {}) }
  }
  return { scope: asksRelease ? 'merge_and_release' : 'merge', ...(explicitTargets ? { explicitTargets } : {}) }
}

function resolveTargetRepo(ticket: TicketRecord, repo: string): string {
  const raw = String(repo ?? '').trim()
  if (!raw) return ''
  const lower = raw.toLowerCase()
  const matches = (r: string) => r.toLowerCase() === lower || r.toLowerCase().endsWith(`/${lower}`)
  const own = ticket.ownPrs.find(p => matches(p.repo))
  if (own) return own.repo
  const scope = ticket.repos.map(r => r.replace(/^(gh|gl):/, '')).find(matches)
  return scope ?? raw
}

/**
 * Builds the persisted authorization record for a trusted directive.
 * The target PRs are snapshotted at grant time (explicit targets, else the Ticket's
 * ownPrs at that moment; empty ownPrs => empty targets = nothing is authorized).
 * Each target's head sha is snapshotted too so a later push invalidates the grant.
 */
export function grantMergeAuthorization(ticket: TicketRecord, input: {
  grantedBy: string
  quote: string
  scope: 'merge' | 'merge_and_release'
  releaseOnly?: boolean
  targetPrs?: Array<{ repo: string; number: number }>
  now?: number
}): MergeAuthorization {
  const now = input.now ?? Date.now()
  const requested: Array<{ repo: string; number: number }> = input.targetPrs !== undefined
    ? input.targetPrs.flatMap(t => {
      const number = Number(t?.number)
      if (!Number.isInteger(number) || number <= 0) return []
      let repo = resolveTargetRepo(ticket, t?.repo ?? '')
      if (!repo) {
        // Bare `#13`: resolve the repo from this Ticket's own PRs, or its single repo scope.
        const ownMatches = ticket.ownPrs.filter(p => p.number === number)
        const ownRepos = [...new Set(ownMatches.map(p => p.repo.toLowerCase()))]
        if (ownMatches.length > 0 && ownRepos.length === 1) repo = ownMatches[0].repo
        else if (ticket.repos.length === 1) repo = ticket.repos[0].replace(/^(gh|gl):/, '')
      }
      return repo ? [{ repo, number }] : []
    })
    : ticket.ownPrs.map(p => ({ repo: p.repo, number: p.number }))
  const targets: Array<{ repo: string; number: number }> = []
  for (const t of requested) {
    if (!targets.some(x => mergeTargetKey(x) === mergeTargetKey(t))) targets.push({ repo: t.repo, number: t.number })
  }
  const authorizedHeadShas: Record<string, string> = {}
  for (const t of targets) {
    const pr = ticket.ownPrs.find(p => p.repo.toLowerCase() === t.repo.toLowerCase() && p.number === t.number)
    if (pr?.headSha) authorizedHeadShas[mergeTargetKey(t)] = pr.headSha
  }
  // Preserve previously recorded release progress across re-grants so an already
  // released target can never be released twice by a fresh authorization.
  const prevReleaseProgress = ticket.mergeAuthorization?.releaseProgress
  const auth: MergeAuthorization = {
    id: `auth_${ticket.id}_${now}`,
    grantedBy: input.grantedBy,
    grantedAt: now,
    quote: input.quote,
    scope: input.scope,
    ...(input.releaseOnly ? { releaseOnly: true } : {}),
    targetPrs: targets,
    ...(Object.keys(authorizedHeadShas).length > 0 ? { authorizedHeadShas } : {}),
    ...(prevReleaseProgress && Object.keys(prevReleaseProgress).length > 0 ? { releaseProgress: { ...prevReleaseProgress } } : {}),
  }
  ticket.mergeAuthorization = auth
  ticket.updatedAt = now
  return auth
}

/** Version bump for `merge_and_release`: patch increment. */
export function nextPatchVersion(version: string): string {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-.+)?$/.exec(String(version ?? '').trim())
  if (!m) throw new Error(`invalid version: ${version}`)
  return `${m[1]}.${m[2]}.${Number(m[3]) + 1}${m[4] ?? ''}`
}
