import pkg from '../package.json' with { type: 'json' }

interface Command {
  aliases: string[]
  description: string
  run: (args: string[], instructions: boolean) => string | Promise<number>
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
    async run([prompt = '']: string[], instructions: boolean) {
      const { runTerminalAsk } = await import('./terminal.ts')
      return runTerminalAsk(prompt, instructions)
    },
  },
  chat: {
    aliases: ['chat'],
    description: '与配置的 Anthropic 模型连续对话，输入 /help 查看会话命令',
    async run([flag, id]: string[], instructions: boolean) {
      if (flag === '--resume-title' && id) {
        const { resolveTitle } = await import('./session-commands.ts')
        id = await resolveTitle(id)
        if (!id) return 1
      }
      const { runTerminalChat } = await import('./terminal.ts')
      return runTerminalChat(flag === '--save' ? {} : id ? { resume: id } : undefined, instructions)
    },
  },
  sessions: {
    aliases: ['sessions'],
    description: '离线查看、重命名或删除当前工作区的会话',
    async run([action, id, title]: string[]) {
      const { runSessions } = await import('./session-commands.ts')
      return runSessions(action, id, title)
    },
  },
} satisfies Record<string, Command>

type CommandName = keyof typeof commands
type ParseResult = CommandName | 'unknown' | 'too-many' | 'missing-prompt' | 'missing-session' | 'invalid-sessions'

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
  if (arg === 'chat' && args[1] === '--save' && args.length === 2) return 'chat'
  if (arg === 'chat' && (args[1] === '--resume' || args[1] === '--resume-title')) {
    if (args.length > 3) return 'too-many'
    return args[2]?.trim() ? 'chat' : 'missing-session'
  }
  if (arg === 'sessions') {
    if (args.length === 1 || (args[1] === 'list' && args.length === 2)) return 'sessions'
    if (args[1] === 'rename' && args.length === 4 && args[2] && args[3]?.trim()) return 'sessions'
    if ((args[1] === 'show' || args[1] === 'delete') && args.length === 3 && args[2]) return 'sessions'
    return 'invalid-sessions'
  }
  if (aliases.get(arg) === 'ask') {
    if (args.length > 2) return 'too-many'
    return args[1]?.trim() ? 'ask' : 'missing-prompt'
  }
  if (args.length > 1) return 'too-many'
  return aliases.get(arg) ?? 'unknown'
}

export function parseInvocation(argv: string[]) {
  // 只在命令名后消费开关，确保标题和其他参数中的同名文本保持原样。
  const instructions = (argv[0] === 'chat' || argv[0] === 'ask') && argv[1] === '--instructions'
  const args = instructions ? argv.toSpliced(1, 1) : argv
  return { command: parseArgs(args), args: args.slice(1), instructions }
}

export function formatHelp(): string {
  const options = Object.values(commands).map(command =>
    `  ${command.aliases.join(', ')}    ${command.description}`
  )

  return `CodeLite · 终端编程助手

用法
  node src/main.ts [选项]
  node src/main.ts ask [--instructions] "你的问题"
  node src/main.ts chat [--instructions]
  node src/main.ts chat --save          在用户目录以明文保存会话
  node src/main.ts chat --resume <ID>   从已保存的会话继续，另存为新会话
  node src/main.ts chat --resume-title "标题"   从唯一匹配的标题继续
  node src/main.ts sessions [list]
  node src/main.ts sessions show <ID>      离线查看对话和工具结果
  node src/main.ts sessions rename <ID> "新标题"
  node src/main.ts sessions delete <ID>    确认后删除本机会话

项目指令
  交互启动时可选择是否发送工作区 AGENTS.md。管道输入默认跳过。
  在 ask 或 chat 后紧跟 --instructions 表示同意本次发送，如 chat --instructions --save。

选项
${options.join('\n')}`
}
