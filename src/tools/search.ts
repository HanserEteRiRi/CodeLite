import { spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { basename, dirname, posix } from 'node:path'
import { defineTool, type Tool } from '../core/tools.ts'
import type { ToolCall, ToolResult } from '../core/turn.ts'
import { findExecutable } from './executable.ts'
import type { openWorkspace } from './workspace.ts'

function parseSearch(input: ToolCall['input']) {
  const keys = Reflect.ownKeys(input)
  if (keys.some(key => !['pattern', 'path', 'regex', 'limit'].includes(String(key)))) return
  const pattern = input.pattern
  const path = keys.includes('path') ? input.path : '.'
  const regex = keys.includes('regex') ? input.regex : false
  const limit = keys.includes('limit') ? input.limit : 50
  if (!keys.includes('pattern') || typeof pattern !== 'string' || !pattern.trim()) return
  if (pattern.includes('\0') || /[\r\n\u2028\u2029]/.test(pattern)) return
  if (typeof path !== 'string' || !path.trim() || typeof regex !== 'boolean') return
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) return
  return { pattern, path, regex, limit }
}

interface Match {
  path: string
  line: number
  text: string
}

function excerpt(text: string, startByte: number, matchLength: number) {
  // rg 使用 UTF-8 字节偏移，字符串切片使用 UTF-16 码元。
  const hit = Buffer.from(text).toString('utf8', 0, startByte).length
  const before = Math.max(0, Math.floor((2000 - matchLength) / 2))
  let start = Math.max(0, Math.min(hit - before, text.length - 2000))
  let end = start + 2000
  if ((text.charCodeAt(start) & 0xfc00) === 0xdc00) start++
  if ((text.charCodeAt(end) & 0xfc00) === 0xdc00) end--
  return text.slice(start, end)
}

function parseMatch(record: string, path: string, directory: boolean) {
  const event = JSON.parse(record) as {
    type: string
    data: {
      path: { text?: string }
      lines: { text?: string }
      line_number: number
      submatches: { start: number, match: { text: string } }[]
    }
  }
  if (event.type !== 'match') return
  const { path: file, lines, line_number: line } = event.data
  if (!file.text || typeof lines.text !== 'string' || !Number.isSafeInteger(line) || line < 1) {
    throw new Error('无法解析匹配行')
  }
  const name = directory ? posix.join(path, file.text.replaceAll('\\', '/')) : path
  let text = lines.text.replace(/\r?\n$/, '')
  const clipped = text.length > 2000
  const first = event.data.submatches[0]
  if (clipped) text = excerpt(text, first?.start ?? 0, first?.match.text.length ?? 0)
  return { match: { path: name, line, text }, clipped }
}

async function search(
  target: string,
  input: NonNullable<ReturnType<typeof parseSearch>>,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const rg = await findExecutable('rg')
  signal?.throwIfAborted()
  if (!rg) return { status: 'error', output: '未找到 ripgrep (rg)' }
  const directory = (await stat(target)).isDirectory()
  const path = posix.normalize(input.path.replaceAll('\\', '/'))
  const args = [
    '--no-config', '--json', '--sort', 'path', '--no-follow', '--no-ignore-parent',
    '--glob', '!.git', '--glob', '!node_modules',
    ...(input.regex ? [] : ['--fixed-strings']),
    '-e', input.pattern, '--', directory ? '.' : './' + basename(target),
  ]
  signal?.throwIfAborted()
  const child = spawn(rg, args, {
    cwd: directory ? target : dirname(target),
    windowsHide: true, shell: false, timeout: 15000, signal,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const matches: Match[] = []
  let truncated = false
  let stopped = false
  let failed = false
  const maxRecord = 1024 * 1024
  let pending = ''
  let stderr = ''
  function stop() {
    stopped = true
    child.kill()
  }

  // 单条 JSON 记录也可能很大，不能等到换行后才限制缓冲区。
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    if (stopped) return
    pending += chunk
    try {
      let end: number
      while ((end = pending.indexOf('\n')) >= 0) {
        if (end > maxRecord) throw new Error('搜索记录过大')
        const result = parseMatch(pending.slice(0, end), path, directory)
        pending = pending.slice(end + 1)
        if (!result) continue
        if (matches.length === input.limit) {
          truncated = true
          return stop()
        }
        if (result.clipped) truncated = true
        matches.push(result.match)
      }
      if (pending.length > maxRecord) throw new Error('搜索记录过大')
    } catch {
      failed = true
      stop()
    }
  })
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(0, 4096)
  })
  child.on('error', () => { failed = true })
  const code = await new Promise<number | null>(resolve => child.once('close', resolve))
  signal?.throwIfAborted()
  if (failed || (!stopped && (pending || (code !== 0 && code !== 1)))) {
    const invalid = input.regex && /regex parse error|error parsing regex|regex compilation|literal .*not allowed/i.test(stderr)
    return { status: 'error', output: invalid ? '正则表达式无效' : '搜索失败' }
  }
  return { status: 'success', output: JSON.stringify({ matches, truncated }) }
}

export function createSearchTool(resolveTarget: Awaited<ReturnType<typeof openWorkspace>>): Tool {
  return defineTool({
    name: 'grep_files',
    compactable: true,
    description: '在工作区文件或目录 path 中搜索 pattern。默认按字面匹配，regex 可启用正则。limit 默认 50 行，上限 200 行。',
    parse: parseSearch,
    async run(input, signal) {
      const target = await resolveTarget(input.path, 'search', signal)
      if (typeof target !== 'string') return target
      return search(target, input, signal)
    },
  })
}
