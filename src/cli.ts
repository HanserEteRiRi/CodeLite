const helpAliases = ['-h', '--help', 'help']

type ParseResult = 'help' | 'unknown' | 'too-many'

export function parseArgs(args: string[]): ParseResult {
  if (args.length === 0) return 'help'
  if (args.length > 1) return 'too-many'
  if (helpAliases.includes(args[0])) return 'help'
  return 'unknown'
}

export function formatHelp(): string {
  return `CodeLite · 终端编程助手

用法
  node src/main.ts [选项]

选项
  ${helpAliases.join(', ')}    显示帮助`
}
