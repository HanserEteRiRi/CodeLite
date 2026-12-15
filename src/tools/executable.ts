import { access, constants, realpath, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

export function isProgramName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(name)
}

// 只按 PATH 的绝对目录查找，避免切换工作目录后误运行其中的同名程序。
export async function findExecutable(name: string): Promise<string | undefined> {
  if (!isProgramName(name)) return
  const windows = process.platform === 'win32'
  if (name === 'node' || (windows && name.toLowerCase() === 'node.exe')) return realpath(process.execPath)
  const executable = windows && !/\.exe$/i.test(name) ? name + '.exe' : name
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, executable)
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return await realpath(candidate)
    } catch {
      continue
    }
  }
}
