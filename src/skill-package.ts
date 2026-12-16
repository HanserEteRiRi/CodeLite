import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, opendir, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readInstructionBytes } from './instruction-file.ts'
import { checkedDirectory, descriptionOf, validName, validSkillPart } from './skills.ts'

type Change = { action: 'add', source: string, name?: string } | { action: 'remove', name: string }
type Entry = { path: string, data?: Buffer }
const maxBytes = 16 * 1024 * 1024

export class SkillPackageError extends Error {}

async function exists(path: string) {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false
    throw error
  }
}

async function checkDestination(root: string, name: string, create: boolean) {
  if (await realpath(root) !== root) throw new Error()
  let parent = root
  for (const part of ['.code-lite', 'skills']) {
    const path = join(parent, part)
    if (!await exists(path)) {
      if (!create) return
      await mkdir(path, { mode: 0o700 })
    }
    parent = await checkedDirectory(parent, part)
  }
  if (await exists(join(parent, name))) throw new SkillPackageError('同名技能或目录已存在。')
}

async function snapshot(directory: string, name: string) {
  const entries: Entry[] = []
  const hash = createHash('sha256')
  let bytes = 0
  let count = 0

  async function walk(parent: string, prefix: string, depth: number) {
    const parts: string[] = []
    for await (const item of await opendir(parent)) {
      if (++count > 256 || depth > 12) throw new SkillPackageError('技能包最多 256 项、12 层。')
      if (!validSkillPart(item.name)) throw new SkillPackageError('技能包内含不安全的名称。')
      parts.push(item.name)
    }
    for (const part of parts.sort()) {
      const path = prefix + part
      const absolute = join(parent, part)
      const info = await lstat(absolute, { bigint: true })
      hash.update(JSON.stringify([path, String(info.dev), String(info.ino), String(info.ctimeNs)]))
      if (info.isDirectory()) {
        entries.push({ path })
        await walk(await checkedDirectory(parent, part), path + '/', depth + 1)
      } else {
        if (!info.isFile() || info.nlink !== 1n) throw new SkillPackageError('技能包不允许链接或特殊文件。')
        const limit = path === 'SKILL.md' ? Math.min(32768, maxBytes - bytes) : maxBytes - bytes
        if (info.size > limit) throw new SkillPackageError('技能包限 16 MiB，SKILL.md 限 32 KiB。')
        const data = await readInstructionBytes(absolute, limit)
        if (!data) throw new Error()
        bytes += data.length
        hash.update(String(data.length) + ':').update(data)
        entries.push({ path, data })
      }
    }
  }

  await checkedDirectory(dirname(directory), basename(directory))
  const root = await lstat(directory, { bigint: true })
  hash.update(`${root.dev}:${root.ino}:${root.ctimeNs}`)
  await walk(directory, '', 1)
  const main = entries.find(item => item.path === 'SKILL.md')?.data
  if (!main) throw new SkillPackageError('技能包根目录缺少 SKILL.md。')
  const text = new TextDecoder('utf-8', { fatal: true }).decode(main)
  if (!text.trim() || text.includes('\0')) throw new Error()
  try {
    descriptionOf(name, text)
  } catch {
    throw new SkillPackageError('请检查 SKILL.md 前置元数据及技能名称是否匹配。')
  }
  return { entries, bytes, digest: hash.digest('hex') }
}

// 只移除清单中已核对的项，目录若有新增内容则 rmdir 会拒绝删除。
async function removeEntries(directory: string, entries: Entry[]) {
  for (const entry of entries.toReversed()) {
    const path = join(directory, entry.path)
    if (await realpath(path) !== path) throw new Error()
    if (entry.data) await unlink(path)
    else await rmdir(path)
  }
  await rmdir(directory)
}

async function install(root: string, name: string, entries: Entry[]) {
  await checkDestination(root, name, true)
  const skills = join(root, '.code-lite', 'skills')
  const staging = await mkdtemp(join(skills, '.install-'))
  const created: Entry[] = []
  try {
    for (const entry of entries) {
      const path = join(staging, entry.path)
      if (entry.data) await writeFile(path, entry.data, { flag: 'wx', mode: 0o600 })
      else await mkdir(path, { mode: 0o700 })
      created.push(entry)
    }
    await checkDestination(root, name, false)
    await rename(staging, join(skills, name))
  } catch (error) {
    await removeEntries(staging, created)
    throw error
  }
}

export async function prepareSkillChange(root: string, change: Change) {
  const base = await realpath(root)
  if (!(await lstat(root)).isDirectory()) throw new Error()
  const adding = change.action === 'add'
  if (adding && !change.source.trim()) throw new Error()
  const source = adding ? resolve(change.source) : ''
  const directory = adding && basename(source) === 'SKILL.md' && (await lstat(source)).isFile()
    ? dirname(source) : source
  const name = change.name ?? basename(directory)
  if (!validName.test(name) || !validSkillPart(name)) throw new SkillPackageError('技能名称无效。')
  const target = join(base, '.code-lite', 'skills', name)
  let path = target
  if (adding) {
    if (!(await lstat(directory)).isDirectory()) throw new Error()
    path = await realpath(directory)
    const offset = relative(path, target)
    if (!isAbsolute(offset) && offset !== '..' && !offset.startsWith('..' + sep)) {
      throw new SkillPackageError('技能安装位置不能位于源目录内。')
    }
    await checkDestination(base, name, false)
  }
  if (!basename(path)) throw new Error()
  const { entries, bytes, digest } = await snapshot(path, name)
  const files = entries.filter(entry => entry.data).map(entry => entry.path).sort()

  async function apply() {
    const current = await snapshot(path, name)
    if (current.digest !== digest) throw new SkillPackageError('技能包已变化，请重新确认。')
    if (adding) await install(base, name, current.entries)
    else await removeEntries(path, current.entries)
  }
  return { name, directory: path, files, bytes, apply }
}
