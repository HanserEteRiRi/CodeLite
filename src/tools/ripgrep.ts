import { access, constants, stat } from 'node:fs/promises'
import { delimiter, isAbsolute, join } from 'node:path'

// 只按 PATH 的绝对目录查找，避免切换搜索目录后误运行其中的同名程序。
export async function findRipgrep(): Promise<string | undefined> {
  const executable = process.platform === 'win32' ? 'rg.exe' : 'rg'
  for (const directory of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(directory)) continue
    const candidate = join(directory, executable)
    try {
      await access(candidate, constants.X_OK)
      if ((await stat(candidate)).isFile()) return candidate
    } catch {
      continue
    }
  }
}
