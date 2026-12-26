import pkg from '../package.json' with { type: 'json' }
import { parseMcpCommand, serverNamePattern } from './mcp-config.ts'

export const cliName = import.meta.filename.endsWith('.ts') ? 'node src/main.ts' : 'codelite'

export interface OnlineFlags {
  instructions: boolean
  skills: boolean
  mcp?: { name: string, project: boolean }[]
}

interface Command {
  aliases: string[]
  description: string
  run: (args: string[], flags: OnlineFlags) => string | Promise<number>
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
    description: '向配置的模型发送一轮任务',
    async run([prompt = '']: string[], flags: OnlineFlags) {
      const { runTerminalAsk } = await import('./terminal.ts')
      return runTerminalAsk(prompt, flags)
    },
  },
  chat: {
    aliases: ['chat'],
    description: '与配置的模型连续对话，输入 /help 查看会话命令',
    async run([flag, id]: string[], flags: OnlineFlags) {
      if (flag === '--resume-title' && id) {
        const { resolveTitle } = await import('./session-commands.ts')
        id = await resolveTitle(id)
        if (!id) return 1
      }
      const { runTerminalChat } = await import('./terminal.ts')
      return runTerminalChat(flag === '--save' ? {} : id ? { resume: id } : undefined, flags)
    },
  },
  config: {
    aliases: ['config'],
    description: '管理用户模型配置或测试模型连接',
    async run(args: string[]) {
      if (args[0] === 'test') {
        const { runConnectionTest } = await import('./model-connection.ts')
        return runConnectionTest(args[1] === '--tools')
      }
      const { runConfig } = await import('./model-config.ts')
      return runConfig(args)
    },
  },
  mcp: {
    aliases: ['mcp'],
    description: '管理 MCP 配置，调用工具、读取资源或获取提示词模板',
    async run(args: string[]) {
      const { runMcp } = await import('./mcp-commands.ts')
      const command = parseMcpCommand(args)
      return command ? runMcp(command) : 1
    },
  },
  skills: {
    aliases: ['skills'],
    description: '离线管理本地技能包和查看参考资料',
    async run(args: string[]) {
      const { runSkills } = await import('./skill-commands.ts')
      const command = parseSkillCommand(args)
      return command ? runSkills(command) : 1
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
type ParseResult = CommandName | 'unknown' | 'too-many' | 'missing-prompt' | 'missing-session'
  | 'invalid-sessions' | 'invalid-skills' | 'invalid-mcp' | 'invalid-config'

const aliases = new Map<string, CommandName>()
for (const name of Object.keys(commands) as CommandName[]) {
  for (const alias of commands[name].aliases) {
    if (aliases.has(alias)) throw new Error(`重复的命令别名 ${alias}`)
    aliases.set(alias, name)
  }
}

export type SkillCommand =
  | { action: 'list' }
  | { action: 'show', name: string, reference?: string }
  | { action: 'add', project: boolean, source: string, name?: string }
  | { action: 'remove', project: boolean, name: string }

function parseSkillCommand([action = 'list', value, ...flags]: string[]): SkillCommand | undefined {
  if (action === 'list' && value === undefined) return { action }
  if (!value?.trim() || value.startsWith('--')) return
  if (action === 'show') {
    if (!flags.length) return { action, name: value }
    if (flags.length === 1 && flags[0]?.startsWith('references/')) return { action, name: value, reference: flags[0] }
    return
  }
  if (action !== 'add' && action !== 'remove') return
  let project = false
  let name: string | undefined
  while (flags.length) {
    const flag = flags.shift()
    if (flag === '--project' && !project) project = true
    else if (flag === '--name' && action === 'add' && !name) {
      name = flags.shift()
      if (!name?.trim() || name.startsWith('--')) return
    } else return
  }
  return action === 'remove' ? { action, name: value, project } : { action, source: value, project, ...(name && { name }) }
}

export function parseArgs(args: string[]): ParseResult {
  const [arg] = args
  if (arg === undefined) return 'help'
  if (arg === 'chat' && args[1] === '--save' && args.length === 2) return 'chat'
  if (arg === 'chat' && (args[1] === '--resume' || args[1] === '--resume-title')) {
    if (args.length > 3) return 'too-many'
    return args[2]?.trim() ? 'chat' : 'missing-session'
  }
  if (arg === 'config') {
    if (args.length === 3 && args[1] === 'test' && args[2] === '--tools') return 'config'
    if (args.length === 1 || (args.length === 2 && ['show', 'setup', 'test', 'save', 'clear'].includes(args[1] ?? ''))) return 'config'
    return args.length === 3 && args[1] === 'save' && args[2] === '--with-credential' ? 'config' : 'invalid-config'
  }
  if (arg === 'mcp') return parseMcpCommand(args.slice(1)) ? 'mcp' : 'invalid-mcp'
  if (arg === 'skills') return parseSkillCommand(args.slice(1)) ? 'skills' : 'invalid-skills'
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
  const flags: OnlineFlags = { instructions: false, skills: false }
  let index = 1
  // 只识别紧跟命令的开关，标题、会话 ID 和离线命令的参数保持原样。
  if (argv[0] === 'chat' || argv[0] === 'ask') {
    while (index < argv.length) {
      const option = argv[index]
      if (option === '--instructions') flags.instructions = true
      else if (option === '--skills') flags.skills = true
      else if (option === '--mcp' || option === '--project-mcp') {
        const name = argv[++index]
        if (!name || !serverNamePattern.test(name) || flags.mcp?.some(item => item.name === name)) {
          return { command: 'invalid-mcp' as const, args: [], ...flags }
        }
        flags.mcp ??= []
        flags.mcp.push({ name, project: option === '--project-mcp' })
      } else break
      index++
    }
  }
  const args = argv.toSpliced(1, index - 1)
  return { command: parseArgs(args), args: args.slice(1), ...flags }
}

export function formatHelp(): string {
  const options = Object.values(commands).map(command =>
    `  ${command.aliases.join(', ')}    ${command.description}`
  )

  return `CodeLite · 终端编程助手

用法
  ${cliName} [选项]
  ${cliName} config [show]    离线查看模型配置和来源，隐藏凭证
  ${cliName} config setup     交互设置模型、服务和上下文，Windows 支持隐藏输入凭证
  ${cliName} config test      确认后发送一次短消息，测试流式响应和耗时，可能计费
  ${cliName} config test --tools    确认后用隔离工具检测调用和回传，最多 2 次模型请求，可能计费
  ${cliName} config save [--with-credential]    从环境变量保存配置，Windows 可选加密保存凭证
  ${cliName} config clear     清除已保存的模型配置和凭证
  ${cliName} ask [--instructions] [--skills] [--mcp 名称] "你的问题"
  ${cliName} chat [--instructions] [--skills] [--project-mcp 名称]
  ${cliName} chat --save          在用户目录以明文保存会话
  ${cliName} chat --resume <ID>   从已保存的会话继续，另存为新会话
  ${cliName} chat --resume-title "标题"   从唯一匹配的标题继续
  ${cliName} sessions [list]
  ${cliName} sessions show <ID>      离线查看对话和工具结果
  ${cliName} sessions rename <ID> "新标题"
  ${cliName} sessions delete <ID>    确认后删除本机会话
  ${cliName} skills list             查看技能名称、来源和简介
  ${cliName} skills show <名称> [references/文件]   本地查看正文或参考资料
  ${cliName} skills add <目录或 SKILL.md> [--name 名称] [--project]
  ${cliName} skills remove <名称> [--project]   默认操作用户目录
  ${cliName} mcp [list] [--project]           只查看所选范围，默认用户目录
  ${cliName} mcp add <名称> [--project] [--env '键=\${VAR}'] -- <程序> [参数...]
  ${cliName} mcp add <名称> [--project] [--header '键=\${VAR}'] --url <地址>
  ${cliName} mcp remove <名称> [--project]
  ${cliName} mcp tools <名称> [--project]     确认后连接服务并列出工具
  ${cliName} mcp call <名称> <工具> [JSON对象] [--project]   连接和调用分别确认
  ${cliName} mcp resources <名称> [--project]      列出资源名称和 URI
  ${cliName} mcp read <名称> <URI> [--project]     确认后读取目录中的一份资源
  ${cliName} mcp prompts <名称> [--project]         列出提示词模板和参数
  ${cliName} mcp get <名称> <模板名> [JSON对象] [--project]   用字符串参数获取提示词
  可用 --protocol stdio 或 --protocol http 显式指定传输。变量只保存引用。

模型协议
  CODELITE_PROVIDER 默认为 anthropic。设为 openai 使用 OpenAI Responses，支持多轮对话与工具审批。
  config 只管理所选协议的配置。OpenAI 可用 OPENAI_MODEL、OPENAI_API_KEY 和 OPENAI_BASE_URL。

项目指令
  交互启动时可选择是否发送工作区 AGENTS.md。管道输入默认跳过。
  在 ask 或 chat 后紧跟 --instructions 表示同意本次发送，如 chat --instructions --save。
  加 --skills 允许发送技能名称和简介。模型请求加载正文时需单独批准，chat 中可用 /skills 查看加载状态。
  ask 和 chat 均可用 --mcp 名称 选择用户服务，--project-mcp 名称 选择项目服务。
  可重复选择不同名的 stdio 或 HTTP 服务。连接、工具调用、资源读取和模板获取分别确认。

选项
${options.join('\n')}`
}
