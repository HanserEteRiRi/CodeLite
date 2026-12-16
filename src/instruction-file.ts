import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { constants, lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

const maxBytes = 32768
const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

export async function checkedDirectory(parent: string, name: string) {
  const path = join(parent, name)
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error()
  return path
}

function unchanged(before: BigIntStats, current: BigIntStats) {
  return current.isFile() && current.nlink === 1n &&
    before.dev === current.dev && before.ino === current.ino && before.size === current.size &&
    before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs
}

export async function readInstructionBytes(path: string, maxBytes: number) {
  const before = await lstat(path, { bigint: true }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  })
  if (!before) return
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes) ||
      normalize(await realpath(path)) !== normalize(path)) throw new Error()

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!unchanged(before, await file.stat({ bigint: true }))) throw new Error()
    // 额外读取一个字节以识别并发增长，即使发生短读也不突破总上限。
    const buffer = Buffer.alloc(Number(before.size) + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== Number(before.size) || !unchanged(before, await file.stat({ bigint: true })) ||
        !unchanged(before, await lstat(path, { bigint: true })) ||
        normalize(await realpath(path)) !== normalize(path)) throw new Error()

    return buffer.subarray(0, length)
  } finally {
    await file.close()
  }
}

export async function readInstructionFile(path: string) {
  const bytes = await readInstructionBytes(path, maxBytes)
  if (!bytes) return
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (text.includes('\0')) throw new Error()
  const digest = createHash('sha256').update(bytes).digest('hex')
  return text.trim() ? { text, digest } : undefined
}
