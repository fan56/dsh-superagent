/**
 * Full Markdown session reports, soft-gate Proof-It-Works discovery/parsing,
 * safe artifact reading, and talk-like-human Track summary synthesis.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expandHome } from './config.ts'
import type {
  IssueQaTurn,
  LocalTrackRecord,
  ManagedSession,
  ProofArtifactRef,
  ProofReportSummary,
  ProofVerdict,
  SessionAcceptanceReport,
} from './types.ts'

const MAX_REPORT_CHARS = 200_000
const MAX_PROOF_TEXT_BYTES = 120 * 1024
const MAX_PROOF_IMAGE_BYTES = 4 * 1024 * 1024

const FALLBACK_TALK_LIKE_HUMAN = [
  '第一句说结论或结果。',
  '删掉开场白、收尾话和空泛总结。',
  '一句话只说一件事，用主动句。',
  '空词换成具体事实和数字。',
  '不加装饰性 emoji，不替原文编造原因或结论。',
  '代码、命令、路径、日志和报错原文逐字保留。',
  '保留风险提示、限制条件和未决问题。',
].join('\n')

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

/** Redact obvious secret tokens while preserving newlines, tables, and code blocks. */
export function redactMarkdownSecrets(markdown: string, maxChars = MAX_REPORT_CHARS): string {
  const redacted = String(markdown ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    .replace(/\b(glpat|ghp|gho|ghs|npm|sk|xoxb|xoxp|AIza)[_-]?[A-Za-z0-9_-]{12,}\b/g, '$1-[REDACTED]')
    .replace(/((?:token|api[_-]?key|password|secret)\s*[:=]\s*['"]?)[^\s'",;]{8,}/gi, '$1[REDACTED]')
  return redacted.length > maxChars
    ? `${redacted.slice(0, maxChars)}\n\n_(报告过长，已截取前 ${maxChars} 字符)_`
    : redacted
}

/** Load the bundled `skills/talk-like-human.md` instructions with YAML frontmatter stripped. */
export function loadTalkLikeHumanSkill(): string {
  try {
    const skillPath = fileURLToPath(new URL('../skills/talk-like-human.md', import.meta.url))
    if (!existsSync(skillPath)) return FALLBACK_TALK_LIKE_HUMAN
    const raw = readFileSync(skillPath, 'utf8')
    const stripped = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '').trim()
    return stripped || FALLBACK_TALK_LIKE_HUMAN
  } catch {
    return FALLBACK_TALK_LIKE_HUMAN
  }
}

export function getSessionReportPath(stateDir: string, ticketKey: string): string {
  const safe = String(ticketKey || 'session')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 48) || 'session'
  return path.join(stateDir, 'reports', `${safe}.md`)
}

export function writeSessionReport(stateDir: string, ticketKey: string, markdown: string): string {
  const filePath = getSessionReportPath(stateDir, ticketKey)
  const content = redactMarkdownSecrets(markdown)
  writeAtomic(filePath, content)
  return filePath
}

export function readSessionReportFile(reportFile?: string): string | undefined {
  if (!reportFile) return undefined
  try {
    if (!existsSync(reportFile)) return undefined
    return readFileSync(reportFile, 'utf8')
  } catch {
    return undefined
  }
}

function classifyArtifactKind(name: string): ProofArtifactRef['kind'] {
  const lower = name.toLowerCase()
  if (lower === 'report.md') return 'report'
  const ext = path.extname(lower)
  if (ext in IMAGE_MIME) return 'image'
  if (ext === '.log' || ext === '.txt' || ext === '.json' || ext === '.md' || ext === '.csv' || ext === '.out') return 'log'
  return 'other'
}

export function parseProofReportMarkdown(
  content: string,
  dir: string,
  reportPath: string,
  artifacts: ProofArtifactRef[],
  updatedAt: number,
): ProofReportSummary {
  const taskName = path.basename(dir)
  const gateMatch = content.match(/\bGate:\s*([A-Z][A-Z _-]*?)(?:\s*\||\r?\n|$)/i)
  const resultMatch = content.match(/\bResult:\s*([A-Z][A-Z _-]*?)(?:\s*\||\r?\n|$)/i)
  const profileMatch = content.match(/\bProfile:\s*([A-Z0-9+, /_-]+?)(?:\s*\||\r?\n|$)/i)
  const refMatch = content.match(/\bChange ref:\s*([^\s|\r\n]+)/i)

  const gate = gateMatch?.[1]?.trim().toUpperCase()
  const result = resultMatch?.[1]?.trim().toUpperCase()
  const profile = profileMatch?.[1]?.trim()
  const changeRef = refMatch?.[1]?.trim()

  let assertionsTotal: number | undefined
  let assertionsPassed: number | undefined
  let assertionsFailed: number | undefined
  let assertionsPendingUser: number | undefined

  const totalMatch = content.match(/Assertion total\s+N:\s*(\d+)/i)
  if (totalMatch) assertionsTotal = Number(totalMatch[1])

  const statusLineMatch = content.match(/Assertion status:\s*(.+)/i)
  if (statusLineMatch) {
    const parts = statusLineMatch[1].split('|').map(s => s.trim()).filter(Boolean)
    let passed = 0
    let failed = 0
    let pending = 0
    for (const part of parts) {
      const m = part.match(/:\s*([A-Z _-]+)$/i)
      if (!m) continue
      const st = m[1].trim().toUpperCase()
      if (st === 'PASS' || st === 'PASS-BY-USER') passed++
      else if (st === 'USER-JUDGMENT') pending++
      else if (st === 'FAIL' || st === 'NOT RUN' || st === 'BLOCKED' || st === 'UNAVAILABLE') failed++
    }
    if (passed + failed + pending > 0) {
      assertionsPassed = passed
      assertionsFailed = failed
      assertionsPendingUser = pending
      assertionsTotal ??= passed + failed + pending
    }
  }

  return {
    dir,
    reportPath,
    taskName,
    ...(gate ? { gate } : {}),
    ...(result ? { result } : {}),
    ...(profile ? { profile } : {}),
    ...(changeRef ? { changeRef } : {}),
    ...(assertionsTotal !== undefined ? { assertionsTotal } : {}),
    ...(assertionsPassed !== undefined ? { assertionsPassed } : {}),
    ...(assertionsFailed !== undefined ? { assertionsFailed } : {}),
    ...(assertionsPendingUser !== undefined ? { assertionsPendingUser } : {}),
    artifacts,
    updatedAt,
  }
}

function collectCandidateProofDirs(session: ManagedSession, workspaceCwd?: string): string[] {
  const out: string[] = []
  const pushUnique = (p?: string) => {
    if (!p) return
    const resolved = path.resolve(p)
    if (!out.includes(resolved) && existsSync(resolved)) out.push(resolved)
  }
  pushUnique(session.worktree?.path ? path.join(session.worktree.path, '.proof') : undefined)
  pushUnique(workspaceCwd ? path.join(workspaceCwd, '.proof') : undefined)
  return out
}

export function getAllowedProofDirsForSession(session: ManagedSession, workspaceCwd?: string): string[] {
  const dirs = new Set<string>()
  if (session.acceptance?.proof?.dir) dirs.add(path.resolve(session.acceptance.proof.dir))
  for (const root of collectCandidateProofDirs(session, workspaceCwd)) {
    dirs.add(root)
  }
  return [...dirs]
}

export function discoverProofForSession(
  session: ManagedSession,
  workspaceCwd?: string,
  extraProofRoots?: string[],
): ProofReportSummary | undefined {
  const localRoots = collectCandidateProofDirs(session, workspaceCwd)
  const globalRoots = (extraProofRoots ?? [path.join(homedir(), '.dsh', 'proof')])
    .map(p => path.resolve(p))
    .filter(p => existsSync(p) && !localRoots.includes(p))
  if (localRoots.length === 0 && globalRoots.length === 0) return undefined

  const ticketLower = (session.ticketKey || '').toLowerCase()
  const ticketCompact = ticketLower.replace('-', '')
  const trackLower = (session.trackId || '').toLowerCase()
  const sinceTs = (session.startedAt ?? session.createdAt ?? 0) - 5_000
  const candidates: Array<{ dir: string; reportPath: string; mtimeMs: number; score: number }> = []

  const scanRoot = (proofRoot: string, requireTicketMatch: boolean) => {
    let entries: string[] = []
    try {
      entries = readdirSync(proofRoot)
    } catch {
      return
    }
    for (const entry of entries) {
      const subDir = path.join(proofRoot, entry)
      const reportPath = path.join(subDir, 'report.md')
      try {
        if (!statSync(subDir).isDirectory() || !existsSync(reportPath)) continue
        const st = statSync(reportPath)
        const nameLower = entry.toLowerCase()
        const matchesTicket = Boolean(
          ticketLower && (nameLower.includes(ticketLower) || (ticketCompact && nameLower.includes(ticketCompact))),
        )
        if (!matchesTicket) {
          const otherKeyMatch = nameLower.match(/(?:^|[^a-z0-9])((?:t|trk)-?\d+)(?:$|[^a-z0-9])/)
          if (otherKeyMatch) {
            const foundKey = otherKeyMatch[1]
            const trackCompact = trackLower.replace('-', '')
            const matchesTrack = Boolean(trackLower && (foundKey === trackLower || (trackCompact && foundKey === trackCompact)))
            if (!matchesTrack) continue
          }
        }
        const matchesTime = sinceTs > 0 && st.mtimeMs >= sinceTs
        const mustMatchTicket = requireTicketMatch || session.turns === 0
        if (mustMatchTicket ? !matchesTicket : (!matchesTicket && !matchesTime)) continue
        const score = (matchesTicket ? (mustMatchTicket ? 9 : 10) : 0) + (matchesTime ? 2 : 0)
        candidates.push({ dir: path.resolve(subDir), reportPath: path.resolve(reportPath), mtimeMs: st.mtimeMs, score })
      } catch {
        continue
      }
    }
  }

  for (const r of localRoots) scanRoot(r, false)
  for (const r of globalRoots) scanRoot(r, true)

  if (candidates.length === 0) return undefined
  candidates.sort((a, b) => (b.score - a.score) || (b.mtimeMs - a.mtimeMs))
  const best = candidates[0]

  let content = ''
  try {
    content = readFileSync(best.reportPath, 'utf8')
  } catch {
    return undefined
  }

  const artifacts: ProofArtifactRef[] = []
  try {
    for (const name of readdirSync(best.dir).sort()) {
      const fullPath = path.join(best.dir, name)
      try {
        const st = statSync(fullPath)
        if (!st.isFile()) continue
        artifacts.push({
          name,
          path: path.resolve(fullPath),
          kind: classifyArtifactKind(name),
          sizeBytes: st.size,
        })
      } catch {
        continue
      }
    }
  } catch {
    // Non-fatal; report.md itself is still parsed.
  }

  return parseProofReportMarkdown(content, best.dir, best.reportPath, artifacts, Math.floor(best.mtimeMs))
}

export function evaluateSessionAcceptance(
  session: ManagedSession,
  markdown: string,
  workspaceCwd?: string,
): SessionAcceptanceReport {
  const now = Date.now()
  const hasCodeChanges = Boolean(
    session.worktree
    && ((session.worktree.unmergedCommits ?? 0) > 0 || (session.worktree.dirtyCount ?? 0) > 0),
  )
  if (session.state === 'failed' || (session.turns === 0 && Boolean(session.error))) {
    return {
      verdict: 'fail',
      verdictLabel: '执行异常',
      verdictReason: session.error || '会话异常终止（无有效产出）',
      ...(session.reportFile ? { reportFile: session.reportFile } : {}),
      hasCodeChanges,
      evaluatedAt: now,
    }
  }
  const proof = discoverProofForSession(session, workspaceCwd)
  if (proof) {
    const verdictToken = (proof.result || proof.gate || '').trim().toUpperCase()
    if (verdictToken === 'PASS' || verdictToken === 'PASS-BY-USER') {
      const counts = proof.assertionsTotal !== undefined
        ? `${proof.assertionsPassed ?? 0}/${proof.assertionsTotal} PASS`
        : 'Gate PASS'
      return {
        verdict: 'pass',
        verdictLabel: '已自证 PASS',
        verdictReason: `已找到 Proof 报告（${counts}）`,
        ...(session.reportFile ? { reportFile: session.reportFile } : {}),
        hasCodeChanges,
        proof,
        evaluatedAt: now,
      }
    }
    if (verdictToken === 'PENDING USER' || verdictToken === 'FAIL-WAIVED') {
      return {
        verdict: 'attention',
        verdictLabel: verdictToken === 'FAIL-WAIVED' ? '已豁免风险' : '待人工拍板',
        verdictReason: verdictToken === 'FAIL-WAIVED'
          ? 'Proof 报告标记为 FAIL-WAIVED，请核对已豁免项'
          : 'Proof 报告存在待你拍板的人工判断项',
        ...(session.reportFile ? { reportFile: session.reportFile } : {}),
        hasCodeChanges,
        proof,
        evaluatedAt: now,
      }
    }
    if (verdictToken === 'FAIL' || verdictToken === 'BLOCKED' || verdictToken === 'UNAVAILABLE') {
      return {
        verdict: 'fail',
        verdictLabel: '门禁未通过',
        verdictReason: `Proof 门禁状态为 ${verdictToken}，建议打回补证`,
        ...(session.reportFile ? { reportFile: session.reportFile } : {}),
        hasCodeChanges,
        proof,
        evaluatedAt: now,
      }
    }
    return {
      verdict: 'attention',
      verdictLabel: '含 Proof 报告',
      verdictReason: '已发现 Proof 报告，未识别到标准 Gate/Result 结论',
      ...(session.reportFile ? { reportFile: session.reportFile } : {}),
      hasCodeChanges,
      proof,
      evaluatedAt: now,
    }
  }

  if (hasCodeChanges) {
    return {
      verdict: 'missing',
      verdictLabel: '缺少 Proof',
      verdictReason: '检测到代码改动，但未找到 .proof/*/report.md（可打回补证或手动确认）',
      ...(session.reportFile ? { reportFile: session.reportFile } : {}),
      hasCodeChanges,
      evaluatedAt: now,
    }
  }

  const text = markdown.trim()
  if (/🟡|⚠️|⚠|需要关注|存在风险|异常|失败|BLOCKED|FAIL/.test(text)) {
    return {
      verdict: 'attention',
      verdictLabel: '有关注项',
      verdictReason: '报告包含需关注或风险项，请查阅完整内容后确认',
      ...(session.reportFile ? { reportFile: session.reportFile } : {}),
      hasCodeChanges,
      evaluatedAt: now,
    }
  }

  if (text.length >= 120 && (/\|.+\|/.test(text) || /```/.test(text) || /\d+/.test(text))) {
    return {
      verdict: 'pass',
      verdictLabel: '已完成 · 含实测记录',
      verdictReason: '报告包含完整输出与实测数据',
      ...(session.reportFile ? { reportFile: session.reportFile } : {}),
      hasCodeChanges,
      evaluatedAt: now,
    }
  }

  return {
    verdict: 'attention',
    verdictLabel: '待核对',
    verdictReason: '请查阅完整报告后确认是否完成',
    ...(session.reportFile ? { reportFile: session.reportFile } : {}),
    hasCodeChanges,
    evaluatedAt: now,
  }
}

export function readProofArtifactFile(
  allowedProofDirs: string[],
  targetPath: string,
): { kind: ProofArtifactRef['kind']; name: string; content?: string; mimeType?: string; dataUrl?: string } {
  const resolved = path.resolve(targetPath)
  const allowed = allowedProofDirs.some((rawDir) => {
    const dir = path.resolve(rawDir)
    return resolved === dir || resolved.startsWith(dir + path.sep)
  })
  if (!allowed) {
    throw new Error('Access denied: file is outside allowed .proof/ directories')
  }
  if (!existsSync(resolved)) {
    throw new Error(`Artifact not found: ${path.basename(resolved)}`)
  }
  const st = statSync(resolved)
  if (!st.isFile()) {
    throw new Error('Artifact path is not a regular file')
  }
  const name = path.basename(resolved)
  const ext = path.extname(name).toLowerCase()
  const kind = classifyArtifactKind(name)

  if (ext in IMAGE_MIME) {
    if (st.size > MAX_PROOF_IMAGE_BYTES) {
      throw new Error(`Image too large (${Math.round(st.size / 1024)} KB, limit 4 MB)`)
    }
    const buf = readFileSync(resolved)
    const mimeType = IMAGE_MIME[ext]
    return { kind: 'image', name, mimeType, dataUrl: `data:${mimeType};base64,${buf.toString('base64')}` }
  }

  const rawBuf = readFileSync(resolved)
  const slice = rawBuf.length > MAX_PROOF_TEXT_BYTES ? rawBuf.subarray(0, MAX_PROOF_TEXT_BYTES) : rawBuf
  let content = redactMarkdownSecrets(slice.toString('utf8'), MAX_PROOF_TEXT_BYTES)
  if (rawBuf.length > MAX_PROOF_TEXT_BYTES) {
    content += `\n\n_(文件共 ${Math.round(rawBuf.length / 1024)} KB，已截取前 120 KB)_`
  }
  return { kind, name, content }
}

export type ReportArtifactKind = 'image' | 'html' | 'markdown' | 'text' | 'binary'

export interface ReportArtifactPayload {
  kind: ReportArtifactKind
  name: string
  resolvedPath: string
  sizeBytes: number
  mimeType?: string
  dataUrl?: string
  content?: string
  truncated?: boolean
}

const REPORT_IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
}

const REPORT_TEXT_EXTS = new Set([
  '.txt', '.log', '.out', '.err', '.json', '.jsonl', '.ndjson',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.cfg', '.env',
  '.csv', '.tsv', '.xml', '.css', '.scss', '.less',
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.py', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.cs', '.php',
  '.sh', '.bash', '.zsh', '.fish', '.ps1', '.sql', '.graphql', '.gql',
  '.diff', '.patch', '.lock', '.sum', '.mod',
])

const REPORT_EXTENSIONLESS_TEXT_NAMES = new Set([
  'makefile', 'dockerfile', 'license', 'readme', 'changelog', 'contributing',
  'procfile', 'gemfile', 'rakefile', 'justfile', 'vagrantfile', 'notice', 'authors',
])

const MAX_REPORT_IMAGE_BYTES = 10 * 1024 * 1024
const MAX_REPORT_HTML_BYTES = 5 * 1024 * 1024
const MAX_REPORT_TEXT_BYTES = 512 * 1024
const MAX_UNKNOWN_TEXT_SNIFF_BYTES = 256 * 1024

function isContainedIn(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep)
}

function stripUrlQueryAndHash(raw: string): string {
  const hashIdx = raw.indexOf('#')
  const noHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw
  const queryIdx = noHash.indexOf('?')
  return queryIdx >= 0 ? noHash.slice(0, queryIdx) : noHash
}

function safeDecodeUriComponent(raw: string): string | undefined {
  if (!raw.includes('%')) return undefined
  try {
    const decoded = decodeURIComponent(raw)
    return decoded !== raw ? decoded : undefined
  } catch {
    return undefined
  }
}

function canonicalizeRoots(roots: string[]): { lexical: string[]; real: string[] } {
  const lexicalSet = new Set<string>()
  const realSet = new Set<string>()
  for (const raw of roots) {
    if (!raw || !raw.trim()) continue
    const lex = path.resolve(raw)
    lexicalSet.add(lex)
    try {
      if (existsSync(lex)) realSet.add(realpathSync(lex))
      else realSet.add(lex)
    } catch {
      realSet.add(lex)
    }
  }
  return { lexical: [...lexicalSet], real: [...realSet] }
}

export function resolveReportArtifactPath(
  allowedRoots: string[],
  targetPath: string,
  baseDirs: string[] = [],
): string {
  const raw = String(targetPath ?? '').trim()
  if (!raw) throw new Error('Artifact path is empty')
  if (raw.includes('\0')) throw new Error('Artifact path contains null byte')

  let cleaned = stripUrlQueryAndHash(raw)
  if (!cleaned) throw new Error('Artifact path is empty')

  if (/^file:\/\//i.test(cleaned)) {
    try {
      // Preserve fileURLToPath handling of percent-encoding and localhost URLs
      const fileUrl = new URL(cleaned)
      fileUrl.search = ''
      fileUrl.hash = ''
      cleaned = fileURLToPath(fileUrl)
    } catch (err) {
      throw new Error(`Invalid file URL: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  cleaned = expandHome(cleaned)
  if (cleaned.includes('\0')) throw new Error('Artifact path contains null byte')

  const { lexical: lexRoots, real: realRoots } = canonicalizeRoots(allowedRoots)
  const decodedCleaned = safeDecodeUriComponent(cleaned)
  const variants = decodedCleaned ? [cleaned, decodedCleaned] : [cleaned]

  const isWithinAllowedLexOrReal = (p: string): boolean => (
    lexRoots.some(r => isContainedIn(p, r)) || realRoots.some(r => isContainedIn(p, r))
  )

  let chosen: string
  if (path.isAbsolute(cleaned) || (decodedCleaned && path.isAbsolute(decodedCleaned))) {
    const absCandidates = variants.map(v => path.resolve(v))
    chosen = absCandidates.find(c => existsSync(c)) ?? absCandidates[0]
  } else {
    const relBases = baseDirs.filter(b => Boolean(b && b.trim())).map(b => path.resolve(b))
    let matched: string | undefined
    for (const base of relBases) {
      for (const v of variants) {
        const cand = path.resolve(base, v)
        if (existsSync(cand) && isWithinAllowedLexOrReal(cand)) {
          matched = cand
          break
        }
      }
      if (matched) break
    }
    chosen = matched ?? (relBases[0] ? path.resolve(relBases[0], cleaned) : path.resolve(cleaned))
  }

  // Check containment (lexical or canonical root) before checking existence to avoid
  // leaking file existence outside allowed roots while supporting symlinked roots (e.g. macOS /var -> /private/var).
  if (!isWithinAllowedLexOrReal(chosen)) {
    throw new Error('Access denied: file is outside allowed workspace directories')
  }

  if (!existsSync(chosen)) {
    throw new Error(`Artifact not found: ${path.basename(chosen)}`)
  }

  const realTarget = realpathSync(chosen)
  if (!realRoots.some(r => isContainedIn(realTarget, r))) {
    throw new Error('Access denied: file is outside allowed workspace directories')
  }

  const st = statSync(realTarget)
  if (!st.isFile()) {
    throw new Error('Artifact path is not a regular file')
  }
  return realTarget
}

export function readReportArtifactFile(
  allowedRoots: string[],
  targetPath: string,
  baseDirs: string[] = [],
): ReportArtifactPayload {
  const resolvedPath = resolveReportArtifactPath(allowedRoots, targetPath, baseDirs)
  const st = statSync(resolvedPath)
  const name = path.basename(resolvedPath)
  const ext = path.extname(name).toLowerCase()

  if (ext in REPORT_IMAGE_MIME) {
    if (st.size > MAX_REPORT_IMAGE_BYTES) {
      throw new Error(`Image too large (${Math.round(st.size / 1024)} KB, limit 10 MB)`)
    }
    const buf = readFileSync(resolvedPath)
    const mimeType = REPORT_IMAGE_MIME[ext]
    return {
      kind: 'image',
      name,
      resolvedPath,
      sizeBytes: st.size,
      mimeType,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    }
  }

  if (ext === '.html' || ext === '.htm') {
    if (st.size > MAX_REPORT_HTML_BYTES) {
      throw new Error(`HTML file too large (${Math.round(st.size / 1024)} KB, limit 5 MB)`)
    }
    const content = readFileSync(resolvedPath, 'utf8')
    return {
      kind: 'html',
      name,
      resolvedPath,
      sizeBytes: st.size,
      mimeType: 'text/html; charset=utf-8',
      content,
    }
  }

  if (ext === '.md' || ext === '.markdown' || ext === '.mdx') {
    const rawBuf = readFileSync(resolvedPath)
    const truncated = rawBuf.length > MAX_REPORT_TEXT_BYTES
    const slice = truncated ? rawBuf.subarray(0, MAX_REPORT_TEXT_BYTES) : rawBuf
    let content = redactMarkdownSecrets(slice.toString('utf8'), MAX_REPORT_TEXT_BYTES)
    if (truncated) {
      content += `\n\n_(文件共 ${Math.round(rawBuf.length / 1024)} KB，已截取前 512 KB)_`
    }
    return {
      kind: 'markdown',
      name,
      resolvedPath,
      sizeBytes: st.size,
      mimeType: 'text/markdown; charset=utf-8',
      content,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  const lowerName = name.toLowerCase()
  const isKnownText = REPORT_TEXT_EXTS.has(ext)
    || (!ext && REPORT_EXTENSIONLESS_TEXT_NAMES.has(lowerName))

  if (isKnownText) {
    const rawBuf = readFileSync(resolvedPath)
    const truncated = rawBuf.length > MAX_REPORT_TEXT_BYTES
    const slice = truncated ? rawBuf.subarray(0, MAX_REPORT_TEXT_BYTES) : rawBuf
    let content = redactMarkdownSecrets(slice.toString('utf8'), MAX_REPORT_TEXT_BYTES)
    if (truncated) {
      content += `\n\n_(文件共 ${Math.round(rawBuf.length / 1024)} KB，已截取前 512 KB)_`
    }
    return {
      kind: 'text',
      name,
      resolvedPath,
      sizeBytes: st.size,
      mimeType: 'text/plain; charset=utf-8',
      content,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  if (st.size <= MAX_UNKNOWN_TEXT_SNIFF_BYTES) {
    const rawBuf = readFileSync(resolvedPath)
    if (!rawBuf.includes(0)) {
      const content = redactMarkdownSecrets(rawBuf.toString('utf8'), MAX_REPORT_TEXT_BYTES)
      return {
        kind: 'text',
        name,
        resolvedPath,
        sizeBytes: st.size,
        mimeType: 'text/plain; charset=utf-8',
        content,
      }
    }
  }

  return {
    kind: 'binary',
    name,
    resolvedPath,
    sizeBytes: st.size,
    mimeType: 'application/octet-stream',
  }
}

export interface TrackSubReportInput {
  session: ManagedSession
  repo: string
  markdown: string
  acceptance: SessionAcceptanceReport
}

export function deriveOverallVerdict(items: TrackSubReportInput[]): ProofVerdict {
  if (items.some(it => it.acceptance.verdict === 'fail')) return 'fail'
  if (items.some(it => it.acceptance.verdict === 'missing')) return 'missing'
  if (items.some(it => it.acceptance.verdict === 'attention')) return 'attention'
  return 'pass'
}

function stripMdNoise(line: string): string {
  return line
    .replace(/^#{1,6}\s+/, '')
    .replace(/^[-*]\s+/, '')
    .replace(/^>\s?/, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Extract the real headline conclusion and up to 2 concrete findings from a Markdown report. */
export function extractReportExcerptFacts(markdown: string): { headline: string; findings: string[] } {
  const lines = String(markdown ?? '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim())
  let headline = ''

  // Prefer the first substantive line after a conclusion heading or inline conclusion label.
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw) continue
    if (/^(?:#{1,4}\s*)?(?:\d+\.\s*)?(?:检查结论|本服务结论|最终结论|总结|结论)/.test(stripMdNoise(raw))) {
      const inline = stripMdNoise(raw).replace(/^(?:\d+\.\s*)?(?:检查结论|本服务结论|最终结论|总结|结论)\s*[:：]\s*/, '').trim()
      if (inline.length >= 10) {
        headline = inline.slice(0, 160)
        break
      }
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        const next = lines[j]
        if (!next || next.startsWith('|') || next.startsWith('```') || /^---+$/.test(next)) continue
        const cleaned = stripMdNoise(next)
        if (cleaned.length >= 10) {
          headline = cleaned.slice(0, 160)
          break
        }
      }
      if (headline) break
    }
  }

  if (!headline) {
    for (const raw of lines) {
      if (!raw || raw.startsWith('#') || raw.startsWith('|') || raw.startsWith('```') || /^---+$/.test(raw)) continue
      const cleaned = stripMdNoise(raw)
      if (cleaned.length >= 12) {
        headline = cleaned.slice(0, 160)
        break
      }
    }
  }

  const findings: string[] = []
  const findingCue = /🟡|⚠️|⚠|风险|关注|异常|警告|失败|缺失|未找到|未配置|偏高|超时|阻塞|OOM|CrashLoop|Error|WARN|FAIL/
  for (const raw of lines) {
    if (!raw || raw.startsWith('```') || raw.startsWith('|---') || raw.startsWith('#')) continue
    if (!findingCue.test(raw)) continue
    const cleaned = stripMdNoise(raw).replace(/\|/g, ' ').replace(/\s+/g, ' ').trim()
    if (cleaned.length < 8 || cleaned === headline) continue
    if (!findings.includes(cleaned.slice(0, 140))) findings.push(cleaned.slice(0, 140))
    if (findings.length >= 2) break
  }

  return { headline, findings }
}

export function buildDeterministicTrackSummary(
  track: LocalTrackRecord,
  items: TrackSubReportInput[],
  fallbackReason?: string,
): { markdown: string; verdict: ProofVerdict } {
  const verdict = deriveOverallVerdict(items)
  const counts = {
    pass: items.filter(it => it.acceptance.verdict === 'pass').length,
    attention: items.filter(it => it.acceptance.verdict === 'attention').length,
    missing: items.filter(it => it.acceptance.verdict === 'missing').length,
    fail: items.filter(it => it.acceptance.verdict === 'fail').length,
  }
  const factsByItem = items.map(it => ({
    it,
    facts: extractReportExcerptFacts(it.markdown || it.session.lastSummary || ''),
  }))

  const leadParts: string[] = []
  if (counts.fail > 0) leadParts.push(`${counts.fail} 个门禁未通过`)
  if (counts.missing > 0) leadParts.push(`${counts.missing} 个缺 Proof`)
  if (counts.attention > 0) leadParts.push(`${counts.attention} 个有关注项`)
  if (counts.pass > 0) leadParts.push(`${counts.pass} 个通过`)

  const summaryBullets = factsByItem
    .map(({ it, facts }) => `- **${it.repo}**（${it.session.ticketKey}）：${facts.headline || it.acceptance.verdictReason}`)

  const lines: string[] = [
    '## 总结',
    '',
    `针对「${(track.requirement || track.title).replace(/\s+/g, ' ').slice(0, 100)}」：${items.length} 个子任务已完成执行（${leadParts.join('，')}）。`,
    '',
    ...summaryBullets,
  ]

  if (track.followUps && track.followUps.length > 0) {
    lines.push('', '### 追加跟进与追问结果', '')
    for (const fu of track.followUps) {
      lines.push(`- ${fu.text.replace(/\s+/g, ' ').trim()}`)
    }
  }

  lines.push(
    '',
    '## 重点风险与关注项',
    '',
  )

  const flaggedLines: string[] = []
  for (const { it, facts } of factsByItem) {
    if (it.acceptance.verdict === 'missing' || it.acceptance.verdict === 'fail') {
      flaggedLines.push(`- **${it.repo}**（${it.session.ticketKey}）：${it.acceptance.verdictReason}`)
    }
    for (const f of facts.findings) {
      flaggedLines.push(`- **${it.repo}**（${it.session.ticketKey}）：${f}`)
    }
  }
  if (flaggedLines.length > 0) {
    lines.push(...flaggedLines.slice(0, 14))
  } else {
    lines.push('各子报告中未检测到明显风险或阻塞项。')
  }

  lines.push(
    '',
    '## 各仓结论速览',
    '',
    '| 任务 | 仓库 | 验收状态 | Proof | 真实结论 |',
    '|---|---|---|---|---|',
  )

  for (const { it, facts } of factsByItem) {
    const proofCell = it.acceptance.proof ? `[查看 Proof](proof://${it.session.id})` : '—'
    const realSum = (facts.headline || it.session.lastSummary || it.acceptance.verdictReason || '—')
      .replace(/\|/g, '\\|')
      .replace(/\s+/g, ' ')
      .slice(0, 120)
    lines.push(`| [${it.session.ticketKey}](session://${it.session.id}) | ${it.repo} | ${it.acceptance.verdictLabel} | ${proofCell} | ${realSum} |`)
  }

  if (fallbackReason) {
    lines.push('', `> 注：本次未能连上总结模型（${fallbackReason}），以上为从各子报告自动提取的摘要。可在「设置」指定 Router 模型后点击「重新总结 (说人话)」。`)
  }

  return { markdown: lines.join('\n'), verdict }
}

export async function synthesizeTrackSummaryWithLlm(params: {
  track: LocalTrackRecord
  items: TrackSubReportInput[]
  callLlm: (prompt: string, systemPrompt?: string) => Promise<{ text: string; model: string } | undefined>
}): Promise<{ markdown: string; verdict: ProofVerdict; model: string; summaryFile: string }> {
  const { track, items, callLlm } = params
  const verdict = deriveOverallVerdict(items)
  const skillRules = loadTalkLikeHumanSkill()

  const subBlocks = items.map((it) => {
    const proofLink = it.acceptance.proof
      ? `[查看 Proof](proof://${it.session.id})`
      : '无'
    const reportBody = redactMarkdownSecrets(it.markdown || it.session.lastSummary || '（无内容）', 4000)
    return [
      `### ${it.session.ticketKey} — ${it.repo}`,
      `- sessionLink: [${it.session.ticketKey}](session://${it.session.id})`,
      `- 状态: ${it.acceptance.verdictLabel}（${it.acceptance.verdict}）`,
      `- Proof 链接: ${proofLink}`,
      `- 报告内容:`,
      reportBody,
    ].join('\n')
  }).join('\n\n---\n\n')

  const systemPrompt = [
    '你是 SuperAgent 的验收总报告编辑。你必须把多个子任务的技术报告真正综合提炼成一份给人看、能直接据此做决策的中文验收总结。',
    '',
    '写作风格必须严格遵守以下 talk-like-human 规则：',
    skillRules,
  ].join('\n')

  const followUps = track.followUps ?? []
  const recentQa = readQaHistory(getTrackQaPath(track.trackDir)).slice(-6)
  const qaBlock = recentQa
    .map(t => `${t.role === 'user' ? '用户追问' : '助手回答'}: ${redactMarkdownSecrets(t.content, 600)}`)
    .join('\n\n')

  const prompt = [
    `请根据用户的原始需求${followUps.length > 0 ? '以及全部追加问题与跟进要求' : ''}，综合下面 ${items.length} 个子任务的报告内容，写出一份完整的验收总结（严格遵守 talk-like-human 规则）。`,
    '',
    '输出结构要求（严格按顺序）：',
    '1. `## 总结`：',
    '   - 第一句直接回答用户的原始需求问题（写清整体现状和明确结论）。',
    '   - 紧接着用 1 到 3 段或精炼要点综合提炼所有子任务查到的真实事实（例如哪些服务正常、版本/副本/关键指标情况、主要发现的共性问题）。',
    ...(followUps.length > 0
      ? ['   - 必须逐条明确回答「追加问题与跟进要求」中的每一项，写清最新核查/修复后的结论与依据。']
      : []),
    '   - 严禁只写「共 N 个子任务，M 个需关注」这种空壳统计句，不要把总结甩回给用户自己翻子报告。',
    '2. `## 重点风险与关注项`：',
    '   - 把各子报告里的真实问题、异常指标、配置偏差、未完成的验证、缺 Proof 等合并去重，写明具体仓库/服务名、数字和原因。',
    '   - 如果没有阻塞项，直接写明「没有阻塞项」。',
    '3. `## 各仓结论速览`：',
    '   - 输出 Markdown 表格，列为：任务 | 仓库 | 验收状态 | Proof | 真实结论。',
    '   - 任务列使用提供的 sessionLink（例如 `[T-12](session://...)`）。',
    '   - 有 Proof 的必须原样保留 `[查看 Proof](proof://<sessionId>)`；没有的写 `—`。',
    '   - 真实结论列写该仓查到的实际结论，严禁写「报告包含需关注或风险项」这种套话。',
    '4. `## 是否建议关闭`：',
    '   - 用 1 到 2 句话给出明确建议（可以关闭 / 暂不建议关闭）以及具体下一步。',
    '',
    '硬约束：',
    '- 严禁编造子报告中没有的数字、结论或原因；不确定就写不确定并说明缺什么信息。',
    '- 不加开场白、收尾客套话或装饰性 emoji。',
    '',
    `## 原始需求（${track.id}）`,
    track.requirement || track.title,
    ...(followUps.length > 0
      ? ['', '## 追加问题与跟进要求', ...followUps.map((fu, i) => `${i + 1}. (${new Date(fu.createdAt).toISOString()}) ${fu.text.trim()}`)]
      : []),
    ...(qaBlock ? ['', '## 近期验收追问', qaBlock] : []),
    '',
    '## 各子任务报告',
    subBlocks,
  ].join('\n')

  let markdown = ''
  let model = 'deterministic'
  let fallbackReason = ''
  try {
    const res = await callLlm(prompt, systemPrompt)
    const text = res?.text?.trim()
    if (text && text.length >= 20) {
      markdown = redactMarkdownSecrets(text)
      model = res?.model || 'llm'
    } else {
      fallbackReason = '模型返回空内容'
    }
  } catch (err) {
    fallbackReason = err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120)
  }

  if (!markdown) {
    markdown = buildDeterministicTrackSummary(track, items, fallbackReason).markdown
  }

  const summaryFile = path.join(track.trackDir, 'SUMMARY.md')
  writeAtomic(summaryFile, markdown)
  return { markdown, verdict, model, summaryFile }
}

const MAX_QA_TURNS = 40

export function getTrackQaPath(trackDir: string): string {
  return path.join(trackDir, 'QA.json')
}

export function getSessionQaPath(stateDir: string, ticketKey: string): string {
  const safe = String(ticketKey || 'session')
    .replace(/[^a-zA-Z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 48) || 'session'
  return path.join(stateDir, 'reports', `${safe}.qa.json`)
}

export function readQaHistory(qaFile: string): IssueQaTurn[] {
  try {
    if (!existsSync(qaFile)) return []
    const parsed = JSON.parse(readFileSync(qaFile, 'utf8'))
    return Array.isArray(parsed) ? parsed.filter(t => t && typeof t.content === 'string') : []
  } catch {
    return []
  }
}

export function appendQaTurns(qaFile: string, newTurns: IssueQaTurn[]): IssueQaTurn[] {
  const existing = readQaHistory(qaFile)
  const merged = [...existing, ...newTurns].slice(-MAX_QA_TURNS)
  writeAtomic(qaFile, JSON.stringify(merged, null, 2))
  return merged
}

function buildDeterministicQaFallback(params: {
  issueKey: string
  items: TrackSubReportInput[]
  question: string
}): string {
  const { issueKey, items } = params
  const counts = {
    pass: items.filter(it => it.acceptance.verdict === 'pass').length,
    attention: items.filter(it => it.acceptance.verdict === 'attention').length,
    missing: items.filter(it => it.acceptance.verdict === 'missing').length,
    fail: items.filter(it => it.acceptance.verdict === 'fail').length,
  }
  const canClose = counts.fail === 0 && counts.missing === 0 && counts.attention === 0
  const lines: string[] = [
    canClose
      ? `${issueKey} 当前没有未通过、缺 Proof 或关注项，按现有报告可以关闭。`
      : `${issueKey} 暂不建议直接关闭。共 ${items.length} 个子任务：${counts.pass} 个通过，${counts.attention} 个有关注项，${counts.missing} 个缺 Proof，${counts.fail} 个门禁未通过。`,
    '',
    '当前没有可用的总结模型，下面只列出现有报告里的硬事实：',
  ]
  for (const it of items) {
    const proofLink = it.acceptance.proof ? ` · [查看 Proof](proof://${it.session.id})` : ''
    lines.push(`- [${it.session.ticketKey}](session://${it.session.id})（${it.repo}）：${it.acceptance.verdictLabel}，${it.acceptance.verdictReason}${proofLink}`)
  }
  if (!canClose) {
    lines.push('', '如需补齐证据或继续修复，把输入框切换到「派回执行」并写清要求。')
  }
  return lines.join('\n')
}

export function parseQaActionDirective(raw: string): {
  text: string
  dispatch?: { targetRepos: string[]; mandate: string }
} {
  const input = String(raw ?? '')
  const re = /<!--\s*SUPERAGENT_ACTION\s*:\s*(\{[\s\S]*?\})\s*-->/gi
  let dispatch: { targetRepos: string[]; mandate: string } | undefined
  let match: RegExpExecArray | null
  while ((match = re.exec(input)) !== null) {
    try {
      const parsed = JSON.parse(match[1]) as {
        action?: unknown
        targetRepos?: unknown
        mandate?: unknown
      }
      if (parsed && parsed.action === 'dispatch') {
        const mandate = typeof parsed.mandate === 'string' ? parsed.mandate.trim() : ''
        const targetRepos = Array.isArray(parsed.targetRepos)
          ? parsed.targetRepos.filter((r): r is string => typeof r === 'string' && r.trim().length > 0).map(r => r.trim())
          : []
        if (mandate) {
          dispatch = { targetRepos, mandate }
        }
      }
    } catch {
      // Ignore malformed directive JSON and still strip the tag.
    }
  }
  const text = input.replace(re, '').trim()
  return dispatch ? { text, dispatch } : { text }
}

export function extractSummaryLead(markdown: string, maxChars = 600): string {
  const raw = String(markdown ?? '').replace(/\r\n/g, '\n').trim()
  if (!raw) return ''
  const secMatch = raw.match(/(?:^|\n)##\s+总结\s*\n([\s\S]*?)(?=\n##\s+|$)/)
  const body = (secMatch?.[1] ?? raw).trim()
  if (body.length <= maxChars) return body
  return `${body.slice(0, maxChars).trim()}…`
}

export async function answerIssueQuestionWithLlm(params: {
  issueKey: string
  title: string
  requirement: string
  summaryMarkdown?: string
  items: TrackSubReportInput[]
  history: IssueQaTurn[]
  question: string
  allowDispatch?: boolean
  availableRepos?: string[]
  callLlm: (prompt: string, systemPrompt?: string) => Promise<{ text: string; model: string } | undefined>
}): Promise<{
  answer: string
  model: string
  dispatch?: { targetRepos: string[]; mandate: string }
}> {
  const {
    issueKey,
    title,
    requirement,
    summaryMarkdown,
    items,
    history,
    question,
    allowDispatch = true,
    availableRepos,
    callLlm,
  } = params
  const skillRules = loadTalkLikeHumanSkill()
  const subContext = items.map((it) => {
    const proofLink = it.acceptance.proof ? `[查看 Proof](proof://${it.session.id})` : '无'
    const proofExcerpt = it.acceptance.proof?.reportPath
      ? redactMarkdownSecrets(readSessionReportFile(it.acceptance.proof.reportPath) || '', 2000)
      : ''
    const reportExcerpt = redactMarkdownSecrets(it.markdown || it.session.lastSummary || '（无报告）', 3000)
    return [
      `### ${it.session.ticketKey} — ${it.repo}`,
      `- sessionLink: [${it.session.ticketKey}](session://${it.session.id})`,
      `- 状态: ${it.acceptance.verdictLabel}（${it.acceptance.verdict}）`,
      `- 原因: ${it.acceptance.verdictReason}`,
      `- Proof 链接: ${proofLink}`,
      ...(proofExcerpt ? ['- Proof 报告原文摘录:', proofExcerpt] : []),
      '- 子任务报告内容:',
      reportExcerpt,
    ].join('\n')
  }).join('\n\n---\n\n')

  const recentHistory = history.slice(-6).map(t => `${t.role === 'user' ? '用户' : '助手'}: ${redactMarkdownSecrets(t.content, 600)}`).join('\n\n')
  const repoList = (availableRepos && availableRepos.length > 0 ? availableRepos : items.map(it => it.repo))
    .map(r => r.trim())
    .filter(Boolean)

  const dispatchInstructions = allowDispatch
    ? [
      '',
      '## 自动派单判断（重要）',
      '- 如果现有子任务报告、总结或 Proof **已经包含**回答问题所需的证据，请直接回答，**不要**输出任何动作指令。',
      '- 如果现有报告**没有覆盖**用户的问题，或者用户要求核查实时状态、检查代码、修复问题、补充 Proof，请先用 1～2 句简洁说明缺失什么以及正在自动派发跟进任务去核查，然后在回答**最后一行**单独输出：',
      '  `<!--SUPERAGENT_ACTION:{"action":"dispatch","targetRepos":["repo-from-list"],"mandate":"具体要核查或解决的清晰指令"}-->`',
      `- 可选仓库列表（targetRepos 请从中精确挑选；如果跨仓或不确定则填 []）：${repoList.length > 0 ? repoList.join(', ') : '（无）'}`,
    ]
    : []

  const prompt = [
    `你是 SuperAgent 的 Issue 验收助手。用户正在查看 ${issueKey}「${title}」，想通过提问判断是否可以关闭这个 Issue。`,
    '',
    '写作风格必须严格遵守 talk-like-human 规则：',
    skillRules,
    '',
    '回答约束：',
    '1. 第一句直接回答用户问题，给出明确结论（例如可以关闭 / 暂不建议关闭 / 报告里没覆盖）。',
    '2. 只依据下面提供的报告和 Proof 原文作答，严禁编造数据、结论或原因。报告没提到的信息直接说「现有报告里没有」。',
    '3. 引用某个子任务或 Proof 时保留可点击链接 `[T-n](session://<sessionId>)` 和 `[查看 Proof](proof://<sessionId>)`。',
    allowDispatch
      ? '4. 如果判断需要派单核查，按下方「自动派单判断」在末尾附上一行动作指令；否则直接收尾。'
      : '4. 如果发现缺证据、未决风险或未完成项，最后用一句话说明建议切换到「直接派单」补充什么。',
    '5. 不加开场白、客套话或装饰性 emoji。',
    ...dispatchInstructions,
    '',
    `## 原始需求`,
    requirement || title,
    '',
    ...(summaryMarkdown ? ['## 当前总结报告', redactMarkdownSecrets(summaryMarkdown, 3000), ''] : []),
    '## 各子任务报告与 Proof',
    subContext,
    ...(recentHistory ? ['', '## 近期问答记录', recentHistory] : []),
    '',
    '## 用户当前提问',
    question.trim(),
  ].join('\n')

  const systemPrompt = [
    `你是 SuperAgent 的 Issue 验收助手。用户正在查看 ${issueKey}「${title}」，想通过提问判断是否可以关闭这个 Issue。`,
    '',
    '写作风格必须严格遵守以下 talk-like-human 规则：',
    skillRules,
  ].join('\n')

  try {
    const res = await callLlm(prompt, systemPrompt)
    const text = res?.text?.trim()
    if (text && text.length >= 6) {
      const parsed = parseQaActionDirective(text)
      const cleaned = parsed.text || (parsed.dispatch ? '现有报告未覆盖该问题，已自动派发子任务前往核查。' : text)
      return {
        answer: redactMarkdownSecrets(cleaned),
        model: res?.model || 'llm',
        ...(allowDispatch && parsed.dispatch ? { dispatch: parsed.dispatch } : {}),
      }
    }
  } catch {
    // Fall through to deterministic answer.
  }

  return {
    answer: buildDeterministicQaFallback({ issueKey, items, question }),
    model: 'deterministic',
  }
}
