import { lstat, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readInstructionFile } from './instruction-file.ts'

export interface SkillInfo {
  name: string
  description: string
  scope: 'project' | 'user'
}

export const validName = /^[a-z0-9][a-z0-9_-]{0,63}$/
const fallback = '未提供描述'

export function validSkillPart(part: string) {
  return !!part && !/[<>:"/\\|?*\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}\uFFFD]|[. ]$/u.test(part) &&
    !/^(con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(part)
}

export function validReference(path: string) {
  const parts = path.split('/')
  return parts[0] === 'references' && parts.length >= 2 && parts.length <= 12 && parts.every(validSkillPart)
}

// 仅支持单行元数据，不解析 YAML 的嵌套、引用或多行文本。
export function descriptionOf(name: string, text: string) {
  const lines = text.split(/\r\n?|\n/)
  if (lines[0] !== '---') return fallback
  const end = lines.indexOf('---', 1)
  if (end < 0 || !lines.slice(end + 1).join('\n').trim()) throw new Error()
  const fields = new Map<string, string>()
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.startsWith('#')) continue
    const match = /^([a-zA-Z0-9_-]+): *(.*)$/u.exec(line)
    if (!match || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(line)) throw new Error()
    const key = match[1]!
    if (key !== 'name' && key !== 'description') continue
    if (fields.has(key)) throw new Error()
    let value = match[2]!.trim()
    if (value.startsWith('"') || value.startsWith("'")) {
      if (value.length < 2 || value.at(-1) !== value[0]) throw new Error()
      value = value.slice(1, -1)
    } else if (/^[|>][0-9+-]*$/.test(value)) throw new Error()
    fields.set(key, value)
  }
  if (fields.has('name') && fields.get('name') !== name) throw new Error()
  const description = fields.get('description')?.trim() || fallback
  if ([...description].length > 256) throw new Error()
  return description
}

export async function checkedDirectory(parent: string, name: string) {
  const path = join(parent, name)
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error()
  return path
}

async function skillDirectory(root: string) {
  return checkedDirectory(await checkedDirectory(root, '.code-lite'), 'skills')
}

async function readSkill(root: string, name: string) {
  if (!validName.test(name)) throw new Error()
  const directory = await checkedDirectory(await skillDirectory(root), name)
  const file = await readInstructionFile(join(directory, 'SKILL.md'))
  if (!file) throw new Error()
  return { ...file, directory }
}

export async function discoverSkills(workspace: string, home = homedir()) {
  const sources = new Map<string, { root: string, digest: string }>()
  const entries: SkillInfo[] = []
  let skipped = 0

  async function scan(base: string, scope: SkillInfo['scope']) {
    try {
      if (!(await lstat(base)).isDirectory()) throw new Error()
      const root = await realpath(base)
      const directory = await skillDirectory(root)
      for (const name of await readdir(directory)) {
        if (sources.has(name)) continue
        try {
          const { text, digest } = await readSkill(root, name)
          const description = descriptionOf(name, text)
          sources.set(name, { root, digest })
          entries.push(Object.freeze({ name, description, scope }))
        } catch {
          skipped++
        }
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) skipped++
    }
  }

  await scan(workspace, 'project')
  await scan(home, 'user')
  entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)

  // 只保留来源和原始字节摘要。按名加载时重新检查整个目录链，禁止静默切换来源。
  async function load(name: string, reference?: string) {
    try {
      const source = sources.get(name)
      if (!source) throw new Error()
      const file = await readSkill(source.root, name)
      if (file.digest !== source.digest) throw new Error()
      if (reference === undefined) return file.text
      if (!validReference(reference)) throw new Error()
      const parts = reference.split('/')
      const filename = parts.pop()!
      let directory = file.directory
      for (const part of parts) directory = await checkedDirectory(directory, part)
      const resource = await readInstructionFile(join(directory, filename))
      if (!resource) throw new Error()
      return resource.text
    } catch {
      throw new Error('无法加载技能，请检查技能名称或文件是否已变化。')
    }
  }

  return { entries: Object.freeze(entries), skipped, load }
}

export type SkillCatalog = Awaited<ReturnType<typeof discoverSkills>>
