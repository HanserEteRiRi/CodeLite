import type { BigIntStats } from 'node:fs'
import { constants, lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'

const maxBytes = 32768
const normalize = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path

function unchanged(before: BigIntStats, current: BigIntStats) {
  return current.isFile() && current.nlink === 1n &&
    before.dev === current.dev && before.ino === current.ino && before.size === current.size &&
    before.mtimeNs === current.mtimeNs && before.ctimeNs === current.ctimeNs
}

async function readRootFile(workspace: string) {
  const root = await realpath(workspace)
  if (!(await lstat(root)).isDirectory()) throw new Error()
  const path = join(root, 'AGENTS.md')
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
    const buffer = Buffer.alloc(maxBytes + 1)
    let length = 0
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length)
      if (!bytesRead) break
      length += bytesRead
    }
    if (length !== Number(before.size) || !unchanged(before, await file.stat({ bigint: true })) ||
        !unchanged(before, await lstat(path, { bigint: true })) ||
        normalize(await realpath(path)) !== normalize(path)) throw new Error()

    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))
    if (text.includes('\0')) throw new Error()
    return text.trim() ? text : undefined
  } finally {
    await file.close()
  }
}

export async function readProjectInstructions(workspace: string): Promise<string | undefined> {
  try {
    return await readRootFile(workspace)
  } catch {
    throw new Error('无法读取项目指令 AGENTS.md。请检查文件是否发生变化，并确认它是无链接、不超过 32768 字节且不含 NUL 的 UTF-8 普通文件。')
  }
}
