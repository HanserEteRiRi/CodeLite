import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { ToolResult } from '../core/turn.ts'

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function unsafePart(part: string) {
  if (part === '.') return false
  return part === '..' || /[. ]$/.test(part) || device.test(part)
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
    kind: 'file' | 'directory' | 'search',
    signal?: AbortSignal,
  ): Promise<string | ToolResult> {
    signal?.throwIfAborted()
    const parts = path.split(/[\\/]/)
    const denied: ToolResult = { status: 'denied', output: '不允许访问该路径' }
    if (!parts[0] || path.includes('\0') || /[:"<>|?*]/.test(path) || parts.some(unsafePart)) {
      return denied
    }

    try {
      const target = await realpath(join(base, ...parts))
      signal?.throwIfAborted()
      const rel = relative(base, target)
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) return denied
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
