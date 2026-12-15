import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { constants, lstat, mkdir, open, realpath, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

interface SessionOptions {
  workspace: string
  model: string
  baseURL: string
  root?: string
  resume?: string
}

type EventType = 'begin' | 'turn' | 'summary' | 'clear'

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

function record(id: string, sequence: number, type: EventType, checkpoint?: unknown) {
  if (type === 'begin') {
    if (checkpoint !== undefined) throw new Error('开始记录不能带快照')
  } else if (!['turn', 'summary', 'clear'].includes(type) ||
      !checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new Error('无效的会话记录')
  }
  const data = { sequence, type, checkpoint }
  return JSON.stringify({ ...data, checksum: hash(id + JSON.stringify(data)) }) + '\n'
}

async function ensureDirectory(path: string) {
  const parent = dirname(path)
  if (parent !== path) await ensureDirectory(parent)
  const info = await lstat(path).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  })
  if (!info) await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  if (!(info ?? await lstat(path)).isDirectory()) throw new Error('会话目录无效')
}

async function openExisting(path: string, flags: number) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n) throw new Error('会话文件无效')
  const file = await open(path, flags | (constants.O_NOFOLLOW ?? 0))
  const info = await file.stat({ bigint: true })
  if (info.dev === before.dev && info.ino === before.ino) return file
  await file.close()
  throw new Error('会话文件已替换')
}

// 只解析以换行结束的记录。崩溃时末尾可能只写入了半个 UTF-8 字符。
async function restore(file: FileHandle, id: string, header: string) {
  let restored: unknown
  let interrupted = false
  let first = true
  let sequence = 0
  let pending = ''
  const stream = file.createReadStream({ encoding: 'utf8', autoClose: false })
  for await (const chunk of stream) {
    const lines = (pending + String(chunk)).split('\n')
    pending = lines.pop()!
    for (const line of lines) {
      if (first) {
        if (line !== header) throw new Error('会话版本、工作区或模型配置不匹配')
        first = false
        continue
      }
      const { type, checkpoint } = JSON.parse(line) as { type: EventType, checkpoint?: unknown }
      if (record(id, ++sequence, type, checkpoint) !== line + '\n') throw new Error('会话记录损坏')
      interrupted = type === 'begin'
      if (!interrupted) restored = checkpoint
    }
  }
  if (first) throw new Error('会话缺少有效文件头')
  return { restored, interrupted: interrupted || pending.length > 0 }
}

function storageError(): never {
  throw new Error('无法读写会话日志，请检查会话 ID、工作区、模型配置和文件完整性')
}

async function start(options: SessionOptions) {
  const { resume, model, baseURL } = options
  if (resume !== undefined && !uuid.test(resume)) throw new Error('会话 ID 无效')
  const workspace = hash(normalize(await realpath(options.workspace)))
  const fingerprint = hash(JSON.stringify([model, baseURL]))
  const requested = resolve(options.root ?? join(homedir(), '.code-lite', 'sessions'), workspace)
  await ensureDirectory(requested)
  const directory = await realpath(requested)
  const header = (id: string) => JSON.stringify({ type: 'header', version: 1, id, workspace, fingerprint })
  const filename = (id: string) => join(directory, id + '.jsonl')
  let restored: unknown
  let interrupted = false
  if (resume) {
    const parent = await openExisting(filename(resume), constants.O_RDONLY)
    try {
      const state = await restore(parent, resume, header(resume))
      restored = state.restored
      interrupted = state.interrupted
    } finally {
      await parent.close()
    }
  }

  // 恢复始终从新分支开始。父日志只读，即使有不完整的尾行也不修写。
  const id = randomUUID()
  const path = filename(id)
  const file = await open(path, 'wx', 0o600)
  let identity: BigIntStats
  let sequence = 0
  try {
    identity = await file.stat({ bigint: true })
    await file.writeFile(header(id) + '\n' + (restored === undefined ? '' : record(id, ++sequence, 'turn', restored)))
    await file.sync()
  } finally {
    await file.close()
  }

  async function append(type: EventType, checkpoint?: unknown) {
    const line = record(id, sequence + 1, type, checkpoint)
    if (normalize(await realpath(directory)) !== normalize(directory)) throw new Error('会话目录已变化')
    const out = await openExisting(path, constants.O_WRONLY | constants.O_APPEND)
    try {
      const current = await out.stat({ bigint: true })
      if (current.ino !== identity.ino || current.dev !== identity.dev) throw new Error('会话文件已替换')
      await out.writeFile(line)
      await out.sync()
      sequence++
    } finally {
      await out.close()
    }
  }
  return {
    id, restored, interrupted,
    append: (type: EventType, checkpoint?: unknown) => append(type, checkpoint).catch(storageError),
  }
}

export async function openSessionLog(options: SessionOptions) {
  return start(options).catch(storageError)
}
