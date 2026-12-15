import { defineTool, type Tool } from '../core/tools.ts'
import type { ToolPermissions } from '../core/approval.ts'
import type { ToolCall, ToolResult } from '../core/turn.ts'
import { atomicWrite, maxEditBytes, readOriginal } from './atomic-write.ts'
import type { openWorkspace } from './workspace.ts'

interface Replacement {
  search: string
  replace: string
  replaceAll: boolean
}

type Change = { path: string } & ({ content: string } | { replacements: Replacement[] })
type ParsedChange = Change | { invalidItem: number }

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\0')
}

function only(value: object, keys: string[]) {
  return Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key))
}

function replacement(value: unknown): Replacement | undefined {
  if (!value || typeof value !== 'object' || !only(value, ['search', 'replace', 'replaceAll'])) return
  if (!Object.hasOwn(value, 'search') || !Object.hasOwn(value, 'replace')) return
  const { search, replace, replaceAll } = value as Record<string, unknown>
  if (!text(search) || !search.length || !text(replace)) return
  if (Object.hasOwn(value, 'replaceAll') && typeof replaceAll !== 'boolean') return
  return { search, replace, replaceAll: replaceAll === true }
}

function parseChange(input: ToolCall['input'], kind: 'write' | 'edit' | 'patch'): ParsedChange | undefined {
  const { path, ...args } = input
  if (!Object.hasOwn(input, 'path') || !text(path) || !path.trim()) return
  if (kind === 'write') {
    if (only(input, ['path', 'content']) && text(args.content)) return { path, content: args.content }
    return
  }
  if (kind === 'edit') {
    if (!only(input, ['path', 'search', 'replace', 'replaceAll'])) return
    const item = replacement(args)
    if (item) return { path, replacements: [item] }
    return
  }
  if (!only(input, ['path', 'replacements']) || !Array.isArray(args.replacements)) return
  const replacements: Replacement[] = []
  for (const value of args.replacements) {
    const item = replacement(value)
    if (!item) return { invalidItem: replacements.length + 1 }
    replacements.push(item)
  }
  if (replacements.length) return { path, replacements }
}

function prepare(change: Change, before: string | null): string | ToolResult {
  if ('content' in change) {
    if (Buffer.byteLength(change.content) > maxEditBytes) return { status: 'error', output: '内容超过 4 MiB' }
    return change.content
  }
  if (before === null) return { status: 'error', output: '要编辑的文件不存在' }
  let after = before
  let bytes = Buffer.byteLength(after)
  for (const [index, { search, replace, replaceAll }] of change.replacements.entries()) {
    let pos = after.indexOf(search)
    if (pos < 0) return { status: 'error', output: `第 ${index + 1} 项未找到匹配文本` }
    const growth = Buffer.byteLength(replace) - Buffer.byteLength(search)
    // 在创建替换结果前检查大小，避免重复展开过大的候选全文。
    do {
      bytes += growth
      if (bytes > maxEditBytes) return { status: 'error', output: `第 ${index + 1} 项替换后超过 4 MiB` }
      if (!replaceAll) break
      pos = after.indexOf(search, pos + search.length)
    } while (pos >= 0)
    after = replaceAll ? after.replaceAll(search, () => replace) : after.replace(search, () => replace)
  }
  return after
}

export function createEditTools(resolveTarget: Awaited<ReturnType<typeof openWorkspace>>): Tool[] {
  async function run(
    change: ParsedChange,
    signal: AbortSignal | undefined,
    { applyEdit }: ToolPermissions,
  ): Promise<ToolResult> {
    if ('invalidItem' in change) return { status: 'error', output: `第 ${change.invalidItem} 项参数无效` }
    const target = await resolveTarget(change.path, 'write', signal)
    if (typeof target !== 'string') return target
    const verify = async () => {
      if (await resolveTarget(change.path, 'write', signal) !== target) throw new Error('目标路径已变化')
      signal?.throwIfAborted()
    }
    const readCurrent = async () => {
      await verify()
      return readOriginal(target, signal)
    }
    let before: string | null
    try {
      before = await readCurrent()
    } catch {
      signal?.throwIfAborted()
      return { status: 'error', output: '无法读取文件，请确认是 4 MiB 以内的 UTF-8 文本' }
    }
    const after = prepare(change, before)
    if (typeof after !== 'string') return after
    return applyEdit({ target, before, after }, readCurrent, edit => atomicWrite(edit, verify, signal))
  }

  return [
    defineTool({
      name: 'write_file',
      description: '审批后将 content 写入 path，允许新建文件和父目录或覆盖原文。',
      parse: input => parseChange(input, 'write'),
      run,
    }),
    defineTool({
      name: 'edit_file',
      description: '将 path 中首个 search 原样替换为 replace。replaceAll 可替换全部匹配。',
      parse: input => parseChange(input, 'edit'),
      run,
    }),
    defineTool({
      name: 'patch_file',
      description: '按顺序对 path 应用 replacements 中的 search、replace 和可选 replaceAll，全部匹配后一次保存。',
      parse: input => parseChange(input, 'patch'),
      run,
    }),
  ]
}
