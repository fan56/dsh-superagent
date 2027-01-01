/**
 * Worker shell guard: blocks raw outbound comments / merges / releases issued via
 * `gh` / `glab`, while keeping read-only queries available.
 *
 * The runtime registers this as a tool pre-execute guard for Worker sessions so a
 * worker can never bypass Outbox markers or the controlled merge/release service.
 *
 * Design (B1 fix):
 * - The command string is tokenized (quotes, operators, redirections, command
 *   substitutions `$(...)` / backticks / process substitutions, heredoc bodies).
 * - Every simple command is resolved recursively through shell wrappers
 *   (`sh -c`, `bash -lc`, `pwsh -Command`, `eval`, `env`, `command`, `xargs`,
 *   `find -exec`, ...) and environment-assignment prefixes, then checked by
 *   command *basename* (absolute paths / `.exe` / Windows paths included).
 * - `writeAccess=false` (read-only Tickets) is a strict allowlist: only known
 *   read-only commands pass; any redirection to a file, interpreter, script
 *   execution, file mutation or remote write is rejected. There is no
 *   "command string contains ticket/report" escape hatch anymore.
 * - Arbitrary/unknown forms fail closed (deny), never open.
 */

export interface GuardDecision {
  allowed: boolean
  reason?: string
}

export const COMMAND_GUARD_MESSAGE =
  '请改用 SuperAgent 提供的回复/上报工具（会自动附加归属与幂等 marker，并经授权检查）；禁止直接裸 gh / glab 外发评论、合并、关闭 Issue、创建/修改 label 或发布。合并只能通过受控的 superagent_request_merge（需用户授权）。'

export const READ_ONLY_GUARD_MESSAGE =
  'writeAccess=false：当前 Ticket 为只读（分析/调研）模式，只允许只读查询命令；禁止修改文件、执行脚本/解释器、git 写操作（add/commit/push/checkout -b 等）、重定向写文件或在远端创建内容。'

const MAX_DEPTH = 8

/**
 * True when any short-option token (single leading `-`, not `--`) contains one of
 * the given flag letters, including bundled clusters like `-ao`, `-uo`, `-Pi`.
 * Long options (`--oneline`, `--output=...`) are intentionally NOT matched here.
 */
function shortOptionHasFlag(args: string[], flags: string): boolean {
  for (const a of args) {
    if (!a.startsWith('-') || a.startsWith('--') || a.length < 2) continue
    const letters = a.slice(1)
    for (const ch of flags) {
      if (letters.includes(ch)) return true
    }
  }
  return false
}

interface Redirect {
  op: string
  target: string
  writes: boolean
}

interface SimpleCommand {
  words: string[]
  redirects: Redirect[]
}

interface ParsedCommand {
  commands: SimpleCommand[]
  substitutions: string[]
  parseError?: string
}

type Token =
  | { kind: 'word'; value: string }
  | { kind: 'control'; value: string }
  | { kind: 'redir'; value: string }
  | { kind: 'sub' }
  | { kind: 'arith' }
  | { kind: 'dup' }

interface Heredoc {
  delim: string
  strip: boolean
}

function deny(reason: string): GuardDecision {
  // Every denial points the Worker at the structured SuperAgent path.
  if (reason.includes('SuperAgent')) return { allowed: false, reason }
  return { allowed: false, reason: `${reason} ${COMMAND_GUARD_MESSAGE}` }
}

/**
 * Tokenizes a shell-like command string without executing anything.
 * Handles single/double quotes, backslash escapes, command substitutions,
 * backticks, process substitutions, redirections, control operators, comments
 * and heredoc bodies (which are skipped, never treated as commands).
 */
function tokenize(raw: string): ParsedCommand {
  const tokens: Token[] = []
  const substitutions: string[] = []
  const heredocs: Heredoc[] = []
  let parseError: string | undefined
  let word = ''
  let hasWord = false
  let pendingHeredoc: '<<' | '<<-' | null = null

  const emitWord = () => {
    if (!hasWord) return
    tokens.push({ kind: 'word', value: word })
    if (pendingHeredoc) {
      heredocs.push({ delim: word, strip: pendingHeredoc === '<<-' })
      pendingHeredoc = null
    }
    word = ''
    hasWord = false
  }

  /** Reads a balanced region starting after the opening delimiter; returns content + next index. */
  const readBalanced = (start: number, open: '(' | '`', initialDepth = 1): { content: string; next: number } => {
    let depth = initialDepth
    let j = start
    let quote: string | null = null
    let content = ''
    while (j < raw.length) {
      const c = raw[j]
      if (quote) {
        content += c
        if (c === '\\' && j + 1 < raw.length) { content += raw[j + 1]; j += 2; continue }
        if (c === quote) quote = null
        j++
        continue
      }
      if (c === '\\' && j + 1 < raw.length) { content += c + raw[j + 1]; j += 2; continue }
      if (c === '"' || c === "'") { quote = c; content += c; j++; continue }
      if (open === '`') {
        if (c === '`') return { content, next: j + 1 }
        content += c
        j++
        continue
      }
      if (c === '(') { depth++; content += c; j++; continue }
      if (c === ')') {
        depth--
        if (depth === 0) return { content, next: j + 1 }
        content += c
        j++
        continue
      }
      content += c
      j++
    }
    parseError = `unbalanced ${open === '(' ? '$(' : '`'}`
    return { content, next: j }
  }

  const skipHeredocBodies = (pos: number): number => {
    let p = pos
    for (const h of heredocs) {
      while (p <= raw.length) {
        const nl = raw.indexOf('\n', p)
        const lineEnd = nl === -1 ? raw.length : nl
        let line = raw.slice(p, lineEnd)
        if (h.strip) line = line.replace(/^\t+/, '')
        p = nl === -1 ? raw.length : nl + 1
        if (line === h.delim) break
        if (nl === -1) break
      }
    }
    heredocs.length = 0
    return p
  }

  let i = 0
  while (i < raw.length) {
    const c = raw[i]
    if (c === ' ' || c === '\t' || c === '\r') { emitWord(); i++; continue }
    if (c === '\n') {
      emitWord()
      tokens.push({ kind: 'control', value: '\n' })
      i++
      if (heredocs.length > 0) i = skipHeredocBodies(i)
      continue
    }
    if (c === '#' && !hasWord) {
      const nl = raw.indexOf('\n', i)
      if (nl === -1) break
      i = nl
      continue
    }
    if (c === ';') { emitWord(); tokens.push({ kind: 'control', value: ';' }); i++; continue }
    if (c === '(' || c === ')') { emitWord(); tokens.push({ kind: 'control', value: c }); i++; continue }
    if (c === '&') {
      emitWord()
      if (raw[i + 1] === '&') { tokens.push({ kind: 'control', value: '&&' }); i += 2; continue }
      if (raw[i + 1] === '>') {
        let op = '&>'
        let j = i + 2
        if (raw[j] === '>') { op = '&>>'; j++ }
        tokens.push({ kind: 'redir', value: op })
        i = j
        continue
      }
      tokens.push({ kind: 'control', value: '&' })
      i++
      continue
    }
    if (c === '|') {
      emitWord()
      if (raw[i + 1] === '|') { tokens.push({ kind: 'control', value: '||' }); i += 2; continue }
      if (raw[i + 1] === '&') { tokens.push({ kind: 'control', value: '|&' }); i += 2; continue }
      tokens.push({ kind: 'control', value: '|' })
      i++
      continue
    }
    if (c === '>') {
      if (hasWord && /^\d+$/.test(word)) { word = ''; hasWord = false } else emitWord()
      if (raw[i + 1] === '(') {
        const r = readBalanced(i + 2, '(')
        substitutions.push(r.content)
        tokens.push({ kind: 'sub' })
        i = r.next
        continue
      }
      if (raw[i + 1] === '&') {
        const rest = raw.slice(i + 2)
        if (/^[0-9]+|^-/.test(rest)) {
          const m = /^([0-9]+|-)/.exec(rest)!
          tokens.push({ kind: 'dup' })
          i = i + 2 + m[1].length
          continue
        }
        if (rest[0] === '>' && !/^\s/.test(rest.slice(1))) {
          // `>&>file` is not valid shell; treat `>&` as write redirection below.
        }
        if (/^\s/.test(rest) || rest.length === 0) {
          tokens.push({ kind: 'redir', value: '&>' })
          i += 2
          continue
        }
        tokens.push({ kind: 'redir', value: '&>' })
        i += 2
        continue
      }
      if (raw[i + 1] === '>') {
        if (raw[i + 2] === '&') { tokens.push({ kind: 'redir', value: '>>&' }); i += 3; continue }
        tokens.push({ kind: 'redir', value: '>>' })
        i += 2
        continue
      }
      if (raw[i + 1] === '|') { tokens.push({ kind: 'redir', value: '>|' }); i += 2; continue }
      tokens.push({ kind: 'redir', value: '>' })
      i++
      continue
    }
    if (c === '<') {
      emitWord()
      if (raw[i + 1] === '<') {
        if (raw[i + 2] === '<') { tokens.push({ kind: 'redir', value: '<<<' }); i += 3; continue }
        if (raw[i + 2] === '-') { tokens.push({ kind: 'redir', value: '<<-' }); pendingHeredoc = '<<-'; i += 3; continue }
        tokens.push({ kind: 'redir', value: '<<' }); pendingHeredoc = '<<'; i += 2; continue
      }
      if (raw[i + 1] === '(') {
        const r = readBalanced(i + 2, '(')
        substitutions.push(r.content)
        tokens.push({ kind: 'sub' })
        i = r.next
        continue
      }
      if (raw[i + 1] === '&') {
        const rest = raw.slice(i + 2)
        const m = /^([0-9]+|-)/.exec(rest)
        if (m) { tokens.push({ kind: 'dup' }); i = i + 2 + m[1].length; continue }
      }
      if (raw[i + 1] === '>') { tokens.push({ kind: 'redir', value: '<>' }); i += 2; continue }
      tokens.push({ kind: 'redir', value: '<' })
      i++
      continue
    }
    if (c === '$') {
      const n = raw[i + 1]
      if (n === '(') {
        if (raw[i + 2] === '(') {
          const r = readBalanced(i + 3, '(', 2)
          // Arithmetic expansion must never hide a command substitution (`$(( $(cmd) ))`,
          // `$(( `cmd` ))`). There is no legitimate need for nested command execution in
          // an arithmetic expression here, so fail closed.
          if (/\$\(|`/.test(r.content)) parseError = 'arithmetic expansion contains command substitution'
          word += '0'
          hasWord = true
          i = r.next
          continue
        }
        const r = readBalanced(i + 2, '(')
        substitutions.push(r.content)
        emitWord()
        tokens.push({ kind: 'sub' })
        i = r.next
        continue
      }
      if (n === "'" || n === '"') {
        // ANSI-C / locale quoting: the `$` only marks the quote style.
        i++
        continue
      }
      word += c
      hasWord = true
      i++
      continue
    }
    if (c === '`') {
      const r = readBalanced(i + 1, '`')
      substitutions.push(r.content)
      emitWord()
      tokens.push({ kind: 'sub' })
      i = r.next
      continue
    }
    if (c === '"') {
      hasWord = true
      let j = i + 1
      let closed = false
      while (j < raw.length) {
        const d = raw[j]
        if (d === '\\' && j + 1 < raw.length) {
          const nx = raw[j + 1]
          if (nx === '"' || nx === '\\' || nx === '$' || nx === '`') { word += nx; j += 2; continue }
          if (nx === '\n') { j += 2; continue }
          word += '\\' + nx
          j += 2
          continue
        }
        if (d === '"') { closed = true; j++; break }
        if (d === '$' && raw[j + 1] === '(') {
          if (raw[j + 2] === '(') {
            const r = readBalanced(j + 3, '(', 2)
            if (/\$\(|`/.test(r.content)) parseError = 'arithmetic expansion contains command substitution'
            word += '0'
            j = r.next
            continue
          }
          const r = readBalanced(j + 2, '(')
          substitutions.push(r.content)
          j = r.next
          continue
        }
        if (d === '`') {
          const r = readBalanced(j + 1, '`')
          substitutions.push(r.content)
          j = r.next
          continue
        }
        word += d
        j++
      }
      if (!closed) parseError = 'unbalanced double quote'
      i = j
      continue
    }
    if (c === "'") {
      hasWord = true
      const end = raw.indexOf("'", i + 1)
      if (end === -1) {
        word += raw.slice(i + 1)
        parseError = 'unbalanced single quote'
        i = raw.length
      } else {
        word += raw.slice(i + 1, end)
        i = end + 1
      }
      continue
    }
    if (c === '\\') {
      if (i + 1 < raw.length) {
        // Windows drive paths (C:\Tools\gh.exe) keep their backslashes literal.
        if (/^[A-Za-z]:(?:\\|\/)?$/.test(word) || /^[A-Za-z]:[\\/]/.test(word)) {
          word += c
          hasWord = true
          i++
          continue
        }
        if (raw[i + 1] === '\n') { i += 2; continue }
        word += raw[i + 1]
        hasWord = true
        i += 2
      } else {
        i++
      }
      continue
    }
    word += c
    hasWord = true
    i++
  }
  emitWord()
  if (pendingHeredoc) parseError = 'unterminated heredoc'

  // Assemble simple commands from tokens.
  const commands: SimpleCommand[] = []
  let words: string[] = []
  let redirects: Redirect[] = []
  let pendingRedir: string | null = null
  const flush = () => {
    if (words.length > 0 || redirects.length > 0) commands.push({ words, redirects })
    words = []
    redirects = []
    pendingRedir = null
  }
  const writesFor = (op: string): boolean => op !== '<' && op !== '<<' && op !== '<<-' && op !== '<<<'
  for (const t of tokens) {
    if (t.kind === 'control') { flush(); continue }
    if (t.kind === 'redir') { pendingRedir = t.value; continue }
    if (t.kind === 'sub' || t.kind === 'arith' || t.kind === 'dup') continue
    if (pendingRedir) {
      redirects.push({ op: pendingRedir, target: t.value, writes: writesFor(pendingRedir) })
      pendingRedir = null
      continue
    }
    words.push(t.value)
  }
  flush()
  return { commands, substitutions, ...(parseError ? { parseError } : {}) }
}

/** Normalizes a command word to its executable basename (absolute paths, Windows paths and `.exe`). */
function commandName(word: string): string {
  const normalized = word.trim().replace(/\\/g, '/')
  const base = normalized.split('/').pop() ?? normalized
  return base.toLowerCase().replace(/\.(exe|cmd|bat|com)$/i, '')
}

// ---------------------------------------------------------------------------
// gh / glab
// ---------------------------------------------------------------------------

const GH_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname', '--config', '-C'])
const GLAB_GLOBAL_VALUE_FLAGS = new Set(['-R', '--repo', '--hostname', '--config', '-C', '-c'])

/** Read-only verbs allowed for any gh/glab noun. */
const CLI_READ_VERBS = new Set([
  'view', 'list', 'ls', 'status', 'checks', 'diff', 'show', 'search', 'help', 'version',
  'whoami', 'get', 'describe', 'logs', 'trace', 'watch', 'browse', 'token', 'lint',
])

function blockCli(tool: string, noun: string, verb: string, detail?: string): GuardDecision {
  const label = [tool, noun, verb].filter(Boolean).join(' ')
  return deny(`blocked ${label}: ${detail ?? COMMAND_GUARD_MESSAGE}`)
}

function splitCliNoun(args: string[], valueFlags: Set<string>): { noun: string; verb: string; rest: string[] } {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (a === '--') { i++; break }
    if (!a.startsWith('-')) break
    if (valueFlags.has(a)) { i += 2; continue }
    i += 1
  }
  return { noun: args[i] ?? '', verb: args[i + 1] ?? '', rest: args.slice(i) }
}

function checkApiWrite(tool: 'gh' | 'glab', args: string[]): GuardDecision | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-X' || a === '--method') {
      const method = String(args[i + 1] ?? '').toUpperCase()
      i++
      if (!method) return blockCli(tool, 'api', '', '缺少 HTTP 方法值，已按 fail-closed 拒绝')
      if (method !== 'GET') return blockCli(tool, 'api', '', `禁止 ${method} 写请求；只允许只读 GET`)
      continue
    }
    if (a.startsWith('--method=')) {
      const method = a.slice('--method='.length).toUpperCase()
      if (!method) return blockCli(tool, 'api', '', '缺少 HTTP 方法值，已按 fail-closed 拒绝')
      if (method !== 'GET') return blockCli(tool, 'api', '', `禁止 ${method} 写请求；只允许只读 GET`)
      continue
    }
    if (/^-X./.test(a) && !a.startsWith('--')) {
      const method = a.slice(2).toUpperCase()
      if (method !== 'GET') return blockCli(tool, 'api', '', `禁止 ${method} 写请求；只允许只读 GET`)
      continue
    }
    if (a === '-f' || a === '-F' || a === '--field' || a === '--raw-field' || a === '--input' || a.startsWith('--field=') || a.startsWith('--raw-field=') || a.startsWith('--input=') || /^-[fF]./.test(a)) {
      return blockCli(tool, 'api', '', '禁止 API 字段/输入参数（-f/-F/--field/--raw-field/--input 会触发写请求）')
    }
  }
  return undefined
}

/** Validates that `gh pr create` / `glab mr create` only uses the static `superagent` label. */
function checkCreateLabels(args: string[]): string | undefined {
  const bad: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    let value: string | undefined
    if (a === '--label' || a === '--labels' || a === '-l') { value = args[i + 1] ?? ''; i++ } else if (a.startsWith('--label=')) value = a.slice('--label='.length)
    else if (a.startsWith('--labels=')) value = a.slice('--labels='.length)
    else if (/^-l./.test(a) && !a.startsWith('--')) value = a.slice(2)
    if (value === undefined) continue
    for (const part of value.split(',')) {
      const label = part.trim()
      if (!label) continue
      if (label !== 'superagent') bad.push(label)
    }
  }
  if (bad.length > 0) {
    return `只允许静态 label "superagent"；禁止 ${bad.join(', ')}（不允许 track:* / issue:#* 等路由 label）。${COMMAND_GUARD_MESSAGE}`
  }
  return undefined
}

function checkGhGlab(tool: 'gh' | 'glab', args: string[], writeAccess: boolean): GuardDecision | undefined {
  const { noun, verb, rest } = splitCliNoun(args, tool === 'gh' ? GH_GLOBAL_VALUE_FLAGS : GLAB_GLOBAL_VALUE_FLAGS)
  if (!noun) return undefined // e.g. `gh --version`
  if (noun === 'help' || noun === 'version') return undefined
  if (noun === 'api') return checkApiWrite(tool, rest.slice(1))
  if (noun === 'alias' && verb !== 'list' && verb !== 'ls' && verb !== 'view') return blockCli(tool, noun, verb)
  if (tool === 'gh' && noun === 'config' && (verb === 'set' || verb === 'edit' || verb === 'delete')) return blockCli(tool, noun, verb)
  if (tool === 'gh' && noun === 'extension' && !CLI_READ_VERBS.has(verb)) return blockCli(tool, noun, verb)

  const isPr = (tool === 'gh' && noun === 'pr') || (tool === 'glab' && noun === 'mr')
  const isIssue = noun === 'issue'
  if (isPr && verb === 'create') {
    if (!writeAccess) return deny(`blocked ${tool} ${isPr ? (tool === 'gh' ? 'pr' : 'mr') : noun} create: ${READ_ONLY_GUARD_MESSAGE}`)
    const bad = checkCreateLabels(rest.slice(2))
    if (bad) return deny(bad)
    return undefined
  }
  if (isPr && (verb === 'checkout' || verb === 'switch')) {
    // Local working-tree/branch switch only; never a remote write. Read-only mode forbids it.
    return writeAccess ? undefined : deny(`blocked ${tool} ${noun} ${verb}: ${READ_ONLY_GUARD_MESSAGE}`)
  }
  if (!verb || verb === '--help' || verb === '-h') return undefined // prints usage only
  if (CLI_READ_VERBS.has(verb.toLowerCase())) return undefined
  if (isIssue || isPr || noun === 'release' || noun === 'label' || noun === 'mr' || noun === 'repo' || noun === 'gist' || noun === 'secret' || noun === 'variable' || noun === 'workflow' || noun === 'run' || noun === 'cache' || noun === 'project' || noun === 'milestone' || noun === 'wiki' || noun === 'snippet') {
    return blockCli(tool, noun, verb)
  }
  // Default-deny unknown gh/glab nouns/verbs: they may mutate remote state.
  return blockCli(tool, noun, verb)
}

// ---------------------------------------------------------------------------
// git
// ---------------------------------------------------------------------------

/** Git subcommands a write-access Worker may run. Unknown ones may be repo-local aliases (`!cmd`), so default-deny. */
const GIT_WRITE_SUBCOMMANDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'rev-list', 'blame', 'grep', 'shortlog', 'describe', 'ls-files', 'ls-tree',
  'cat-file', 'for-each-ref', 'show-ref', 'name-rev', 'merge-base', 'count-objects', 'check-ignore', 'check-attr', 'diff-tree',
  'diff-index', 'diff-files', 'range-diff', 'whatchanged', 'ls-remote', 'fsck', 'verify-commit', 'verify-tag', 'var', 'version',
  'help', 'branch', 'remote', 'stash', 'worktree', 'reflog', 'notes', 'submodule', 'symbolic-ref', 'hash-object', 'archive',
  'add', 'commit', 'checkout', 'switch', 'restore', 'reset', 'rebase', 'merge', 'cherry-pick', 'revert', 'pull', 'fetch', 'clone',
  'mv', 'rm', 'clean', 'cherry', 'am', 'apply', 'init', 'bisect', 'update-index', 'update-ref', 'format-patch', 'gc', 'repack',
  'prune', 'maintenance', 'sparse-checkout', 'replace', 'rerere', 'bundle', 'merge-tree', 'merge-file', 'mktree', 'write-tree',
  'commit-tree', 'read-tree', 'checkout-index', 'range-diff',
])
const GIT_PROTECTED_REFS = /^(main|master|release|latest|prod|production|stable)$/i
const GIT_VERSION_LIKE = /^v?\d+(?:\.\d+)+(?:[-+._].*)?$/i

function gitPositionalCount(args: string[], valueFlags: Set<string>): number {
  let count = 0
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { count += Math.max(0, args.length - i - 1); break }
    if (a.startsWith('-')) {
      if (valueFlags.has(a)) i++
      continue
    }
    count++
  }
  return count
}

function checkGitPush(args: string[], writeAccess: boolean): GuardDecision | undefined {
  if (!writeAccess) return deny(`blocked git push: ${READ_ONLY_GUARD_MESSAGE}`)
  const positionals: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--tags' || a === '--follow-tags' || a === '--mirror' || a === '--all' || a === '--branches' || a === '-d' || a === '--delete' || a === '--prune') {
      return deny(`blocked git push ${a}: tag / release / 删除 / 全量推送属于受控发布动作。${COMMAND_GUARD_MESSAGE}`)
    }
    if (a === '--receive-pack' || a === '--exec' || a.startsWith('--receive-pack=') || a.startsWith('--exec=')) {
      return deny('blocked git push --receive-pack/--exec: 禁止在推送时执行任意远端命令。')
    }
    if (a === '-o' || a === '--push-option') { i++; continue }
    if (a === '--repo' || a === '--push-option') { i++; continue }
    if (a.startsWith('-')) continue
    positionals.push(a)
  }
  if (positionals.length === 0) {
    return deny('blocked git push: 写权限模式也要求显式指定远端与分支（如 git push origin sa/t-xx）；禁止隐式推送当前分支或默认远端。')
  }
  // The first positional is the repository/remote; the rest are refspecs.
  const refspecs = positionals.slice(1)
  if (refspecs.length === 0) {
    return deny('blocked git push: 必须显式给出目标分支（如 git push origin sa/t-xx）；禁止仅推送到默认远端/上游。')
  }
  for (const spec of refspecs) {
    const raw = spec.replace(/^\+/, '')
    if (raw.startsWith(':')) return deny(`blocked git push ${spec}: 禁止删除远端分支/标签。`)
    const parts = raw.split(':')
    const src = parts[0] ?? ''
    const dstRaw = parts.length > 1 ? parts[1] : parts[0]
    const dst = dstRaw.replace(/^refs\/heads\//, '')
    if (!dst) return deny(`blocked git push ${spec}: 非法 refspec。`)
    if (raw.includes('refs/tags') || /^refs\/tags\b/.test(dstRaw) || dstRaw === 'tag') {
      return deny(`blocked git push ${spec}: 禁止推送 tag / release；发版必须走受控发布流程。${COMMAND_GUARD_MESSAGE}`)
    }
    if (GIT_PROTECTED_REFS.test(dst)) {
      return deny(`blocked git push ${spec}: 禁止直接推送受保护分支 ${dst}；只能推送实现分支，PR 合并必须走受控 merge。${COMMAND_GUARD_MESSAGE}`)
    }
    if (GIT_VERSION_LIKE.test(dst) || GIT_VERSION_LIKE.test(src)) {
      return deny(`blocked git push ${spec}: 目标名形似版本 tag，按 tag/release 推送拦截。${COMMAND_GUARD_MESSAGE}`)
    }
  }
  return undefined
}

function checkGitConfig(args: string[]): GuardDecision | undefined {
  const readFlag = args.some(a => a === '--get' || a === '--get-all' || a === '--get-regexp' || a === '--list' || a === '-l' || a === '--get-urlmatch')
  if (args.some(a => a === '--unset' || a === '--unset-all' || a === '--add' || a === '--replace-all' || a === '--rename-section' || a === '--remove-section' || a === '-e' || a === '--edit' || a === '--file' || a === '-f' || a.startsWith('--file='))) {
    return deny('blocked git config write: 禁止在 Worker 命令中修改 git 配置（alias / pager / hooks 等可被用来绕过命令守卫）。')
  }
  const positional = args.filter(a => !a.startsWith('-'))
  // `git config <key>` (single positional, no read flag) is a query; anything else is a write.
  if (readFlag || positional.length <= 1) return undefined
  return deny('blocked git config write: 禁止在 Worker 命令中修改 git 配置（alias / pager / hooks 等可被用来绕过命令守卫）。')
}

function checkGitReadOnly(sub: string, rest: string[]): GuardDecision | undefined {
  const readAny = new Set([
    'status', 'log', 'diff', 'show', 'rev-parse', 'rev-list', 'blame', 'grep', 'shortlog', 'describe',
    'ls-files', 'ls-tree', 'cat-file', 'for-each-ref', 'show-ref', 'name-rev', 'merge-base', 'count-objects',
    'check-ignore', 'check-attr', 'diff-tree', 'diff-index', 'diff-files', 'range-diff', 'whatchanged',
    'ls-remote', 'fsck', 'verify-commit', 'verify-tag', 'var', 'version', 'help', 'help-all',
  ])
  if (readAny.has(sub)) {
    // Read-only whitelist must not allow writing command output to a file
    // (`git log --output=/tmp/x`, `git show -o file`, `git diff --output=...`).
    if (rest.some(a => a === '--output' || a.startsWith('--output=')) || shortOptionHasFlag(rest, 'o')) {
      return deny(`blocked git ${sub} output flag: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    if (sub === 'var' && rest.length === 0) return undefined
    return undefined
  }
  switch (sub) {
    case 'branch': {
      const mutating = new Set(['-d', '-D', '--delete', '-m', '-M', '--move', '-c', '-C', '--copy', '-f', '--force', '-u', '--set-upstream-to', '--unset-upstream', '--edit-description', '-t', '--track', '--create-reflog'])
      if (rest.some(a => mutating.has(a) || a.startsWith('--set-upstream-to=') || a.startsWith('--track='))) return deny(`blocked git branch write: ${READ_ONLY_GUARD_MESSAGE}`)
      const listing = rest.some(a => ['-a', '-r', '-v', '-vv', '-l', '--list', '--all', '--remotes', '--show-current', '--contains', '--no-contains', '--merged', '--no-merged', '--points-at', '--column', '--sort', '--format', '--abbrev'].includes(a) || a.startsWith('--list=') || a.startsWith('--format=') || a.startsWith('--sort=') || a.startsWith('--contains=') || a.startsWith('--merged=') || a.startsWith('--no-merged=') || a.startsWith('--points-at='))
      const positional = rest.filter(a => !a.startsWith('-'))
      // Read only when it is purely a listing; `git branch foo` creates a branch.
      if (!listing && positional.length > 0) return deny(`blocked git branch write: ${READ_ONLY_GUARD_MESSAGE}`)
      return undefined
    }
    case 'tag': {
      const listing = rest.length === 0 || rest.some(a => a === '-l' || a === '--list' || a.startsWith('--list=') || a === '--contains' || a === '--points-at' || a === '--merged' || a === '--no-merged' || a.startsWith('--contains=') || a.startsWith('--points-at='))
      if (listing && !rest.some(a => a === '-f' || a === '--force' || a === '-d' || a === '-a' || a === '-s' || a === '-m' || a === '-u')) return undefined
      return deny(`blocked git tag: 创建/删除 tag 属于受控发布动作。${COMMAND_GUARD_MESSAGE}`)
    }
    case 'remote': {
      if (rest.length === 0) return undefined
      const sub2 = rest[0]
      if (['-v', '--verbose', 'show', 'get-url'].includes(sub2)) return undefined
      return deny(`blocked git remote ${sub2}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'stash': {
      const sub2 = rest[0] ?? ''
      // Bare `git stash` is `git stash push` (a write); only explicit list/show are read-only.
      if (sub2 === 'list' || sub2 === 'show') return undefined
      return deny(`blocked git stash ${sub2}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'worktree': {
      if ((rest[0] ?? 'list') === 'list') return undefined
      return deny(`blocked git worktree ${rest[0] ?? ''}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'reflog': {
      const sub2 = rest[0] ?? 'show'
      if (sub2 === 'show' || sub2 === 'list' || sub2.startsWith('-')) return undefined
      return deny(`blocked git reflog ${sub2}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'notes': {
      const sub2 = rest[0] ?? 'list'
      if (sub2 === 'show' || sub2 === 'list' || sub2 === 'get') return undefined
      return deny(`blocked git notes ${sub2}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'submodule': {
      const sub2 = rest[0] ?? 'status'
      if (sub2 === 'status' || sub2 === 'summary') return undefined
      return deny(`blocked git submodule ${sub2}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'symbolic-ref': {
      const positional = rest.filter(a => !a.startsWith('-'))
      if (positional.length === 1) return undefined
      return deny(`blocked git symbolic-ref write: ${READ_ONLY_GUARD_MESSAGE}`)
    }
    case 'hash-object': {
      if (shortOptionHasFlag(rest, 'w')) return deny(`blocked git hash-object -w: ${READ_ONLY_GUARD_MESSAGE}`)
      return undefined
    }
    case 'archive': {
      if (shortOptionHasFlag(rest, 'o') || rest.some(a => a === '--output' || a.startsWith('--output='))) return deny(`blocked git archive output: ${READ_ONLY_GUARD_MESSAGE}`)
      return undefined
    }
    default:
      return deny(`blocked git ${sub}: ${READ_ONLY_GUARD_MESSAGE}`)
  }
}

function checkGit(args: string[], writeAccess: boolean): GuardDecision | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (a === '-c' || a.startsWith('-c') && a.length > 2 || a === '--config-env' || a.startsWith('--config-env=')) {
      return deny('blocked git -c/--config-env: 禁止通过配置覆盖（可定义 alias / pager 执行任意命令）绕过命令守卫。')
    }
    if (a === '-C' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--exec-path' || a === '--super-prefix') { i += 2; continue }
    if (a.startsWith('-')) { i += 1; continue }
    break
  }
  const sub = args[i] ?? ''
  const rest = args.slice(i + 1)
  if (!sub) return undefined
  if (sub === 'push') return checkGitPush(rest, writeAccess)
  if (sub === 'tag') {
    const listing = rest.length === 0 || rest.some(a => a === '-l' || a === '--list' || a.startsWith('--list=') || a === '--contains' || a === '--points-at' || a === '--merged' || a === '--no-merged' || a.startsWith('--contains=') || a.startsWith('--points-at='))
    if (listing && !rest.some(a => a === '-f' || a === '--force' || a === '-d' || a === '-a' || a === '-s' || a === '-m' || a === '-u')) return undefined
    return deny(`blocked git tag: 创建/删除 tag 属于受控发布动作。${COMMAND_GUARD_MESSAGE}`)
  }
  if (sub === 'config') return checkGitConfig(rest)
  if (sub === 'update-ref' && (rest.some(a => a.includes('refs/tags')))) {
    return deny(`blocked git update-ref on refs/tags: 禁止写 tag；发布必须走受控流程。${COMMAND_GUARD_MESSAGE}`)
  }
  if (!writeAccess) return checkGitReadOnly(sub, rest)
  if (!GIT_WRITE_SUBCOMMANDS.has(sub)) {
    return deny(`blocked git ${sub}: 未知/非白名单子命令（可能是仓库或全局 git alias，可执行任意命令），已按 fail-closed 拒绝。`)
  }
  return undefined
}

// ---------------------------------------------------------------------------
// read-only helpers: sed / awk / find
// ---------------------------------------------------------------------------

/**
 * Detects unsafe sed commands (`w`/`W` write file, `e` execute shell) in a sed script.
 * Parses sed's command structure instead of relying on whitespace after the command
 * letter, so file-attached forms like `w/tmp/x`, `1w/path` and `;w/path` are caught,
 * while `w` bytes inside s/// or regex addresses are ignored.
 */
function sedScriptUnsafe(script: string): boolean {
  const n = script.length
  let i = 0
  const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\r'
  const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9'
  /** Consumes one delimited field (opening delimiter at the current position). */
  const scanField = (): boolean => {
    if (i >= n) return false
    const delim = script[i]
    i++
    return scanUntilDelim(delim)
  }
  /** Consumes content up to and including the next unescaped delimiter. */
  const scanUntilDelim = (delim: string): boolean => {
    while (i < n) {
      if (script[i] === '\\') { i += 2; continue }
      if (script[i] === delim) { i++; return true }
      i++
    }
    return false
  }
  const scanDigits = (): void => {
    while (i < n && isDigit(script[i])) i++
  }
  while (i < n) {
    // Command boundaries / whitespace / empty blocks.
    while (i < n && (isSpace(script[i]) || script[i] === ';' || script[i] === '\n' || script[i] === '{' || script[i] === '}')) i++
    if (i >= n) break
    if (script[i] === '#') {
      while (i < n && script[i] !== '\n') i++
      continue
    }
    // Optional addresses (line number, $, /regex/, \c...c) and negation.
    for (;;) {
      while (i < n && isSpace(script[i])) i++
      if (i >= n) break
      const c = script[i]
      if (isDigit(c)) {
        scanDigits()
        if (i < n && (script[i] === '~' || script[i] === '+' || script[i] === '-')) { i++; scanDigits() }
        continue
      }
      if (c === '$') { i++; continue }
      if (c === '/') {
        scanField()
        while (i < n && (script[i] === 'I' || script[i] === 'M')) i++
        continue
      }
      if (c === '\\') {
        i++
        scanField()
        while (i < n && (script[i] === 'I' || script[i] === 'M')) i++
        continue
      }
      if (c === ',') { i++; continue }
      if (c === '!') { i++; while (i < n && isSpace(script[i])) i++; break }
      break
    }
    if (i >= n) break
    while (i < n && isSpace(script[i])) i++
    if (i >= n) break
    const cmd = script[i]
    i++
    if (cmd === ';' || cmd === '\n' || cmd === '{' || cmd === '}') continue
    // Any unescaped w/W at command position writes a file; e executes a command.
    if (cmd === 'w' || cmd === 'W' || cmd === 'e') return true
    if (cmd === 's') {
      if (i >= n) continue
      const delim = script[i]
      i++
      if (!scanUntilDelim(delim)) continue
      if (!scanUntilDelim(delim)) continue
      while (i < n && /[A-Za-z0-9]/.test(script[i])) {
        if (/[wWe]/.test(script[i])) return true
        i++
      }
      continue
    }
    if (cmd === 'y') {
      if (i >= n) continue
      const delim = script[i]
      i++
      if (!scanUntilDelim(delim)) continue
      scanUntilDelim(delim)
      continue
    }
    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      // Rest of the line is literal text, never a command.
      while (i < n && script[i] !== '\n') i++
      continue
    }
    if (cmd === ':' || cmd === 'b' || cmd === 't' || cmd === 'T') {
      while (i < n && script[i] !== ';' && script[i] !== '\n' && script[i] !== '}') i++
      continue
    }
    if (cmd === 'r' || cmd === 'R') {
      while (i < n && isSpace(script[i])) i++
      while (i < n && !isSpace(script[i]) && script[i] !== ';' && script[i] !== '\n') i++
      continue
    }
    if (cmd === 'l' || cmd === 'q' || cmd === 'Q') {
      while (i < n && isSpace(script[i])) i++
      scanDigits()
      continue
    }
  }
  return false
}

function checkSedScriptSafety(args: string[]): GuardDecision | undefined {
  const scripts: string[] = []
  const positional: string[] = []
  let endOfOptions = false
  const denyScriptFile = () => deny('blocked sed -f: 无法静态检查脚本文件内容，禁止通过 sed 脚本文件执行写/命令。')
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (endOfOptions) { positional.push(a); continue }
    if (a === '--') { endOfOptions = true; continue }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      const name = eq >= 0 ? a.slice(2, eq) : a.slice(2)
      const value = eq >= 0 ? a.slice(eq + 1) : undefined
      // getopt_long accepts unambiguous prefixes: check prefixes for argument-taking
      // options so abbreviated forms cannot smuggle scripts/files.
      if (name.length > 0 && 'file'.startsWith(name)) return denyScriptFile()
      if (name.length > 0 && 'expression'.startsWith(name)) {
        if (value !== undefined) scripts.push(value)
        else { scripts.push(args[i + 1] ?? ''); i++ }
        continue
      }
      if (name.length > 0 && 'line-length'.startsWith(name)) {
        if (value === undefined) i++
        continue
      }
      // Other long flags (--in-place/--sandbox/--posix/--debug/...) are safe here;
      // only the script body is scanned for w/W/e.
      continue
    }
    if (a.startsWith('-') && a.length > 1) {
      // Single-dash option cluster: parse char by char with getopt semantics.
      for (let j = 1; j < a.length; j++) {
        const opt = a[j]
        if (opt === 'n') continue
        if (opt === 'i') {
          // -i takes an optional attached suffix; the rest of the cluster is it.
          break
        }
        if (opt === 'f') return denyScriptFile()
        if (opt === 'e') {
          const rest = a.slice(j + 1)
          if (rest) scripts.push(rest)
          else { scripts.push(args[i + 1] ?? ''); i++ }
          break
        }
        if (opt === 'l') {
          // -l takes an argument (rest of cluster, or next argv when empty).
          if (!a.slice(j + 1)) i++
          break
        }
        // Other short flags (-E/-r/-s/-z/-u/...) are safe here.
      }
      continue
    }
    positional.push(a)
  }
  // sed joins all -e/--expression scripts with newlines into one program, so a
  // construct split across two -e chunks must be checked as a single script.
  if (scripts.length > 0) {
    const combined = scripts.join('\n')
    if (combined && sedScriptUnsafe(combined)) return deny('blocked sed w/W/e command: 禁止通过 sed 脚本写文件或执行命令。')
    return undefined
  }
  // Without -e/--expression the first positional is the script; the rest are files.
  const script = positional[0]
  if (script && sedScriptUnsafe(script)) return deny('blocked sed w/W/e command: 禁止通过 sed 脚本写文件或执行命令。')
  return undefined
}

function checkAwkReadOnly(args: string[]): GuardDecision | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-f' || a === '--file' || /^-f./.test(a) || a.startsWith('--file=')) return deny(`blocked awk -f: ${READ_ONLY_GUARD_MESSAGE}`)
    if (a === '-i' || /^-i/.test(a) || a.startsWith('--include')) return deny(`blocked awk in-place/include: ${READ_ONLY_GUARD_MESSAGE}`)
    if (a === '-v' || a === '--assign' || a === '-F' || a === '--field-separator') { i++; continue }
    if (a.startsWith('-')) continue
    if (/(>|\||system\s*\(|getline|close\s*\(|fflush|@load)/.test(a)) return deny(`blocked awk program with redirection/command: 只读模式禁止 awk 写文件或执行命令。${READ_ONLY_GUARD_MESSAGE}`)
  }
  return undefined
}

function checkFind(args: string[], writeAccess: boolean, depth: number): GuardDecision | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir') {
      const sub: string[] = []
      let j = i + 1
      while (j < args.length && args[j] !== ';' && args[j] !== '+') { sub.push(args[j]); j++ }
      const r = checkWords(sub, writeAccess, depth + 1)
      if (r) return r
      i = j
      continue
    }
    if (!writeAccess && (a === '-delete' || a === '-fls' || a.startsWith('-fprint') || a.startsWith('-printf') && false)) {
      return deny(`blocked find ${a}: ${READ_ONLY_GUARD_MESSAGE}`)
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// read-only whitelist (writeAccess=false)
// ---------------------------------------------------------------------------

const READ_ONLY_COMMANDS = new Set([
  'cat', 'ls', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'head', 'tail', 'wc', 'cut', 'tr', 'column',
  'nl', 'tac', 'rev', 'fold', 'fmt', 'paste', 'join', 'comm', 'cmp', 'diff', 'sdiff', 'stat', 'file', 'du', 'df',
  'pwd', 'echo', 'printf', 'true', 'false', 'test', '[', 'basename', 'dirname', 'realpath', 'readlink', 'which',
  'type', 'whereis', 'whoami', 'id', 'uname', 'hostname', 'date', 'cal', 'jq', 'yq', 'tree', 'sha1sum',
  'sha256sum', 'sha512sum', 'md5sum', 'shasum', 'cksum', 'strings', 'od', 'hexdump', 'xxd', 'printenv',
  'locale', 'sleep', 'seq', 'ps', 'pgrep', 'cd', ':', 'sort', 'uniq', 'env', 'command', 'builtin', 'time', 'nohup',
])

function checkReadOnlyCommand(head: string, args: string[]): GuardDecision | undefined {
  if (!READ_ONLY_COMMANDS.has(head)) {
    return deny(`blocked command "${head}": writeAccess=false 只读模式仅允许白名单内的只读命令（cat/ls/grep/rg/head/tail/sed -n、git status/log/diff/show/branch --show-current/rev-parse、gh issue view/pr view/pr checks/api GET 等）。${READ_ONLY_GUARD_MESSAGE}`)
  }
  switch (head) {
    case 'sort':
      if (shortOptionHasFlag(args, 'o') || args.some(a => a === '--output' || a.startsWith('--output=') || a.startsWith('--compress-program'))) {
        return deny(`blocked sort output/compress-program: ${READ_ONLY_GUARD_MESSAGE}`)
      }
      break
    case 'uniq': {
      const positional = args.filter(a => !a.startsWith('-'))
      if (positional.length > 1) return deny(`blocked uniq output file: ${READ_ONLY_GUARD_MESSAGE}`)
      break
    }
    case 'date':
      if (args.some(a => a === '-s' || a.startsWith('--set'))) return deny(`blocked date --set: ${READ_ONLY_GUARD_MESSAGE}`)
      break
    case 'rg':
      if (args.some(a => a === '--pre' || a.startsWith('--pre=') || a === '--pre-glob' || a.startsWith('--pre-glob='))) {
        return deny(`blocked rg --pre: ${READ_ONLY_GUARD_MESSAGE}`)
      }
      break
    case 'yq':
      // yq can write files in place or split output into files; the read-only whitelist
      // only permits yq to print to stdout.
      if (shortOptionHasFlag(args, 'is') || args.some(a => a === '--inplace' || a.startsWith('--inplace=') || a === '--in-place' || a.startsWith('--in-place=') || a === '--split-exp' || a.startsWith('--split-exp='))) {
        return deny(`blocked yq write flag: ${READ_ONLY_GUARD_MESSAGE}`)
      }
      break
    case 'tree':
      if (shortOptionHasFlag(args, 'o') || args.some(a => a === '--output' || a.startsWith('--output='))) {
        return deny(`blocked tree output file: ${READ_ONLY_GUARD_MESSAGE}`)
      }
      break
    default:
      break
  }
  return undefined
}

// ---------------------------------------------------------------------------
// core analysis
// ---------------------------------------------------------------------------

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'mksh', 'busybox'])
const POWERSHELLS = new Set(['pwsh', 'powershell', 'powershell_ise'])
const ELEVATORS = new Set(['sudo', 'doas', 'su'])

function isAssignment(word: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word) || /^(export|local|declare|readonly|typeset)\s/.test(word)
}

function analyzeCommand(command: string, writeAccess: boolean, depth: number): GuardDecision {
  if (!command.trim()) return { allowed: true }
  if (depth > MAX_DEPTH) return deny('命令嵌套层级过深，无法安全解析，已按 fail-closed 拒绝执行。')
  const parsed = tokenize(command)
  if (parsed.parseError) return deny(`无法安全解析命令（${parsed.parseError}），已按 fail-closed 拒绝执行。请把命令写成可解析的简单形式。`)
  for (const sub of parsed.substitutions) {
    const r = analyzeCommand(sub, writeAccess, depth + 1)
    if (!r.allowed) return r
  }
  for (const cmd of parsed.commands) {
    if (!writeAccess && cmd.redirects.some(r => r.writes && !/^(\/dev\/(null|stdout|stderr|fd\/\d+))$/.test(r.target))) {
      return deny(`blocked output redirection to "${cmd.redirects.find(r => r.writes)?.target ?? ''}": 只读模式禁止写文件/重定向。${READ_ONLY_GUARD_MESSAGE}`)
    }
    for (const r of cmd.redirects) {
      if (r.op === '>>&' || r.op === '&>>') {
        if (!writeAccess) return deny(`blocked output redirection "${r.op}": 只读模式禁止写文件。${READ_ONLY_GUARD_MESSAGE}`)
      }
    }
    const decision = checkWords(cmd.words, writeAccess, depth)
    if (decision) return decision
  }
  return { allowed: true }
}

function checkWords(input: string[], writeAccess: boolean, depth: number): GuardDecision | undefined {
  if (depth > MAX_DEPTH) return deny('命令嵌套层级过深，无法安全解析，已按 fail-closed 拒绝执行。')
  let words = input.slice()
  // Strip shell control keywords / grouping / negation that can precede a command.
  const keywords = new Set(['!', '{', '}', 'then', 'do', 'else', 'elif', 'if', 'while', 'until', 'fi', 'done', 'esac', ';;'])
  for (;;) {
    const w = words[0]
    if (w !== undefined && keywords.has(w)) { words.shift(); continue }
    break
  }
  // Strip environment-assignment prefixes (`FOO=1 gh ...`).
  let hadAssignment = false
  while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || words[0] === 'export' || words[0] === 'local' || words[0] === 'declare' || words[0] === 'readonly' || words[0] === 'typeset')) {
    const w = words.shift()!
    hadAssignment = true
    // `export FOO=$(command)` already has the substitution checked by the tokenizer.
    if (w === 'export' || w === 'local' || w === 'declare' || w === 'readonly' || w === 'typeset') continue
  }
  if (words.length === 0) return undefined
  const rawHead = words[0]
  const head = commandName(rawHead)
  const args = words.slice(1)

  // Dynamic command names cannot be validated (`$CMD pr merge`, `${X} ...`).
  if (rawHead.includes('$')) {
    return deny(`blocked dynamic command name "${rawHead}": 无法校验命令内容，已按 fail-closed 拒绝。请直接写出命令名。`)
  }
  if (ELEVATORS.has(head)) {
    return deny(`blocked ${head}: 禁止提权/切换用户命令。${COMMAND_GUARD_MESSAGE}`)
  }
  if (head === 'alias' || head === 'unalias') {
    return deny(`blocked ${head}: 禁止在 Worker 命令中定义/使用 alias（可绕过命令守卫）。`)
  }
  if (head === 'eval') {
    return decisionOrUndefined(analyzeCommand(args.join(' '), writeAccess, depth + 1))
  }
  // PowerShell expression evaluators execute their string argument. Only a single
  // statically known command string can be validated; any richer expression
  // (`Get-Content x`, string concatenation, variables, ...) fails closed.
  if (head === 'iex' || head === 'invoke-expression') {
    if (args.length !== 1) {
      return deny(`blocked ${head}: 只能静态校验单一命令字符串；无法解析表达式内容，已按 fail-closed 拒绝。`)
    }
    return decisionOrUndefined(analyzeCommand(args[0], writeAccess, depth + 1))
  }
  if (head === 'source' || head === '.') {
    return deny(`blocked ${head}: 只读/受控模式下禁止 source 脚本（无法校验脚本内容）。请直接执行具体命令。`)
  }
  if (SHELLS.has(head)) return checkShellInvocation(head, args, writeAccess, depth)
  if (POWERSHELLS.has(head)) return checkPowerShellInvocation(head, args, writeAccess, depth)
  if (head === 'ssh') {
    if (!writeAccess) return deny(`blocked ssh: ${READ_ONLY_GUARD_MESSAGE}`)
    const valueFlags = new Set(['-B', '-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w'])
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '--') { i++; break }
      if (a.startsWith('-')) { i += valueFlags.has(a) ? 2 : 1; continue }
      break
    }
    // Skip the destination host, then inspect the remote command string.
    i += 1
    if (i >= args.length) return undefined
    return decisionOrUndefined(analyzeCommand(args.slice(i).join(' '), writeAccess, depth + 1))
  }
  if (head === 'git') return checkGit(args, writeAccess)
  if (head === 'gh' || head === 'glab') return checkGhGlab(head, args, writeAccess)
  if (head === 'find') return checkFind(words, writeAccess, depth)
  if (head === 'sed') {
    if (!writeAccess) {
      return deny(`blocked command "sed": 只读模式禁用 sed，请用 grep/rg/awk/cat 等只读工具（sed 的写文件/执行选项无法完全隔离）。${READ_ONLY_GUARD_MESSAGE}`)
    }
    return checkSedScriptSafety(args)
  }
  if (head === 'awk' || head === 'gawk' || head === 'mawk' || head === 'nawk') return writeAccess ? undefined : checkAwkReadOnly(args)
  if (head === 'rg' && args.some(a => a === '--pre' || a.startsWith('--pre='))) {
    return deny('blocked rg --pre: --pre 会执行任意命令，已拒绝。')
  }
  if (head === 'env') return checkEnvPrefix(args, writeAccess, depth)
  if (head === 'command') {
    let i = 0
    let lookup = false
    while (i < args.length && args[i].startsWith('-')) {
      const a = args[i]
      if (a === '-v' || a === '-V') lookup = true
      if (a === '--') { i++; break }
      i++
    }
    if (lookup) return undefined
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'builtin' || head === 'nohup' || head === 'time' || head === 'setsid') {
    let i = 0
    while (i < args.length && args[i].startsWith('-')) { i++ }
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'exec') {
    let i = 0
    while (i < args.length && args[i].startsWith('-')) {
      if (args[i] === '-a') i += 2
      else i++
    }
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'nice') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '-n' || a === '--adjustment') { i += 2; continue }
      if (/^-\d+$/.test(a)) { i++; continue }
      if (a.startsWith('-')) { i++; continue }
      break
    }
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'timeout') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '-k' || a === '-s' || a === '--signal' || a === '--kill-after') { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      break
    }
    // Skip the duration argument.
    i += 1
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'xargs') {
    // xargs appends stdin-derived arguments to its target command. In read-only mode the
    // final command line cannot be statically validated, so reject xargs outright.
    if (!writeAccess) {
      return deny(`blocked xargs: 只读模式禁止使用 xargs（会把管道输入拼接成命令参数，无法静态确认只读）。${READ_ONLY_GUARD_MESSAGE}`)
    }
    let i = 0
    const valueFlags = new Set(['-n', '-P', '-L', '-I', '-d', '-s', '-E', '-a', '--max-args', '--max-procs', '--replace', '--delimiter', '--max-lines', '--max-chars', '--eof', '--arg-file', '--process-slot-var'])
    const longValuePrefix = /^--(?:max-args|max-procs|max-lines|replace|delimiter|max-chars|eof|arg-file|process-slot-var)=/
    const shortNoValue = /^-(?:0|r|t|p|x|o|i|l)$|^-[0rtpx]+$/
    while (i < args.length) {
      const a = args[i]
      if (a === '--') { i++; break }
      if (a.startsWith('--')) {
        if (valueFlags.has(a)) {
          if (i + 1 >= args.length) return deny(`blocked xargs ${a}: 缺少选项值，无法静态解析，已按 fail-closed 拒绝。`)
          i += 2
          continue
        }
        if (longValuePrefix.test(a)) { i++; continue }
        if (a === '--null' || a === '--no-run-if-empty' || a === '--verbose' || a === '--exit' || a === '--interactive' || a === '--open-tty' || a === '--show-limits') { i++; continue }
        return deny(`blocked xargs ${a}: 未知选项，无法静态确认追加参数，已按 fail-closed 拒绝。`)
      }
      if (a.startsWith('-') && a.length > 1) {
        if (valueFlags.has(a)) {
          if (i + 1 >= args.length) return deny(`blocked xargs ${a}: 缺少选项值，无法静态解析，已按 fail-closed 拒绝。`)
          i += 2
          continue
        }
        // Attached values (`-n1`, `-I{}`, `-P2`, `-d,`) or clusters of no-value flags (`-0r`, `-tx`).
        if (/^-[nPLIdsEa].+/.test(a) || /^-[il].+/.test(a) || shortNoValue.test(a)) { i++; continue }
        return deny(`blocked xargs ${a}: 未知选项，无法静态确认追加参数，已按 fail-closed 拒绝。`)
      }
      break
    }
    const commandWords = args.slice(i)
    if (commandWords.length === 0) {
      return deny('blocked xargs: 缺少目标命令（裸 xargs 会把管道输入作为参数隐式追加），无法静态确认，已按 fail-closed 拒绝。')
    }
    const xargsTarget = commandName(commandWords[0])
    const xargsUnsafeTargets = new Set([
      'gh', 'glab', 'git',
      // Wrappers/interpreters may execute another command built from the appended
      // stdin-derived arguments (`xargs env gh`, `xargs -I{} sh -c '{}'`), so the
      // resulting command line cannot be validated statically.
      'sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'csh', 'tcsh', 'mksh', 'busybox',
      'pwsh', 'powershell', 'powershell_ise', 'cmd', 'env', 'command', 'builtin', 'exec',
      'nohup', 'time', 'timeout', 'nice', 'ionice', 'taskset', 'stdbuf', 'watch', 'xargs',
      'eval', 'source', '.', 'python', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php',
      'iex', 'invoke-expression',
    ])
    if (xargsUnsafeTargets.has(xargsTarget)) {
      return deny(`blocked xargs ${xargsTarget}: xargs 会把管道输入追加为 ${xargsTarget} 的参数（如 printf 'pr merge 13\\n' | xargs gh），可能绕过命令守卫，已拒绝。${COMMAND_GUARD_MESSAGE}`)
    }
    return checkWords(commandWords, writeAccess, depth + 1)
  }
  if (head === 'stdbuf') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '--') { i++; break }
      if (a === '-i' || a === '-o' || a === '-e' || a === '--input' || a === '--output' || a === '--error') {
        if (i + 1 >= args.length) return deny(`blocked stdbuf ${a}: 缺少选项值，无法解析真实命令，已按 fail-closed 拒绝。`)
        i += 2
        continue
      }
      if (/^--(input|output|error)=/.test(a) || /^-[ioe]./.test(a)) { i++; continue }
      if (a.startsWith('-')) {
        return deny(`blocked stdbuf ${a}: 未知选项，无法解析真实命令，已按 fail-closed 拒绝。`)
      }
      break
    }
    if (i >= args.length) {
      return deny('blocked stdbuf: 缺少目标命令，无法解析真实命令，已按 fail-closed 拒绝。')
    }
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'ionice') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '-c' || a === '-n' || a === '-p' || a === '-P' || a === '-u') { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      break
    }
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (head === 'watch') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '-n' || a === '--interval') { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      break
    }
    return decisionOrUndefined(analyzeCommand(args.slice(i).join(' '), writeAccess, depth + 1))
  }
  if (head === 'taskset') {
    let i = 0
    while (i < args.length) {
      const a = args[i]
      if (a === '-c' || a === '-p') { i += 2; continue }
      if (a.startsWith('-')) { i++; continue }
      break
    }
    i += 1
    return checkWords(args.slice(i), writeAccess, depth + 1)
  }
  if (!writeAccess) {
    // handoff §4.4: read-only Tickets may run exact, provably read-only type-check commands.
    // Nothing else may be added here: no other npm script, no extra args, no env/assignment prefixes
    // (npm_config_* env could change script-shell/behavior), no interpreters or scripts.
    if (head === 'npm') {
      if (!hadAssignment && args.length === 2 && args[0] === 'run' && (args[1] === 'check' || args[1] === 'lint')) return undefined
      return deny(`blocked npm ${args.join(' ')}: 只读模式仅允许精确的 "npm run check" / "npm run lint"（只读类型检查）；禁止 npm test、其他 scripts、附加参数或环境变量前缀。${READ_ONLY_GUARD_MESSAGE}`)
    }
    if (head === 'npx') {
      if (!hadAssignment && args.length === 2 && args[0] === 'tsc' && args[1] === '--noEmit') return undefined
      return deny(`blocked npx ${args.join(' ')}: 只读模式仅允许精确的 "npx tsc --noEmit"（只读类型检查）；禁止其他包/参数/环境变量前缀。${READ_ONLY_GUARD_MESSAGE}`)
    }
    if (head === 'tsc' && (rawHead === 'tsc' || rawHead === './node_modules/.bin/tsc' || rawHead === 'node_modules/.bin/tsc')) {
      if (!hadAssignment && args.length === 1 && args[0] === '--noEmit') return undefined
      return deny(`blocked tsc ${args.join(' ')}: 只读模式仅允许精确的 "./node_modules/.bin/tsc --noEmit"（只读类型检查）；禁止其他参数或环境变量前缀。${READ_ONLY_GUARD_MESSAGE}`)
    }
    return checkReadOnlyCommand(head, args)
  }
  return undefined
}

function decisionOrUndefined(d: GuardDecision): GuardDecision | undefined {
  return d.allowed ? undefined : d
}

function checkEnvPrefix(args: string[], writeAccess: boolean, depth: number): GuardDecision | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (a === '--') { i++; break }
    if (a === '-S' || a === '--split-string') {
      const str = args.slice(i + 1).join(' ')
      return decisionOrUndefined(analyzeCommand(str, writeAccess, depth + 1))
    }
    if (a.startsWith('--split-string=')) {
      return decisionOrUndefined(analyzeCommand(a.slice('--split-string='.length), writeAccess, depth + 1))
    }
    if (a === '-u' || a === '--unset' || a === '-C' || a === '--chdir') { i += 2; continue }
    if (a.startsWith('-')) { i++; continue }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) { i++; continue }
    break
  }
  return checkWords(args.slice(i), writeAccess, depth + 1)
}

function checkShellInvocation(head: string, args: string[], writeAccess: boolean, depth: number): GuardDecision | undefined {
  // Find a `-c` (or combined like `-lc`, `-ec`) command-string flag.
  let i = 0
  while (i < args.length) {
    const a = args[i]
    if (a === '--') { i++; break }
    if (a === '-o' || a === '+o' || a === '-O' || a === '+O' || a === '--rcfile' || a === '--init-file') { i += 2; continue }
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
      const cmd = args[i + 1]
      if (typeof cmd !== 'string') return deny(`blocked ${head} -c: 缺少命令字符串。`)
      return decisionOrUndefined(analyzeCommand(cmd, writeAccess, depth + 1))
    }
    if (a.startsWith('-') || a.startsWith('+')) { i++; continue }
    break
  }
  return deny(`blocked ${head}: 禁止通过 ${head} 执行脚本文件或标准输入（无法校验脚本内容）；请直接执行具体命令，或使用 ${head} -c '<可直接解析的命令>'。`)
}

/**
 * Replaces PowerShell grouping parentheses outside quotes with spaces so that
 * `Invoke-Expression ('gh pr merge 13')` is analyzed as a single command string
 * instead of being split at `(` / `)`. Parentheses inside quotes are preserved
 * (the tokenizer handles `$(...)` subexpressions there).
 */
function normalizePowerShellGrouping(input: string): string {
  let out = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (quote) {
      out += c
      if (c === '`' && quote === '"' && i + 1 < input.length) { out += input[++i]; continue }
      if (c === "'" && quote === "'" && input[i + 1] === "'") { out += input[++i]; continue }
      if (c === quote) quote = null
      continue
    }
    if (c === '"' || c === "'") { quote = c; out += c; continue }
    if (c === '(' || c === ')') { out += ' '; continue }
    out += c
  }
  return out
}

function checkPowerShellInvocation(head: string, args: string[], writeAccess: boolean, depth: number): GuardDecision | undefined {
  let i = 0
  while (i < args.length) {
    const a = args[i]
    const lower = a.toLowerCase()
    if (lower === '-command' || lower === '-c') {
      const cmd = args.slice(i + 1).join(' ')
      if (!cmd) return deny(`blocked ${head} -Command: 缺少命令字符串。`)
      return decisionOrUndefined(analyzeCommand(normalizePowerShellGrouping(cmd), writeAccess, depth + 1))
    }
    if (lower === '-encodedcommand' || lower === '-e' || lower === '-ec' || lower === '-enc') {
      const b64 = args[i + 1] ?? ''
      try {
        const decoded = Buffer.from(b64, 'base64').toString('utf16le')
        if (!decoded.trim()) return deny(`blocked ${head} -EncodedCommand: 无法解码命令内容，已按 fail-closed 拒绝。`)
        return decisionOrUndefined(analyzeCommand(normalizePowerShellGrouping(decoded), writeAccess, depth + 1))
      } catch {
        return deny(`blocked ${head} -EncodedCommand: 无法解码命令内容，已按 fail-closed 拒绝。`)
      }
    }
    if (lower === '-file' || lower === '-f') {
      return deny(`blocked ${head} -File: 禁止执行脚本文件（无法校验脚本内容）；请直接执行具体命令，或使用 ${head} -Command '<命令>'。`)
    }
    if (lower === '-executionpolicy' || lower === '-ep' || lower === '-windowstyle' || lower === '-w' || lower === '-workingdirectory' || lower === '-wd' || lower === '-outputformat' || lower === '-of' || lower === '-inputformat' || lower === '-if') { i += 2; continue }
    if (a.startsWith('-') || a.startsWith('/')) { i++; continue }
    break
  }
  return deny(`blocked ${head}: 禁止通过 ${head} 执行脚本文件或交互式命令（无法校验脚本内容）；请使用 ${head} -Command '<命令>'。`)
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

/**
 * Inspect one shell command string for blocked outbound/privileged actions
 * (gh/glab writes, tag/release pushes, config-alias bypasses).
 * Returns `{ allowed: true }` unless it matches a blocked action.
 * NOTE: this is the access-independent part; callers that know the Ticket's
 * writeAccess should use checkWorkerCommandWithAccess instead.
 */
export function checkWorkerCommand(command: string): GuardDecision {
  return analyzeCommand(String(command ?? ''), true, 0)
}

/** True when the command is filtered by the guard (convenience helper for tests). */
export function isCommandBlocked(command: string): boolean {
  return checkWorkerCommand(command).allowed === false
}

/**
 * Applies the worker boundary:
 * - always blocks raw gh/glab external writes and tag/release/config-alias bypasses;
 * - when writeAccess is true allows the implementation workflow (file edits,
 *   git add/commit, branch push, `gh pr create` with only the `superagent` label);
 * - when writeAccess is false (read-only Ticket) only explicit read-only commands
 *   pass; everything else fails closed.
 */
export function checkWorkerCommandWithAccess(command: string, writeAccess: boolean): GuardDecision {
  return analyzeCommand(String(command ?? ''), writeAccess === true, 0)
}
