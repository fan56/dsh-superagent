/**
 * Skill catalog discovery + requirement-level skill reference helpers.
 *
 * The composer's `/` picker references a skill inside a requirement ("please use
 * skill X to do this work") rather than executing it in the panel. Selected
 * skills stay in the requirement text as `/skill-name` tokens and are also
 * carried explicitly on the request card as `requestedSkills`, which is then
 * injected into Router / Orchestrator / Worker prompts as an instruction hint.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'

export interface SkillCatalogItem {
  name: string
  description: string
  whenToUse?: string
  modelInvocable: boolean
  userInvocable: boolean
}

export interface SkillCatalogResult {
  skills: SkillCatalogItem[]
  error?: string
}

const SKILL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/

function toItem(raw: unknown): SkillCatalogItem | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  const name = typeof r.name === 'string' ? r.name.trim() : ''
  if (!name || !SKILL_NAME_PATTERN.test(name)) return undefined
  const invocation = (r.invocation && typeof r.invocation === 'object' ? r.invocation : {}) as Record<string, unknown>
  const description = typeof r.description === 'string' ? r.description : ''
  const whenToUse = typeof r.whenToUse === 'string' && r.whenToUse.trim() ? r.whenToUse : undefined
  const modelInvocable = invocation.modelInvocable !== undefined
    ? Boolean(invocation.modelInvocable)
    : (r.modelInvocable !== undefined ? Boolean(r.modelInvocable) : true)
  const userInvocable = invocation.userInvocable !== undefined
    ? Boolean(invocation.userInvocable)
    : (r.userInvocable !== undefined ? Boolean(r.userInvocable) : true)
  return { name, description, ...(whenToUse ? { whenToUse } : {}), modelInvocable, userInvocable }
}

function parseFrontmatter(markdown: string): { name?: string; description?: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown)
  if (!m) return {}
  const out: { name?: string; description?: string } = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^(name|description):\s*(.+?)\s*$/.exec(line)
    if (!kv) continue
    let value = kv[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (value) out[kv[1] as 'name' | 'description'] = value
  }
  return out
}

function scanSkillRoot(root: string, out: Map<string, SkillCatalogItem>): void {
  try {
    if (!existsSync(root)) return
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
      const skillFile = path.join(root, ent.name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      let markdown = ''
      try { markdown = readFileSync(skillFile, 'utf8') } catch { continue }
      const fm = parseFrontmatter(markdown)
      const name = fm.name && SKILL_NAME_PATTERN.test(fm.name) ? fm.name : ent.name
      if (!SKILL_NAME_PATTERN.test(name) || out.has(name)) continue
      out.set(name, {
        name,
        description: fm.description ?? '',
        modelInvocable: true,
        userInvocable: true,
      })
    }
  } catch { /* ignore unreadable root */ }
}

function scanLocalSkillRoots(cwd?: string): SkillCatalogItem[] {
  const home = homedir()
  const roots = [
    path.join(home, '.dsh', 'skills'),
    path.join(home, '.agents', 'skills'),
  ]
  if (cwd) {
    roots.push(path.join(cwd, '.dsh', 'skills'))
    roots.push(path.join(cwd, '.agents', 'skills'))
  }
  const map = new Map<string, SkillCatalogItem>()
  for (const root of roots) scanSkillRoot(root, map)
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * List the skills available in the current environment.
 * Prefers the host `skills` registry service; falls back to filesystem discovery.
 */
export async function listAvailableSkills(ctx: Context, cwd?: string): Promise<SkillCatalogResult> {
  let registryError: string | undefined
  const registry = ctx && typeof ctx.get === 'function'
    ? (ctx.get('skills') as { list?(options?: { cwd?: string }): Promise<unknown[]> } | undefined)
    : undefined
  if (registry && typeof registry.list === 'function') {
    try {
      const list = await registry.list(cwd ? { cwd } : {})
      const items = Array.isArray(list)
        ? list.map(toItem).filter((s): s is SkillCatalogItem => Boolean(s))
        : []
      items.sort((a, b) => a.name.localeCompare(b.name))
      return { skills: items }
    } catch (err) {
      registryError = err instanceof Error ? err.message : String(err)
    }
  }
  const skills = scanLocalSkillRoots(cwd)
  return {
    skills,
    ...(registryError ? { error: registryError } : {}),
  }
}

/** Build the prompt block that tells Router/Orchestrator/Worker which skills the requirement references. */
export function formatSkillRequirementHint(skills: readonly string[] = []): string {
  const names = [...new Set((skills ?? []).map(s => String(s ?? '').trim()).filter(Boolean))]
  if (names.length === 0) return ''
  return [
    '',
    '',
    '[Specified Skills]',
    `需求指定使用 skill：${names.join('、')}（请加载并使用该 skill 完成需求）`,
    `The requirement explicitly references these skills (referenced in the SuperAgent composer, NOT executed there). Load each skill with the skill tool and follow its instructions to complete the requirement: ${names.map(n => '`' + n + '`').join(', ')}.`,
  ].join('\n')
}

/** Extract `/skill-name` tokens from plain requirement text, optionally restricted to known skill names. */
export function extractSkillTokensFromText(text: string, knownNames?: Iterable<string>): string[] {
  const known = knownNames ? new Set([...knownNames].map(n => String(n ?? '').trim()).filter(Boolean)) : undefined
  const re = /(?:^|\s)\/([A-Za-z0-9][A-Za-z0-9-]*)(?=$|[\s，。,.!?！？；;：:（）()])/g
  const out: string[] = []
  const push = (raw: string) => {
    if (!raw || out.includes(raw)) return
    if (!known || known.has(raw)) out.push(raw)
  }
  const source = String(text ?? '')
  let m: RegExpExecArray | null
  while ((m = re.exec(source)) !== null) {
    push(m[1])
    // Allow adjacent tokens separated by one space to both match.
    if (m.index + m[0].length < source.length) re.lastIndex = m.index + m[0].length
  }
  return out
}

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(String(name ?? '').trim())
}
