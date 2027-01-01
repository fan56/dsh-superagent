/**
 * Deterministic requirement split / existing-issue update planner helpers.
 *
 * The Router LLM proposes a structured JSON plan; these pure functions build the
 * prompt and normalize/validate the plan so malformed IDs, stale closed issues,
 * low-confidence update guesses, and over-eager splitting are contained.
 */

import type { IssuePolicy, SourceProvider } from './types.ts'

export const MIN_UPDATE_CONFIDENCE = 0.7
export const MAX_SPLIT_SUBTASKS = 4

export interface ExistingIssueContext {
  repo: string
  iid: number
  title: string
  body?: string
  state?: string
  url: string
  provider: SourceProvider
  kind?: 'issue' | 'pr'
  labels?: string[]
  updatedAt?: string | number
  trackId?: string
}

export interface RouterSubRequirement {
  title: string
  mandate: string
  action: 'update' | 'create'
  targetIssueId?: number
  confidence: number
  reason: string
  dependsOn: number[]
  parallelizable: boolean
  files: string[]
  mergedFrom: number[]
}

export interface RequirementSplitPlan {
  kind: 'single_create' | 'update_existing' | 'parallel_split' | 'mixed'
  subRequirements: RouterSubRequirement[]
  reason: string
  adjustments: string[]
  model?: string
  fallbackUsed: boolean
}

export interface NormalizeSplitOptions {
  text: string
  repo: string
  provider: SourceProvider
  existingIssues: readonly ExistingIssueContext[]
  issuePolicy?: IssuePolicy
  excludeIssueNumbers?: readonly number[]
  minUpdateConfidence?: number
  maxSubtasks?: number
}

export interface BuildSplitPromptInput {
  text: string
  repo: string
  provider: SourceProvider
  existingIssues: readonly ExistingIssueContext[]
  issuePolicy?: IssuePolicy
  requestedSkills?: string[]
}

function firstLine(text: string, max = 64): string {
  const line = String(text ?? '').split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ''
  return line.slice(0, max)
}

function clampConfidence(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(n)) return 0
  return Math.max(0, Math.min(1, n))
}

function parseTargetIssueId(value: unknown): number | undefined {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value > 0) return value
    return undefined
  }
  if (typeof value === 'string') {
    const m = /^(?:#)?(\d+)$/.exec(value.trim())
    if (m) {
      const n = Number.parseInt(m[1], 10)
      if (Number.isInteger(n) && n > 0) return n
    }
  }
  return undefined
}

function normalizeFile(file: unknown): string {
  if (typeof file !== 'string') return ''
  return file.trim().replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase()
}

function normalizeFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const out = new Set<string>()
  for (const raw of value) {
    const norm = normalizeFile(raw)
    if (norm) out.add(norm)
  }
  return [...out].sort()
}

function stateIsClosed(state: unknown): boolean {
  const s = String(state ?? '').trim().toLowerCase()
  return s === 'closed' || s === 'done'
}

function stateIsOpen(state: unknown): boolean {
  const s = String(state ?? '').trim().toLowerCase()
  return s === '' || s === 'open' || s === 'opened'
}

export function extractSplitPlanJson(rawText: string): Record<string, unknown> | undefined {
  const raw = String(rawText ?? '').trim()
  if (!raw) return undefined
  const stripped = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  const candidates = [stripped]
  const start = stripped.indexOf('{')
  const end = stripped.lastIndexOf('}')
  if (start >= 0 && end > start) {
    const sub = stripped.slice(start, end + 1)
    if (sub !== stripped) candidates.push(sub)
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      const rec = parsed as Record<string, unknown>
      if (!Array.isArray(rec.subRequirements) || rec.subRequirements.length === 0) continue
      return rec
    } catch {
      // try next candidate
    }
  }
  return undefined
}

export function buildRequirementSplitPrompt(input: BuildSplitPromptInput): { systemPrompt: string; userPrompt: string } {
  const systemPrompt = [
    '你是 SuperAgent Router 的需求拆分与已有 Issue 判定器。你的输出会被确定性代码严格校验，再由 runtime 执行；宁可保守新建，也不要把全新需求误塞进无关 Issue。',
    '严格只输出一段合法 JSON，不要包含解释文字或 Markdown 围栏：',
    '{"subRequirements":[{"title":"≤80字标题","mandate":"自包含子需求或更新内容","action":"update"|"create","targetIssueId":123,"confidence":0.0,"reason":"判断依据","dependsOn":[],"parallelizable":true,"files":["src/x.ts"]}]}',
    '规则：',
    '1. 已有 Issue update 判定：仅当新需求明确是对某个已有 Issue 同一事项的补充、修改或追加要求时，才输出 action="update" 并给出 targetIssueId。targetIssueId 必须逐字取自给定已有 Issue 列表中的编号，严禁编造或猜测不存在的编号；closed 状态的 Issue 或无关新功能一律 action="create"。',
    '2. confidence 表示「该子项属于所给 targetIssueId 的 update」的把握（0..1）。不确定、描述模糊或只是主题相近时不要 update；置信度低于 0.7、没有非空 reason 或 targetIssueId 不合法都会被代码回退为 create。',
    '3. 若给定 issuePolicy 为 force_new，则全部子项必须 action="create"，不得输出 update。',
    '4. 独立并行拆分：当一个输入包含多个相互独立、弱耦合、可独立交付且预计改动文件/模块不重叠的子需求时，拆成多个子项并设置 dependsOn: []、parallelizable: true，且各自填写预计改动的 files（相对仓库路径，如 "src/runtime.ts"）。',
    '5. 依赖与耦合：强依赖、顺序依赖（必须先完成前项才能开始后项）的子需求设置 dependsOn: [前置子项下标]（0 基下标，不是 Issue 号）与 parallelizable: false；共享同一文件/模块、强耦合或拆开后必然冲突的子需求必须合并为同一个子项，不要硬拆。不要把同一功能的前后端/测试等层次拆成碎片。',
    '6. 最多输出 4 个子项；单一需求只输出 1 个子项（不要为凑并行而拆）。超出上限的会被合并。',
    '7. mandate 必须自包含，保留原始约束、范围与 /skill 技能 token。title 为该子项的简洁标题。',
  ].join('\n')

  const issueLines = input.existingIssues.slice(0, 30).map((iss) => {
    const labels = (iss.labels ?? []).join(', ')
    const body = String(iss.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
    return `- #${iss.iid} [${iss.state ?? 'open'}] ${iss.title} | labels=[${labels}] | body="${body}"`
  })
  const skillLine = input.requestedSkills && input.requestedSkills.length > 0
    ? [`Requested skills: ${input.requestedSkills.join(', ')}`]
    : []
  const userPrompt = [
    `Target repo: ${input.repo} (provider=${input.provider})`,
    `issuePolicy: ${input.issuePolicy ?? 'auto'}`,
    ...skillLine,
    '',
    'Existing Issues (open and recent; may be empty):',
    ...(issueLines.length > 0 ? issueLines : ['(none)']),
    '',
    'New Requirement:',
    input.text,
  ].join('\n')

  return { systemPrompt, userPrompt }
}

interface CleanedSubTask {
  origIndex: number
  title: string
  mandate: string
  action: 'update' | 'create'
  targetIssueId?: number
  confidence: number
  reason: string
  dependsOn: number[]
  parallelizable: boolean
  files: string[]
}

function makeFallbackPlan(text: string, reason: string, adjustments: string[]): RequirementSplitPlan {
  const mandate = String(text ?? '').trim()
  return {
    kind: 'single_create',
    subRequirements: [{
      title: firstLine(mandate) || 'New requirement',
      mandate,
      action: 'create',
      confidence: 1,
      reason,
      dependsOn: [],
      parallelizable: false,
      files: [],
      mergedFrom: [0],
    }],
    reason,
    adjustments,
    fallbackUsed: true,
  }
}

class DisjointSet {
  parent: number[]
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i)
  }
  find(x: number): number {
    let r = x
    while (this.parent[r] !== r) r = this.parent[r]
    let cur = x
    while (this.parent[cur] !== cur) {
      const next = this.parent[cur]
      this.parent[cur] = r
      cur = next
    }
    return r
  }
  union(a: number, b: number): boolean {
    const ra = this.find(a)
    const rb = this.find(b)
    if (ra === rb) return false
    if (ra < rb) this.parent[rb] = ra
    else this.parent[ra] = rb
    return true
  }
}

function uniquePush(arr: string[], msg: string): void {
  const clean = msg.trim()
  if (clean && !arr.includes(clean)) arr.push(clean)
}

function combineIntoOne(items: CleanedSubTask[], adjustments: string[]): RouterSubRequirement {
  const files = new Set<string>()
  for (const item of items) {
    for (const f of item.files) files.add(f)
  }
  const first = items[0]
  const suffix = items.length > 1 ? `（含 ${items.length} 项关联子任务）` : ''
  const baseTitle = first.title.slice(0, Math.max(1, 80 - suffix.length))
  const allUpdateSameTarget = items.every(i => i.action === 'update' && i.targetIssueId !== undefined)
    && new Set(items.map(i => i.targetIssueId)).size === 1
  let action: 'update' | 'create' = allUpdateSameTarget ? 'update' : 'create'
  let targetIssueId = allUpdateSameTarget ? first.targetIssueId : undefined
  if (items.some(i => i.action === 'update') && !allUpdateSameTarget) {
    uniquePush(adjustments, `子项 ${items.map(i => i.origIndex + 1).join('+')} 含 update/create 混合或不同目标，合并后按 create 处理`)
    action = 'create'
    targetIssueId = undefined
  }
  const mandateParts = [first.mandate]
  for (let i = 1; i < items.length; i++) {
    mandateParts.push(`[依赖合并子项 ${i + 1}]\n${items[i].mandate}`)
  }
  const reasons: string[] = []
  for (const item of items) {
    if (item.reason && !reasons.includes(item.reason)) reasons.push(item.reason)
  }
  return {
    title: `${baseTitle}${suffix}`.slice(0, 80),
    mandate: mandateParts.join('\n\n'),
    action,
    ...(targetIssueId !== undefined ? { targetIssueId } : {}),
    confidence: Math.min(...items.map(i => i.confidence)),
    reason: reasons.join('；'),
    dependsOn: [],
    parallelizable: true,
    files: [...files].sort(),
    mergedFrom: items.map(i => i.origIndex),
  }
}

export function normalizeRequirementSplitPlan(raw: unknown, opts: NormalizeSplitOptions): RequirementSplitPlan {
  const text = String(opts.text ?? '').trim()
  const adjustments: string[] = []
  const parsed = typeof raw === 'string'
    ? extractSplitPlanJson(raw)
    : (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined)
  const rawList = Array.isArray(parsed?.subRequirements) ? parsed!.subRequirements as unknown[] : []
  if (rawList.length === 0) {
    const reason = 'LLM 输出无效或缺少 subRequirements，保守回退单条新建'
    return makeFallbackPlan(text, reason, [reason])
  }

  const minConfidence = opts.minUpdateConfidence ?? MIN_UPDATE_CONFIDENCE
  const maxSubtasks = Math.max(1, Math.floor(opts.maxSubtasks ?? MAX_SPLIT_SUBTASKS))
  const excluded = new Set((opts.excludeIssueNumbers ?? []).filter(n => Number.isFinite(n)))
  const repoLower = String(opts.repo ?? '').trim().toLowerCase()

  interface ValidTarget {
    iid: number
    title: string
    url: string
    state: string
  }
  const validTargets = new Map<number, ValidTarget>()
  for (const iss of opts.existingIssues ?? []) {
    if (!iss || !Number.isFinite(iss.iid) || iss.iid <= 0) continue
    if (String(iss.repo ?? '').trim().toLowerCase() !== repoLower) continue
    if ((iss.kind ?? 'issue') === 'pr') continue
    if (excluded.has(iss.iid)) continue
    if (!stateIsOpen(iss.state)) continue
    validTargets.set(iss.iid, { iid: iss.iid, title: iss.title, url: iss.url, state: iss.state ?? 'open' })
  }

  const cleaned: CleanedSubTask[] = []
  const origToKept = new Map<number, number>()
  for (let origIndex = 0; origIndex < rawList.length; origIndex++) {
    const item = rawList[origIndex]
    let rec: Record<string, unknown>
    if (typeof item === 'string') rec = { mandate: item, action: 'create' }
    else if (item && typeof item === 'object' && !Array.isArray(item)) rec = item as Record<string, unknown>
    else {
      uniquePush(adjustments, `忽略非法子项 #${origIndex + 1}`)
      continue
    }
    const mandate = typeof rec.mandate === 'string' ? rec.mandate.trim() : ''
    if (!mandate) {
      uniquePush(adjustments, `忽略缺少 mandate 的子项 #${origIndex + 1}`)
      continue
    }
    const titleRaw = typeof rec.title === 'string' ? rec.title.trim() : ''
    const title = (titleRaw || firstLine(mandate)).slice(0, 80)
    const actionRaw = typeof rec.action === 'string' ? rec.action.trim().toLowerCase() : 'create'
    let action: 'update' | 'create' = actionRaw === 'update' ? 'update' : 'create'
    const targetRaw = rec.targetIssueId
    const targetId = parseTargetIssueId(targetRaw)
    const confidence = clampConfidence(rec.confidence)
    const reason = typeof rec.reason === 'string' ? rec.reason.trim().slice(0, 300) : ''
    const dependsOn: number[] = []
    if (Array.isArray(rec.dependsOn)) {
      const seen = new Set<number>()
      for (const d of rec.dependsOn) {
        const n = typeof d === 'number' ? d : Number(d)
        if (!Number.isInteger(n) || n < 0 || n >= rawList.length) {
          uniquePush(adjustments, `子项 #${origIndex + 1} 的非法依赖下标 ${String(d)} 已剔除`)
          continue
        }
        if (n === origIndex) {
          uniquePush(adjustments, `子项 #${origIndex + 1} 的自依赖已剔除`)
          continue
        }
        if (!seen.has(n)) {
          seen.add(n)
          dependsOn.push(n)
        }
      }
    }
    const files = normalizeFiles(rec.files)
    const parallelizable = rec.parallelizable === undefined ? true : Boolean(rec.parallelizable)

    if (action === 'update') {
      const downgradeReasons: string[] = []
      if (opts.issuePolicy === 'force_new') downgradeReasons.push('issuePolicy=force_new 禁止 update')
      if (!reason) downgradeReasons.push('缺少判断依据 reason')
      if (confidence < minConfidence) downgradeReasons.push(`置信度 ${confidence.toFixed(2)} 低于阈值 ${minConfidence}`)
      if (targetId === undefined) downgradeReasons.push('targetIssueId 非法或缺失')
      else if (!validTargets.has(targetId)) {
        const any = (opts.existingIssues ?? []).find(i => i && i.iid === targetId && String(i.repo ?? '').toLowerCase() === repoLower)
        if (any && stateIsClosed(any.state)) downgradeReasons.push(`targetIssueId #${targetId} 已关闭`)
        else downgradeReasons.push(`targetIssueId #${targetId} 不存在于当前仓库有效 Issue 列表`)
      }
      if (downgradeReasons.length > 0) {
        uniquePush(adjustments, `子项 #${origIndex + 1} update 降级为 create：${downgradeReasons.join('；')}${reason ? `（原判断：${reason.slice(0, 80)}）` : ''}`)
        action = 'create'
      }
    }
    const effectiveTarget = action === 'update' ? targetId : undefined
    const nextIndex = cleaned.length
    origToKept.set(origIndex, nextIndex)
    cleaned.push({
      origIndex,
      title,
      mandate,
      action,
      ...(effectiveTarget !== undefined ? { targetIssueId: effectiveTarget } : {}),
      confidence,
      reason: reason || (action === 'update' ? '判定为已有 Issue 的补充更新' : '新建独立子需求'),
      dependsOn,
      parallelizable,
      files,
    })
  }

  if (cleaned.length === 0) {
    const reason = 'LLM 未返回有效子需求，保守回退单条新建'
    return makeFallbackPlan(text, reason, [...adjustments, reason])
  }

  // Cap total units: merge overflow items into the last kept unit so nothing is lost.
  if (cleaned.length > maxSubtasks) {
    const kept = cleaned.slice(0, maxSubtasks)
    const overflow = cleaned.slice(maxSubtasks)
    const last = kept[kept.length - 1]
    for (const extra of overflow) {
      last.mandate += `\n\n[附加子项]\n${extra.mandate}`
      for (const f of extra.files) {
        if (!last.files.includes(f)) last.files.push(f)
      }
      if (extra.targetIssueId !== undefined && last.action === 'update' && last.targetIssueId === extra.targetIssueId) {
        // same update target: fine
      } else if (last.action === 'update' || extra.action === 'update') {
        last.action = 'create'
        last.targetIssueId = undefined
      }
      last.confidence = Math.min(last.confidence, extra.confidence)
      origToKept.set(extra.origIndex, kept.length - 1)
    }
    uniquePush(adjustments, `子项数 ${cleaned.length} 超过并行上限 ${maxSubtasks}，超出项已合并到末项`)
    cleaned.length = 0
    for (const k of kept) cleaned.push(k)
  }

  const n = cleaned.length
  const ds = new DisjointSet(n)

  // 1) dependency edges merge dependent units into one sequential unit.
  for (let i = 0; i < n; i++) {
    for (const origDep of cleaned[i].dependsOn) {
      const depIdx = origToKept.get(origDep)
      if (depIdx === undefined || depIdx === i) continue
      if (ds.union(i, depIdx)) {
        uniquePush(adjustments, `子项 #${cleaned[i].origIndex + 1} 依赖子项 #${cleaned[depIdx].origIndex + 1}，已合并为顺序单元避免硬拆`)
      }
    }
  }

  // 2) overlapping files merge to avoid merge-conflict-prone parallel work.
  for (let i = 0; i < n; i++) {
    const a = new Set(cleaned[i].files)
    if (a.size === 0) continue
    for (let j = i + 1; j < n; j++) {
      const shared = cleaned[j].files.filter(f => a.has(f))
      if (shared.length === 0) continue
      if (ds.union(i, j)) {
        uniquePush(adjustments, `子项 #${cleaned[i].origIndex + 1} 与 #${cleaned[j].origIndex + 1} 改动文件重叠（${shared.slice(0, 3).join(', ')}），已合并避免冲突`)
      }
    }
  }

  // 3) two updates targeting the same issue merge into one supplementary update unit.
  for (let i = 0; i < n; i++) {
    if (cleaned[i].action !== 'update' || cleaned[i].targetIssueId === undefined) continue
    for (let j = i + 1; j < n; j++) {
      if (cleaned[j].action !== 'update' || cleaned[j].targetIssueId !== cleaned[i].targetIssueId) continue
      if (ds.union(i, j)) {
        uniquePush(adjustments, `子项 #${cleaned[i].origIndex + 1} 与 #${cleaned[j].origIndex + 1} 指向同一已有 Issue #${cleaned[i].targetIssueId}，已合并为一次更新`)
      }
    }
  }

  const groups = new Map<number, CleanedSubTask[]>()
  for (let i = 0; i < n; i++) {
    const root = ds.find(i)
    const list = groups.get(root) ?? []
    list.push(cleaned[i])
    groups.set(root, list)
  }
  const orderedGroups = [...groups.values()].sort((a, b) => a[0].origIndex - b[0].origIndex)

  const result: RouterSubRequirement[] = []
  for (const members of orderedGroups) {
    if (members.length === 1) {
      const m = members[0]
      result.push({
        title: m.title,
        mandate: m.mandate,
        action: m.action,
        ...(m.action === 'update' && m.targetIssueId !== undefined ? { targetIssueId: m.targetIssueId } : {}),
        confidence: m.confidence,
        reason: m.reason,
        dependsOn: [],
        parallelizable: true,
        files: m.files,
        mergedFrom: [m.origIndex],
      })
      continue
    }

    // Topological order within the group by dependency edges (tie-break original index).
    const memberByOrig = new Map<number, CleanedSubTask>()
    for (const m of members) memberByOrig.set(m.origIndex, m)
    const indeg = new Map<number, number>()
    const edges = new Map<number, number[]>()
    for (const m of members) {
      indeg.set(m.origIndex, 0)
      edges.set(m.origIndex, [])
    }
    for (const m of members) {
      for (const dep of m.dependsOn) {
        if (dep === m.origIndex || !memberByOrig.has(dep)) continue
        if (!edges.get(dep)!.includes(m.origIndex)) {
          edges.get(dep)!.push(m.origIndex)
          indeg.set(m.origIndex, (indeg.get(m.origIndex) ?? 0) + 1)
        }
      }
    }
    const ready = members.filter(m => (indeg.get(m.origIndex) ?? 0) === 0).map(m => m.origIndex).sort((a, b) => a - b)
    const orderedOrig: number[] = []
    while (ready.length > 0) {
      ready.sort((a, b) => a - b)
      const cur = ready.shift()!
      orderedOrig.push(cur)
      for (const nxt of edges.get(cur) ?? []) {
        const v = (indeg.get(nxt) ?? 0) - 1
        indeg.set(nxt, v)
        if (v === 0) ready.push(nxt)
      }
    }
    if (orderedOrig.length < members.length) {
      const remaining = members.map(m => m.origIndex).filter(x => !orderedOrig.includes(x)).sort((a, b) => a - b)
      orderedOrig.push(...remaining)
      uniquePush(adjustments, `合并子项组内检测到依赖环，余项按原顺序追加`)
    }
    const orderedMembers = orderedOrig.map(orig => memberByOrig.get(orig)!)
    result.push(combineIntoOne(orderedMembers, adjustments))
  }

  // Defensive cap (union-only normally keeps count <= maxSubtasks).
  while (result.length > maxSubtasks) {
    const sorted = result.map((r, idx) => ({ r, idx })).sort((a, b) => a.r.mandate.length - b.r.mandate.length || a.idx - b.idx)
    const aIdx = sorted[0].idx
    const bIdx = sorted[1].idx
    const a = result[aIdx]
    const b = result[bIdx]
    const mergedItems: CleanedSubTask[] = [
      {
        origIndex: a.mergedFrom[0] ?? 0,
        title: a.title,
        mandate: a.mandate,
        action: a.action,
        ...(a.targetIssueId !== undefined ? { targetIssueId: a.targetIssueId } : {}),
        confidence: a.confidence,
        reason: a.reason,
        dependsOn: [],
        parallelizable: true,
        files: a.files,
      },
      {
        origIndex: b.mergedFrom[0] ?? 0,
        title: b.title,
        mandate: b.mandate,
        action: b.action,
        ...(b.targetIssueId !== undefined ? { targetIssueId: b.targetIssueId } : {}),
        confidence: b.confidence,
        reason: b.reason,
        dependsOn: [],
        parallelizable: true,
        files: b.files,
      },
    ]
    const merged = combineIntoOne(mergedItems, adjustments)
    merged.mergedFrom = [...new Set([...a.mergedFrom, ...b.mergedFrom])].sort((x, y) => x - y)
    const low = Math.min(aIdx, bIdx)
    const high = Math.max(aIdx, bIdx)
    result.splice(high, 1)
    result.splice(low, 1, merged)
    uniquePush(adjustments, `并行单元仍超过上限 ${maxSubtasks}，已合并 mandate 最短的两项`)
  }

  let kind: RequirementSplitPlan['kind']
  if (result.length === 1) {
    kind = result[0].action === 'update' ? 'update_existing' : 'single_create'
  } else {
    kind = result.every(r => r.action === 'create') ? 'parallel_split' : 'mixed'
  }
  const reason = result.map(r => `${r.action}${r.targetIssueId ? `#${r.targetIssueId}` : ''}:${r.title}`).join('；')
  return {
    kind,
    subRequirements: result,
    reason,
    adjustments,
    fallbackUsed: false,
  }
}
