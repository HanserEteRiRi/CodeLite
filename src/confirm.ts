import { createInterface } from 'node:readline'

/** 离线命令单次确认，回车、输入结束或中断均取消。 */
export async function confirmChange(question: string) {
  const lines = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 })
  lines.on('SIGINT', () => lines.close())
  try {
    process.stdout.write(question + ' [y/N] ')
    for await (const line of lines) return /^(y|yes)$/i.test(line.trim())
    return false
  } finally {
    lines.close()
  }
}
