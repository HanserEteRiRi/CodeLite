import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { readInstructionFile } from './instruction-file.ts'

export async function readProjectInstructions(workspace: string): Promise<string | undefined> {
  try {
    const root = await realpath(workspace)
    if (!(await lstat(root)).isDirectory()) throw new Error()
    return (await readInstructionFile(join(root, 'AGENTS.md')))?.text
  } catch {
    throw new Error('无法读取项目指令 AGENTS.md。请检查文件是否发生变化，并确认它是无链接、不超过 32768 字节且不含 NUL 的 UTF-8 普通文件。')
  }
}
