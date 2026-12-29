/**
 * Deterministic Session fingerprinting and L0/L1 candidate matcher.
 *
 * Extracts explicit `#T-n` ticket anchors, domain entities, and touched file
 * paths with zero LLM cost so the Router receives sharp, ranked candidates
 * rather than truncated raw chat summaries.
 */

import type { ManagedSession } from './types.ts'

const EXPLICIT_TICKET_RE = /(?:^|[\s([{#])#?(T-\d+)(?=$|[\s)\]}.,:;!?，。！？：；])/i
const FOLLOWUP_INTENT_RE = /为什么不继续|为啥.*不动|怎么.*不动|继续|顺便|补充|改一下|再查|重试|进度怎样|卡住了?|progress|status|continue|follow.?up|resume|also\s+/i

const ASCII_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'have',
  'will', 'not', 'but', 'are', 'was', 'were', 'can', 'how', 'why', 'what',
  'new', 'fix', 'add', 'get', 'set', 'run', 'use', 'check', 'all', 'now',
  'true', 'false', 'null', 'undefined', 'mode', 'fast', 'task', 'help',
  'please', 'make', 'let', 'just', 'still', 'also', 'next', 'done', 'idle',
  'running', 'pending', 'session', 'worker', 'router', 'repo', 'file', 'code',
])

const CJK_STOPWORDS = new Set([
  '一下', '一个', '这个', '那个', '什么', '为什么', '为啥', '怎么', '如何',
  '可以', '需要', '帮我', '帮忙', '看看', '目前', '现在', '已经', '继续',
  '还有', '没有', '不是', '还是', '如果', '然后', '或者', '因为', '所以',
  '顺便', '补充', '问题', '任务', '需求', '状态', '进度', '环境', '当前',
  '不动', '了呢', '的是', '我们', '你们', '他们', '这里', '那里', '应该',
])

function uniqueCapped(items: string[], max: number): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of items) {
    const v = raw.trim().toLowerCase()
    if (!v || seen.has(v)) continue
    seen.add(v)
    out.push(v)
    if (out.length >= max) break
  }
  return out
}

/** Match an explicit ticket anchor like `#T-12` or standalone `T-12`. */
export function extractExplicitTicketKey(text: string): string | undefined {
  const m = EXPLICIT_TICKET_RE.exec(text)
  return m?.[1] ? m[1].toUpperCase() : undefined
}

/** Extract compact normalized ASCII identifiers and CJK terms as entity tags. */
export function extractEntities(text: string, extra?: readonly string[]): string[] {
  const collected: string[] = []
  if (extra) {
    for (const item of extra) {
      if (typeof item === 'string' && item.trim()) collected.push(item.trim())
    }
  }

  // ASCII identifiers: service names, env tags (cn.prod), kebab-case, snake_case, paths.
  const asciiMatches = text.match(/[a-zA-Z][a-zA-Z0-9._/-]{2,36}/g) ?? []
  for (const tok of asciiMatches) {
    const lower = tok.toLowerCase().replace(/^[/.-]+|[/.-]+$/g, '')
    if (!lower || lower.length < 3 || ASCII_STOPWORDS.has(lower)) continue
    if (/^t-\d+$/.test(lower)) continue
    if (/^https?/.test(lower)) continue
    collected.push(lower)
  }

  // CJK segments (2-4 char chunks, avoiding stopword bigrams).
  const cjkRuns = text.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const run of cjkRuns) {
    if (run.length <= 4) {
      if (!CJK_STOPWORDS.has(run)) collected.push(run)
      continue
    }
    for (let i = 0; i <= run.length - 2; i += 2) {
      const chunk = run.slice(i, i + 2)
      if (!CJK_STOPWORDS.has(chunk)) collected.push(chunk)
    }
  }

  return uniqueCapped(collected, 12)
}

/** Extract a compact trailing 2-segment path from tool call input if present. */
export function extractTouchedPath(_toolName: string, input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined
  const rec = input as Record<string, unknown>
  const raw = rec.path ?? rec.filePath ?? rec.file ?? rec.target ?? rec.filename
  if (typeof raw !== 'string') return undefined
  const cleaned = raw.trim().replace(/\\/g, '/')
  if (!cleaned || cleaned.includes('\n') || cleaned.length > 260) return undefined
  if (!cleaned.includes('/') && !/\.[a-zA-Z0-9]{1,8}$/.test(cleaned)) return undefined
  const parts = cleaned.split('/').filter(Boolean)
  if (parts.length === 0) return undefined
  return parts.length >= 2 ? parts.slice(-2).join('/') : parts[0]
}

function cjkBigrams(text: string): Set<string> {
  const out = new Set<string>()
  const runs = text.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const run of runs) {
    for (let i = 0; i <= run.length - 2; i++) {
      const bg = run.slice(i, i + 2)
      if (!CJK_STOPWORDS.has(bg)) out.add(bg)
    }
  }
  return out
}

export interface RankedSessionCandidate {
  session: ManagedSession
  score: number
  reasons: string[]
}

/** Rank managed sessions against an incoming request using L0/L1 deterministic signals. */
export function rankSessionCandidates(
  text: string,
  sessions: readonly ManagedSession[],
  now = Date.now(),
): RankedSessionCandidate[] {
  const trimmed = text.trim()
  if (!trimmed || sessions.length === 0) return []

  const explicitKey = extractExplicitTicketKey(trimmed)
  const lowerText = trimmed.toLowerCase()
  const reqEntities = extractEntities(trimmed)
  const reqBigrams = cjkBigrams(trimmed)
  const isFollowUp = FOLLOWUP_INTENT_RE.test(trimmed)

  const ranked: RankedSessionCandidate[] = []
  for (const s of sessions) {
    let score = 0
    const reasons: string[] = []

    if (explicitKey && s.ticketKey.toUpperCase() === explicitKey) {
      ranked.push({ session: s, score: 100, reasons: ['explicit_ticket'] })
      continue
    }

    const sessEntities = (s.entities ?? []).map(e => e.toLowerCase())
    let entityHits = 0
    for (const ent of sessEntities) {
      if (!ent) continue
      if (reqEntities.includes(ent)) {
        score += 25
        entityHits++
        if (entityHits <= 3) reasons.push(`entity:${ent}`)
      } else if (ent.length >= 4 && lowerText.includes(ent)) {
        score += 10
        entityHits++
        if (entityHits <= 3) reasons.push(`substr:${ent}`)
      }
    }

    for (const file of s.touchedFiles ?? []) {
      const lowerFile = file.toLowerCase()
      const base = lowerFile.split('/').pop() ?? lowerFile
      if ((lowerFile.length >= 4 && lowerText.includes(lowerFile)) || (base.length >= 5 && lowerText.includes(base))) {
        score += 22
        reasons.push(`file:${base}`)
        break
      }
    }

    const corpus = [
      s.goal ?? '',
      s.title ?? '',
      s.timeline?.activeTask ?? '',
      s.timeline?.treeTitle ?? '',
    ].join(' ')
    const corpusLower = corpus.toLowerCase()
    let lexicalHits = 0
    for (const ent of reqEntities) {
      if (sessEntities.includes(ent)) continue
      if (ent.length >= 3 && corpusLower.includes(ent)) {
        score += 10
        lexicalHits++
        if (lexicalHits <= 2) reasons.push(`goal:${ent}`)
      }
    }
    if (reqBigrams.size > 0) {
      const sBigrams = cjkBigrams(corpus)
      let bgOverlap = 0
      for (const bg of reqBigrams) {
        if (sBigrams.has(bg)) bgOverlap++
      }
      if (bgOverlap > 0) {
        const bgScore = Math.min(28, bgOverlap * 7)
        score += bgScore
        reasons.push(`cjk:${bgOverlap}`)
      }
    }

    const ageMs = Math.max(0, now - (s.updatedAt || s.createdAt || now))
    const isLive = s.state === 'running' || s.state === 'starting' || s.state === 'pending'
    const isRecent = ageMs <= 2 * 3_600_000

    if (score > 0 || (isFollowUp && (isLive || isRecent))) {
      if (ageMs <= 15 * 60_000) {
        score += 12
        reasons.push('recent:15m')
      } else if (isRecent) {
        score += 6
        reasons.push('recent:2h')
      }
      if (isLive) {
        score += 10
        reasons.push(`state:${s.state}`)
      }
      if (isFollowUp && (isLive || isRecent)) {
        score += 8
        reasons.push('followup_intent')
      }
    }

    if (score > 0) {
      ranked.push({ session: s, score, reasons })
    }
  }

  return ranked
    .sort((a, b) => b.score - a.score || (b.session.updatedAt - a.session.updatedAt))
    .slice(0, 5)
}
