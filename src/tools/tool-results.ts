import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '../core/tools.ts'
import type { ToolResult } from '../core/turn.ts'

interface StoredFile {
  path: string
  info: BigIntStats
  digest: string
}

function sameFile(left: BigIntStats, right: BigIntStats) {
  return left.dev === right.dev && left.ino === right.ino
}

function storageError(): never {
  throw new Error('无法访问会话工具结果')
}

// 每次扫描全部字节以校验摘要，但仅保留当前页。校验完成前不返回任何内容。
async function readPage(entry: StoredFile, offset: number, limit: number, signal?: AbortSignal) {
  const info = await lstat(entry.path, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || info.size !== entry.info.size || !sameFile(info, entry.info)) {
    throw new Error('结果文件已变化')
  }
  const file = await open(entry.path, 'r')
  try {
    if (!sameFile(await file.stat({ bigint: true }), info)) throw new Error('结果文件已替换')
    const hash = createHash('sha256')
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const buffer = Buffer.alloc(32768)
    const page: string[] = []
    let position = 0
    let remaining = entry.info.size
    for (;;) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer)
      if (!bytesRead) break
      remaining -= BigInt(bytesRead)
      if (remaining < 0n) throw new Error('结果文件已增长')
      const chunk = buffer.subarray(0, bytesRead)
      hash.update(chunk)
      const text = decoder.decode(chunk, { stream: true })
      for (const point of text) {
        if (position >= offset && page.length < limit) page.push(point)
        position++
      }
    }
    decoder.decode()
    if (hash.digest('hex') !== entry.digest) throw new Error('结果校验失败')
    const nextOffset = position > offset + limit ? offset + limit : null
    return { content: page.join(''), nextOffset }
  } finally {
    await file.close()
  }
}

export function createResultStore(baseDir = tmpdir()) {
  const entries = new Map<string, StoredFile>()
  let directory: { path: string, info: BigIntStats } | undefined

  async function checkDirectory() {
    if (!directory) throw new Error('没有可用的结果目录')
    const { path, info } = directory
    const current = await lstat(path, { bigint: true })
    if (!current.isDirectory() || !sameFile(current, info) || await realpath(path) !== path) {
      throw new Error('结果目录已变化')
    }
    return path
  }

  async function save(output: string): Promise<string> {
    try {
      if (!directory) {
        const path = await mkdtemp(join(await realpath(baseDir), 'codelite-results-'))
        directory = { path, info: await lstat(path, { bigint: true }) }
      }
      const ref = randomUUID()
      const path = join(await checkDirectory(), ref + '.txt')
      const file = await open(path, 'wx', 0o600)
      try {
        let info: BigIntStats
        try {
          await file.writeFile(output, 'utf8')
          info = await file.stat({ bigint: true })
        } finally {
          await file.close()
        }
        const digest = createHash('sha256').update(output).digest('hex')
        entries.set(ref, { path, info, digest })
      } catch {
        await checkDirectory()
        await rm(path, { force: true })
        storageError()
      }
      return ref
    } catch {
      storageError()
    }
  }

  async function discard(refs: readonly string[]) {
    const removed: StoredFile[] = []
    for (const ref of refs) {
      const entry = entries.get(ref)
      if (!entry) continue
      entries.delete(ref)
      removed.push(entry)
    }
    for (const entry of removed) {
      await checkDirectory().catch(storageError)
      await rm(entry.path, { force: true }).catch(storageError)
    }
  }

  async function clear() {
    entries.clear()
    if (!directory) return
    try {
      const path = await checkDirectory().catch(storageError)
      await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(storageError)
    } finally {
      directory = undefined
    }
  }

  const tool = defineTool({
    name: 'read_tool_result',
    compactable: true,
    description: '通过本次会话的 ref 分页读取工具结果原文。续读时将 nextOffset 作为 offset，null 表示结束。offset 从 0 开始，limit 默认及上限为 2000 个 Unicode 码点。',
    parse(input) {
      if (Object.keys(input).some(key => !['ref', 'offset', 'limit'].includes(key))) return
      const { ref, offset = 0, limit = 2000 } = input
      if (typeof ref !== 'string' || !entries.has(ref)) return
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 2000) return
      return { ref, offset, limit }
    },
    async run({ ref, offset, limit }, signal): Promise<ToolResult> {
      const entry = entries.get(ref)
      if (entry) {
        try {
          await checkDirectory()
          const page = await readPage(entry, offset, limit, signal)
          signal?.throwIfAborted()
          return { status: 'success', output: JSON.stringify(page) }
        } catch {
          signal?.throwIfAborted()
        }
      }
      return { status: 'error', output: '工具结果不可用或校验失败' }
    },
  })

  return { save, tool, clear, discard }
}
