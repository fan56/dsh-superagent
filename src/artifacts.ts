/**
 * Pure PR / MR / Release artifact extraction and normalization.
 *
 * Zero Node / host side effects: shared by the runtime snapshot builder and tests.
 * Only explicit GitHub / GitLab PR, MR and Release URLs are recognized — never branch
 * names or guessed issue numbers.
 */

import type { SourceProvider, TaskArtifact, TaskArtifactKind } from './types.ts'

export interface ArtifactRef {
  provider: SourceProvider
  kind: TaskArtifactKind
  origin: string
  host: string
  repo: string
  number?: number
  tag?: string
  key: string
  label: string
  url: string
}

export function artifactKeyOf(parts: {
  kind: TaskArtifactKind
  host: string
  repo: string
  number?: number
  tag?: string
}): string {
  const base = `${String(parts.host ?? '').trim().toLowerCase()}/${String(parts.repo ?? '').trim().toLowerCase()}`
  if (parts.kind === 'release') return `release:${base}:${parts.tag ?? ''}`
  return `${parts.kind}:${base}${parts.kind === 'pr' ? '#' : '!'}${parts.number ?? 0}`
}

function artifactKindRank(kind: TaskArtifactKind): number {
  return kind === 'pr' ? 0 : kind === 'mr' ? 1 : 2
}

export function sortTaskArtifacts<T extends { kind: TaskArtifactKind; number?: number; tag?: string; key?: string }>(
  items: readonly T[],
): T[] {
  return [...items].sort((a, b) => {
    const ka = artifactKindRank(a.kind)
    const kb = artifactKindRank(b.kind)
    if (ka !== kb) return ka - kb
    if (a.kind === 'release') {
      return String(a.tag ?? '').localeCompare(String(b.tag ?? '')) || String(a.key ?? '').localeCompare(String(b.key ?? ''))
    }
    return (a.number ?? 0) - (b.number ?? 0) || String(a.key ?? '').localeCompare(String(b.key ?? ''))
  })
}

function safeDecode(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function trimTrailingPunctuation(raw: string): string {
  let s = raw
  const plain = new Set(['.', ',', ';', ':', '!', '?', '。', '，', '；', '：', '！', '？', '、', '）', '】', '》', '」', '』', '"', "'", '`'])
  for (;;) {
    if (!s) return s
    const last = s[s.length - 1]
    if (plain.has(last)) {
      s = s.slice(0, -1)
      continue
    }
    if (last === ')') {
      const opens = (s.match(/\(/g) ?? []).length
      const closes = (s.match(/\)/g) ?? []).length
      if (closes > opens) {
        s = s.slice(0, -1)
        continue
      }
      return s
    }
    if (last === ']') {
      const opens = (s.match(/\[/g) ?? []).length
      const closes = (s.match(/\]/g) ?? []).length
      if (closes > opens) {
        s = s.slice(0, -1)
        continue
      }
      return s
    }
    return s
  }
}

function isValidRepo(repo: string): boolean {
  if (!repo || repo.includes(' ') || repo.includes('\\')) return false
  const segments = repo.split('/')
  if (segments.length < 2) return false
  return segments.every(seg => seg.length > 0 && seg !== '.' && seg !== '..')
}

function makeRef(parts: Omit<ArtifactRef, 'key'>): ArtifactRef | undefined {
  if (!isValidRepo(parts.repo)) return undefined
  const key = artifactKeyOf({
    kind: parts.kind,
    host: parts.host,
    repo: parts.repo,
    ...(parts.number !== undefined ? { number: parts.number } : {}),
    ...(parts.tag !== undefined ? { tag: parts.tag } : {}),
  })
  return { ...parts, key }
}

function parseArtifactUrl(raw: string): ArtifactRef | undefined {
  const trimmed = trimTrailingPunctuation(raw)
  let u: URL
  try {
    u = new URL(trimmed)
  } catch {
    return undefined
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
  const origin = u.origin
  const host = u.host.toLowerCase()
  const pathname = u.pathname

  // GitHub Pull Request: /owner/repo/pull/<number>(/files|/commits...)?
  let m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/.*)?\/?$/.exec(pathname)
  if (m) {
    const repo = `${m[1]}/${m[2]}`
    const number = Number(m[3])
    if (Number.isFinite(number) && number > 0) {
      return makeRef({
        provider: 'github',
        kind: 'pr',
        origin,
        host,
        repo,
        number,
        label: `PR #${number}`,
        url: `${origin}/${repo}/pull/${number}`,
      })
    }
    return undefined
  }

  // GitLab Merge Request: /<group>/.../<project>/-/merge_requests/<iid>
  m = /^\/(.+?)\/-\/merge_requests\/(\d+)(?:\/.*)?\/?$/.exec(pathname)
  if (m) {
    const repo = m[1]
    const iid = Number(m[2])
    if (Number.isFinite(iid) && iid > 0) {
      return makeRef({
        provider: 'gitlab',
        kind: 'mr',
        origin,
        host,
        repo,
        number: iid,
        label: `MR !${iid}`,
        url: `${origin}/${repo}/-/merge_requests/${iid}`,
      })
    }
    return undefined
  }

  // GitHub Release: /owner/repo/releases/tag/<tag>
  m = /^\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)$/.exec(pathname)
  if (m) {
    const repo = `${m[1]}/${m[2]}`
    const rawTag = m[3].replace(/\/+$/, '')
    if (!rawTag) return undefined
    const tag = safeDecode(rawTag)
    return makeRef({
      provider: 'github',
      kind: 'release',
      origin,
      host,
      repo,
      tag,
      label: `Release ${tag}`,
      url: `${origin}/${repo}/releases/tag/${rawTag}`,
    })
  }

  // GitLab Release: /<group>/.../<project>/-/releases/<tag>
  m = /^\/(.+?)\/-\/releases\/(.+)$/.exec(pathname)
  if (m) {
    const repo = m[1]
    const rawTag = m[2].replace(/\/+$/, '')
    if (!rawTag) return undefined
    const tag = safeDecode(rawTag)
    return makeRef({
      provider: 'gitlab',
      kind: 'release',
      origin,
      host,
      repo,
      tag,
      label: `Release ${tag}`,
      url: `${origin}/${repo}/-/releases/${rawTag}`,
    })
  }

  return undefined
}

export function extractArtifactRefsFromText(text: string): ArtifactRef[] {
  const src = String(text ?? '')
  if (!src) return []
  const urlPattern = /https?:\/\/[^\s<>"'`\u3000-\u303F\uFF00-\uFFEF]+/gi
  const deduped = new Map<string, ArtifactRef>()
  let match: RegExpExecArray | null
  while ((match = urlPattern.exec(src)) !== null) {
    const ref = parseArtifactUrl(match[0])
    if (ref && !deduped.has(ref.key)) deduped.set(ref.key, ref)
  }
  return sortTaskArtifacts([...deduped.values()])
}

export function extractArtifactRefsFromTexts(texts: readonly string[]): ArtifactRef[] {
  return extractArtifactRefsFromText(texts.filter(t => typeof t === 'string' && t.length > 0).join('\n'))
}

function collectText(value: unknown, out: string[], depth: number, budget: { left: number }): void {
  if (depth > 4 || budget.left <= 0) return
  if (typeof value === 'string') {
    const s = value.slice(0, budget.left)
    budget.left -= s.length
    out.push(s)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out, depth + 1, budget)
    return
  }
  if (!value || typeof value !== 'object') return
  const obj = value as { text?: unknown; content?: unknown }
  if (typeof obj.text === 'string') collectText(obj.text, out, depth + 1, budget)
  if (obj.content !== undefined && obj.content !== obj.text) collectText(obj.content, out, depth + 1, budget)
}

/** Extract assistant/tool-result text from a session event; other event types yield ''. */
export function extractTextFromEvent(ev: { type?: string; data?: unknown }): string {
  if (!ev || (ev.type !== 'assistant/message' && ev.type !== 'tool/result')) return ''
  const data = ev.data as { message?: { content?: unknown } } | undefined
  const content = data?.message?.content
  if (content === undefined || content === null) return ''
  const out: string[] = []
  collectText(content, out, 0, { left: 100_000 })
  return out.join('\n')
}

/** Merge artifact lists by key: non-Unknown status wins, missing url/title/label backfills. */
export function mergeTaskArtifacts(lists: readonly (readonly TaskArtifact[])[]): TaskArtifact[] {
  const map = new Map<string, TaskArtifact>()
  for (const list of lists) {
    for (const a of list ?? []) {
      if (!a || !a.key) continue
      const prev = map.get(a.key)
      if (!prev) {
        map.set(a.key, { ...a })
        continue
      }
      const status = a.status && a.status !== 'Unknown' ? a.status : prev.status
      const url = a.url || prev.url
      const label = a.label || prev.label
      const title = a.title || prev.title
      map.set(a.key, {
        ...prev,
        ...a,
        status,
        url,
        label,
        ...(title ? { title } : {}),
      })
    }
  }
  return sortTaskArtifacts([...map.values()])
}
