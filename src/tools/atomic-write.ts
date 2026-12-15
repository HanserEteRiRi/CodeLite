import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import { link, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Edit } from '../core/approval.ts'

export const maxEditBytes = 4 * 1024 * 1024

async function inspect(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null
    throw error
  }
}

export async function readOriginal(target: string, signal?: AbortSignal): Promise<string | null> {
  const info = await inspect(target)
  if (!info) return null
  if (!info.isFile() || info.size > maxEditBytes) throw new Error('无法编辑该文件')
  const file = await open(target, 'r')
  try {
    // 多读一个字节检测并发增长，同时限制内存占用。
    const buffer = Buffer.alloc(info.size + 1)
    let offset = 0
    while (offset < buffer.length) {
      signal?.throwIfAborted()
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== info.size) throw new Error('读取时文件已变化')
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset))
    if (text.includes('\0')) throw new Error('文件包含空字符')
    return text
  } finally {
    await file.close()
  }
}

async function ensureParents(parent: string, verify: () => Promise<void>) {
  const missing: string[] = []
  while (!(await inspect(parent))) {
    missing.push(parent)
    parent = dirname(parent)
  }
  for (const path of missing.reverse()) {
    await verify()
    await mkdir(path)
  }
}

export async function atomicWrite(
  { target, before, after }: Edit,
  verify: () => Promise<void>,
  signal?: AbortSignal,
) {
  await verify()
  const parent = dirname(target)
  if (before === null) await ensureParents(parent, verify)
  const temp = join(parent, '.codelite-' + randomUUID() + '.tmp')
  await verify()
  const info = await inspect(target)
  if (info && !info.isFile()) throw new Error('目标类型已变化')
  signal?.throwIfAborted()
  const file = await open(temp, 'wx', info ? 0o600 : 0o666)
  let moved = false
  let created: Stats | undefined
  async function ownsTemp() {
    const current = await inspect(temp)
    return created && current && created.dev === current.dev && created.ino === current.ino
  }
  try {
    try {
      created = await file.stat()
      await file.writeFile(after, { signal })
      if (info) await file.chmod(info.mode & 0o777)
    } finally {
      await file.close()
    }
    await verify()
    if (await readOriginal(target, signal) !== before) throw new Error('文件内容已变化')
    await verify()
    if (!await ownsTemp()) throw new Error('临时文件已变化')
    signal?.throwIfAborted()
    if (before === null) {
      // link 只在目标仍不存在时成功，避免覆盖并发新建的文件。
      await link(temp, target)
    } else {
      await rename(temp, target)
      moved = true
    }
  } finally {
    if (!moved && await ownsTemp()) await unlink(temp)
  }
}
