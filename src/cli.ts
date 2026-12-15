import pkg from '../package.json' with { type: 'json' }

interface Command {
  aliases: string[]
  description: string
  run: (argument?: string) => string | Promise<number>
}

export const commands = {
  help: {
    aliases: ['-h', '--help', 'help'],
    description: '显示帮助',
    run: formatHelp,
  },
  version: {
    aliases: ['-v', '--version', 'version'],
    description: '显示版本号',
    run: () => pkg.version,
  },
  demo: {
    aliases: ['demo', '--demo'],
    description: '在临时目录体验离线 Agent 和逐次审批',
    async run() {
      const { runTerminalDemo } = await import('./terminal.ts')
      return runTerminalDemo()
    },
  },
  ask: {
    aliases: ['ask'],
    description: '向配置的 Anthropic 模型发送一轮任务',
    async run(prompt = '') {
      const { runTerminalAsk } = await import('./terminal.ts')
      return runTerminalAsk(prompt)
    },
  },
  chat: {
    aliases: ['chat'],
    description: '与配置的 Anthropic 模型连续对话，输入 /help 查看会话命令',
    async run() {
      const { runTerminalChat } = await import('./terminal.ts')
      return runTerminalChat()
    },
  },
} satisfies Record<string, Command>

type CommandName = keyof typeof commands
type ParseResult = CommandName | 'unknown' | 'too-many' | 'missing-prompt'

const aliases = new Map<string, CommandName>()
for (const name of Object.keys(commands) as CommandName[]) {
  for (const alias of commands[name].aliases) {
    if (aliases.has(alias)) throw new Error(`重复的命令别名 ${alias}`)
    aliases.set(alias, name)
  }
}

export function parseArgs(args: string[]): ParseResult {
  const [arg] = args
  if (arg === undefined) return 'help'
  if (aliases.get(arg) === 'ask') {
    if (args.length > 2) return 'too-many'
    return args[1]?.trim() ? 'ask' : 'missing-prompt'
  }
  if (args.length > 1) return 'too-many'
  return aliases.get(arg) ?? 'unknown'
}

export function formatHelp(): string {
  const options = Object.values(commands).map(command =>
    `  ${command.aliases.join(', ')}    ${command.description}`
  )

  return `CodeLite · 终端编程助手

用法
  node src/main.ts [选项]
  node src/main.ts ask "你的问题"
  node src/main.ts chat

选项
${options.join('\n')}`
}
