import { createHash, randomUUID } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { constants, lstat, mkdir, open, readdir, realpath, rename, unlink, type FileHandle } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createToolJournal, createTranscript } from './transcript.ts'

interface WorkspaceOptions {
  workspace: string
  root?: string
}

interface SessionOptions extends WorkspaceOptions {
  provider?: string
  model: string
  baseURL: string
  resume?: string
}

export type SessionEventType = 'begin' | 'tool-start' | 'tool-end' | 'turn' | 'summary' | 'clear' | 'stopped'
type VisitRecord = (type: SessionEventType, checkpoint?: unknown) => void

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

function record(id: string, sequence: number, type: SessionEventType, checkpoint?: unknown) {
  if (type === 'begin') {
    if (checkpoint !== undefined) throw new Error('开始记录不能带快照')
  } else if (!['tool-start', 'tool-end', 'turn', 'summary', 'clear', 'stopped'].includes(type) ||
      !checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
    throw new Error('无效的会话记录')
  }
  const data = { sequence, type, checkpoint }
  return JSON.stringify({ ...data, checksum: hash(id + JSON.stringify(data)) }) + '\n'
}

function missing(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

async function ensureDirectory(path: string, create: boolean) {
  const parent = dirname(path)
  if (parent !== path) await ensureDirectory(parent, create)
  const info = await lstat(path).catch((error: unknown) => {
    if (create && missing(error)) return
    throw error
  })
  if (!info) await mkdir(path, { mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
  })
  if (!(info ?? await lstat(path)).isDirectory()) throw new Error('会话目录无效')
}

async function location(options: WorkspaceOptions, create: boolean) {
  const workspace = hash(normalize(await realpath(options.workspace)))
  const requested = resolve(options.root ?? join(homedir(), '.code-lite', 'sessions'), workspace)
  await ensureDirectory(requested, create)
  return { workspace, directory: await realpath(requested) }
}

function header(id: string, workspace: string, fingerprint: string) {
  return JSON.stringify({ type: 'header', version: 1, id, workspace, fingerprint })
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
async function restore(
  file: FileHandle, id: string, workspace: string, expectedFingerprint?: string, visit: VisitRecord = createToolJournal().accept,
) {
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
        const { fingerprint } = JSON.parse(line) as { fingerprint?: unknown }
        if (typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint) ||
            (expectedFingerprint !== undefined && expectedFingerprint !== fingerprint) ||
            line !== header(id, workspace, fingerprint)) throw new Error('会话版本、工作区或模型配置不匹配')
        first = false
        continue
      }
      const { type, checkpoint } = JSON.parse(line) as { type: SessionEventType, checkpoint?: unknown }
      if (record(id, ++sequence, type, checkpoint) !== line + '\n') throw new Error('会话记录损坏')
      visit(type, checkpoint)
      // 即使所有工具都返回了结果，提交整轮之前也不能用它们恢复对话。
      interrupted = type !== 'turn' && type !== 'summary' && type !== 'clear'
      if (!interrupted) restored = checkpoint
    }
  }
  if (first) throw new Error('会话缺少有效文件头')
  const truncated = pending.length > 0
  return { restored, interrupted: interrupted || truncated, truncated }
}

function storageError(): never {
  throw new Error('无法读写会话日志，请检查会话 ID、工作区、模型配置和文件完整性')
}

async function start(options: SessionOptions) {
  const { resume, model, baseURL, provider = 'anthropic' } = options
  if (resume !== undefined && !uuid.test(resume)) throw new Error('会话 ID 无效')
  const { workspace, directory } = await location(options, true)
  // 旧版 v1 会话只使用 Anthropic 协议，保留原指纹以便恢复。
  const fingerprint = hash(JSON.stringify(provider === 'anthropic' ? [model, baseURL] : [model, baseURL, provider]))
  const filename = (id: string) => join(directory, id + '.jsonl')
  let restored: unknown
  let interrupted = false
  if (resume) {
    const parent = await openExisting(filename(resume), constants.O_RDONLY)
    try {
      const state = await restore(parent, resume, workspace, fingerprint)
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
    await file.writeFile(header(id, workspace, fingerprint) + '\n' + (restored === undefined ? '' : record(id, ++sequence, 'turn', restored)))
    await file.sync()
  } finally {
    await file.close()
  }

  const journal = createToolJournal()
  let writing = false
  async function write(line: string) {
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
  async function append(type: SessionEventType, checkpoint?: unknown) {
    if (writing) throw new Error('会话日志不可写')
    const line = record(id, sequence + 1, type, checkpoint)
    journal.accept(type, checkpoint)
    // 写入失败时尾行可能不完整，禁止再向这个文件追加。
    writing = true
    await write(line)
    writing = false
  }
  return {
    id, restored, interrupted,
    append: (type: SessionEventType, checkpoint?: unknown) => append(type, checkpoint).catch(storageError),
  }
}

export async function openSessionLog(options: SessionOptions) {
  return start(options).catch(storageError)
}

interface SessionEntry {
  id: string
  title: string
  updatedAt: number
  interrupted: boolean
}

function defaultTitle(checkpoint: unknown) {
  if (checkpoint && typeof checkpoint === 'object' && 'messages' in checkpoint && Array.isArray(checkpoint.messages)) {
    for (const message of checkpoint.messages as unknown[]) {
      if (!message || typeof message !== 'object' || !('role' in message) || message.role !== 'user' ||
          !('content' in message) || typeof message.content !== 'string') continue
      const text = message.content.replace(/[\p{Bidi_Control}\p{Cs}]/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim()
      if (text) return [...text].slice(0, 60).join('').trimEnd()
    }
  }
  return '未命名会话'
}

function validateTitle(title: string) {
  if (!title.trim() || /[\p{Cc}\p{Bidi_Control}\p{Cs}\p{Zl}\p{Zp}]/u.test(title) || [...title].length > 60) {
    throw new Error('会话标题不能为空、包含控制字符或超过 60 个字符')
  }
  return title.trim()
}

async function readTitle(path: string) {
  const file = await openExisting(path, constants.O_RDONLY).catch((error: unknown) => {
    if (!missing(error)) throw error
  })
  if (!file) return
  try {
    if ((await file.stat()).size > 240) throw new Error('会话标题过长')
    return validateTitle(new TextDecoder('utf-8', { fatal: true }).decode(await file.readFile()))
  } finally {
    await file.close()
  }
}

async function inspectSession(
  { workspace, directory }: Awaited<ReturnType<typeof location>>, id: string, visit?: VisitRecord,
) {
  if (!uuid.test(id)) throw new Error('会话 ID 无效')
  const path = join(directory, id + '.jsonl')
  const titlePath = join(directory, id + '.title')
  const file = await openExisting(path, constants.O_RDONLY)
  try {
    const { restored, interrupted, truncated } = await restore(file, id, workspace, undefined, visit)
    const title = await readTitle(titlePath)
    const info = await file.stat({ bigint: true })
    const current = await lstat(path, { bigint: true })
    if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1n ||
        normalize(await realpath(directory)) !== normalize(directory)) throw new Error('会话文件已替换')
    const entry = { id, title: title ?? defaultTitle(restored), updatedAt: Number(info.mtimeNs) / 1e6, interrupted }
    return { entry, path, titlePath, hasTitle: title !== undefined, truncated }
  } finally {
    await file.close()
  }
}

async function catalog(options: WorkspaceOptions) {
  const sessions: SessionEntry[] = []
  let skipped = 0
  const store = await location(options, false).catch((error: unknown) => {
    if (!missing(error)) throw error
  })
  if (!store) return { sessions, skipped }
  for (const name of await readdir(store.directory)) {
    if (!name.endsWith('.jsonl')) continue
    try {
      sessions.push((await inspectSession(store, name.slice(0, -6))).entry)
    } catch {
      skipped++
    }
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
  return { sessions, skipped }
}

export async function listSessions(options: WorkspaceOptions) {
  return catalog(options).catch(storageError)
}

// 仅读取指定日志。所有完整行和文件身份校验通过后才将转录交给终端。
export async function readSessionTranscript(options: WorkspaceOptions, id: string): Promise<string> {
  try {
    const transcript = createTranscript()
    const { truncated } = await inspectSession(await location(options, false), id, transcript.accept)
    return transcript.finish(truncated)
  } catch {
    storageError()
  }
}

// 标题独立于日志序号，原子替换时不干扰正在追加的回合。
async function writeTitle(path: string, title: string) {
  const temporary = join(dirname(path), randomUUID() + '.tmp')
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(title)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

export async function renameSession(options: WorkspaceOptions, id: string, title: string): Promise<void> {
  const validated = validateTitle(title)
  try {
    const { titlePath } = await inspectSession(await location(options, false), id)
    await writeTitle(titlePath, validated)
  } catch {
    storageError()
  }
}

export async function deleteSession(options: WorkspaceOptions, id: string, expected?: SessionEntry): Promise<void> {
  try {
    const { path, titlePath, hasTitle, entry } = await inspectSession(await location(options, false), id)
    if (expected && (expected.id !== id || expected.updatedAt !== entry.updatedAt ||
        expected.title !== entry.title || expected.interrupted !== entry.interrupted)) throw new Error('会话已更新')
    if (hasTitle) await unlink(titlePath)
    await unlink(path)
  } catch {
    storageError()
  }
}
