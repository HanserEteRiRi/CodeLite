import { lstat, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ToolResult } from '../core/turn.ts'

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function unsafePart(part: string) {
  if (part === '.') return false
  return part === '..' || /[. ]$/.test(part) || device.test(part)
}

const denied: ToolResult = Object.freeze({ status: 'denied', output: '不允许访问该路径' })

function outside(base: string, target: string) {
  const rel = relative(base, target)
  return isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)
}

// 写入目标可以尚不存在。逐层检查已有目录，连指向工作区内部的链接也不替换。
async function resolveWrite(base: string, parts: string[], signal?: AbortSignal): Promise<string | ToolResult> {
  if (!parts.at(-1) || parts.at(-1) === '.') return denied
  if (!(await lstat(base)).isDirectory() || await realpath(base) !== base) return denied
  let parent = base
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.') continue
    signal?.throwIfAborted()
    const path = join(parent, part)
    const info = await lstat(path).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
      throw error
    })
    if (!info) return join(parent, ...parts.slice(index))
    if (info.isSymbolicLink()) return denied
    if (index === parts.length - 1 ? !info.isFile() : !info.isDirectory()) {
      return { status: 'error', output: '编辑目标或父目录类型不正确' }
    }
    parent = await realpath(path)
    if (outside(base, parent)) return denied
  }
  return parent
}

/** 固定工作区根目录。先检查输入，再检查解析链接后的实际目标。 */
export async function openWorkspace(root: string) {
  let base: string
  try {
    base = await realpath(root)
    if (!(await stat(base)).isDirectory()) throw new Error()
  } catch {
    throw new Error('无法打开工作区目录')
  }

  return async function resolveTarget(
    path: string,
    kind: 'file' | 'directory' | 'search' | 'write',
    signal?: AbortSignal,
  ): Promise<string | ToolResult> {
    signal?.throwIfAborted()
    const parts = path.split(/[\\/]/)
    if (!parts[0] || /[\p{Cc}:"<>|?*]/u.test(path) || parts.some(unsafePart)) {
      return denied
    }

    try {
      if (kind === 'write') return await resolveWrite(base, parts, signal)
      const target = await realpath(join(base, ...parts))
      signal?.throwIfAborted()
      if (outside(base, target)) return denied
      const info = await stat(target)
      signal?.throwIfAborted()
      if (kind === 'search') {
        if (info.isFile() || info.isDirectory()) return target
        return { status: 'error', output: '只能搜索普通文件或目录' }
      }
      if (kind === 'file' ? info.isFile() : info.isDirectory()) return target
      return { status: 'error', output: kind === 'file' ? '目标不是普通文件' : '目标不是目录' }
    } catch {
      signal?.throwIfAborted()
      return { status: 'error', output: '无法访问目标文件或目录' }
    }
  }
}
