import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedDirectory, readInstructionBytes } from './instruction-file.ts'

export class ConfigStoreError extends Error {}

export async function openConfigFile(root: string, name: 'model.json' | 'openai.json' | 'mcp.json', maxBytes: number) {
  if (!(await lstat(root)).isDirectory()) throw new Error()
  const base = await realpath(root)
  const directory = join(base, '.code-lite')
  const path = join(directory, name)
  const temporary = path + '.tmp'

  async function checkDirectory() {
    if (await realpath(base) !== base) throw new Error()
    return checkedDirectory(base, '.code-lite').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    })
  }

  const original = await checkDirectory() ? await readInstructionBytes(path, maxBytes) : undefined

  async function save(value: object | undefined) {
    const bytes = value === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(value, null, 2) + '\n')
    if (bytes.length > maxBytes) throw new Error()
    if (!await checkDirectory()) {
      if (original) throw new Error()
      await mkdir(directory, { mode: 0o700 })
      await checkedDirectory(base, '.code-lite')
    }

    // 固定的临时文件名兼作写锁。独占创建失败时保留其他进程的文件。
    const file = await open(temporary, 'wx', 0o600).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new ConfigStoreError(`${name}.tmp 已存在，请稍后重试。若上次写入中断，请先检查该临时文件。`)
      }
      throw error
    })
    const identity = await file.stat({ bigint: true }).catch(async (error: unknown) => {
      await file.close()
      throw error
    })
    async function sameFile() {
      await checkedDirectory(base, '.code-lite')
      const current = await lstat(temporary, { bigint: true })
      return current.isFile() && identity.dev === current.dev && identity.ino === current.ino
    }
    try {
      try {
        await file.writeFile(bytes)
      } finally {
        await file.close()
      }
      if (!await sameFile() || !(await readInstructionBytes(temporary, maxBytes))?.equals(bytes)) throw new Error()
      const current = await readInstructionBytes(path, maxBytes)
      if (original ? !current?.equals(original) : current !== undefined) {
        throw new ConfigStoreError(`确认期间 ${name} 配置已变化，未覆盖。请重新查看后再试。`)
      }
      if (value === undefined) {
        if (original) await unlink(path)
        await unlink(temporary)
      } else await rename(temporary, path)
    } catch (error) {
      if (await sameFile()) await unlink(temporary)
      throw error
    }
  }
  return { original, save }
}
