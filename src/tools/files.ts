import type { Dirent } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { defineTool, type Tool } from '../core/tools.ts'
import type { ToolCall, ToolResult } from '../core/turn.ts'
import { createEditTools } from './edits.ts'
import { createSearchTool } from './search.ts'
import { openWorkspace } from './workspace.ts'

function parsePage(input: ToolCall['input'], kind: 'file' | 'directory') {
  if (Object.keys(input).some(key => !['path', 'offset', 'limit'].includes(key))) return
  const directory = kind === 'directory'
  const { path = directory ? '.' : undefined, offset = 0, limit = directory ? 200 : 8000 } = input
  if (typeof path !== 'string' || !path.trim()) return
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) return
  if (limit > (directory ? 200 : 20000)) return
  return { path, offset, limit }
}

function entryType(entry: Dirent) {
  if (entry.isSymbolicLink()) return 'link'
  if (entry.isDirectory()) return 'directory'
  if (entry.isFile()) return 'file'
  return 'other'
}

// 解码器保留跨块的 UTF-8 字节。多看一个码点即可判断有没有下一页。
async function readPage(target: string, offset: number, limit: number, signal?: AbortSignal) {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const buffer = Buffer.alloc(16 * 1024)
  const file = await open(target, 'r')
  try {
    let position = 0
    const characters: string[] = []
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer)
      signal?.throwIfAborted()
      const text = decoder.decode(buffer.subarray(0, bytesRead), { stream: bytesRead > 0 })
      if (text.includes('\0')) throw new Error('文件包含空字节')
      for (const character of text) {
        if (position++ < offset) continue
        if (characters.length === limit) {
          return { content: characters.join(''), truncated: true, nextOffset: offset + limit }
        }
        characters.push(character)
      }
      if (!bytesRead) return { content: characters.join(''), truncated: false, nextOffset: null }
    }
  } finally {
    await file.close()
  }
}

export async function createFileTools(root: string): Promise<Tool[]> {
  const resolveTarget = await openWorkspace(root)
  const listFiles = defineTool({
    name: 'list_files',
    compactable: true,
    description: '列出工作区单层目录。path 默认根目录，offset 从 0 开始，limit 默认及上限为 200 项。',
    parse: input => parsePage(input, 'directory'),
    async run({ path, offset, limit }, signal): Promise<ToolResult> {
      const target = await resolveTarget(path, 'directory', signal)
      if (typeof target !== 'string') return target
      const all = await readdir(target, { withFileTypes: true })
      signal?.throwIfAborted()
      all.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
      const entries = all.slice(offset, offset + limit).map(entry => ({
        name: entry.name, type: entryType(entry),
      }))
      const truncated = offset + entries.length < all.length
      const nextOffset = truncated ? offset + entries.length : null
      const page = { path, offset, entries, total: all.length, truncated, nextOffset }
      return { status: 'success', output: JSON.stringify(page) }
    },
  })

  const readFile = defineTool({
    name: 'read_file',
    compactable: true,
    description: '按工作区相对路径 path 读取 UTF-8 文本。offset 从 0 开始，limit 默认 8000，最多 20000 个 Unicode 码点。',
    parse: input => parsePage(input, 'file'),
    async run({ path, offset, limit }, signal): Promise<ToolResult> {
      const target = await resolveTarget(path, 'file', signal)
      if (typeof target !== 'string') return target
      try {
        const page = await readPage(target, offset, limit, signal)
        return { status: 'success', output: JSON.stringify({ path, offset, ...page }) }
      } catch {
        signal?.throwIfAborted()
        return { status: 'error', output: '无法读取文件，请确认文件可读且为 UTF-8 文本' }
      }
    },
  })

  return [listFiles, readFile, createSearchTool(resolveTarget), ...createEditTools(resolveTarget)]
}
