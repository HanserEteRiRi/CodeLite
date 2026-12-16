import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { checkedDirectory, readInstructionBytes } from './instruction-file.ts'
import { parseMcpConfig, type McpServer } from './mcp-config.ts'

const maxBytes = 256 * 1024

export class McpStoreError extends Error {}

export async function readMcpConfig(root: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error()
  const base = await realpath(root)
  const directory = join(base, '.code-lite')
  const path = join(directory, 'mcp.json')
  const temporary = path + '.tmp'

  async function checkDirectory() {
    if (await realpath(base) !== base) throw new Error()
    return checkedDirectory(base, '.code-lite').catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
      throw error
    })
  }

  const original = await checkDirectory() ? await readInstructionBytes(path, maxBytes) : undefined
  const servers = original
    ? parseMcpConfig(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(original)))
    : []
  if (!servers) throw new Error()

  async function save(next: McpServer[]) {
    const validated = parseMcpConfig({ version: 1, servers: next })
    if (!validated) throw new Error()
    const bytes = Buffer.from(JSON.stringify({ version: 1, servers: validated }, null, 2) + '\n')
    if (bytes.length > maxBytes) throw new Error()
    if (!await checkDirectory()) {
      if (original) throw new Error()
      await mkdir(directory, { mode: 0o700 })
      await checkedDirectory(base, '.code-lite')
    }

    // 固定的临时文件名兼作写锁。独占创建失败时保留其他进程的文件。
    const file = await open(temporary, 'wx', 0o600).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
        throw new McpStoreError('mcp.json.tmp 已存在，请稍后重试。若上次写入中断，请先检查该临时文件。')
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
        throw new McpStoreError('确认期间 MCP 配置已变化，未覆盖。请重新列出后再试。')
      }
      await rename(temporary, path)
    } catch (error) {
      if (await sameFile()) await unlink(temporary)
      throw error
    }
  }
  return { servers, save }
}
