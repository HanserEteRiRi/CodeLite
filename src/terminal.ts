import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { createChat, runAsk } from './ask.ts'
import { modelConfig } from './model-config.ts'
import { runLimits } from './model-settings.ts'
import type { OnlineFlags } from './cli.ts'
import type { ReviewCommand, ReviewEdit } from './core/approval.ts'
import { MAX_OUTPUT_TOKENS, type ContextBudget, type TokenUsage } from './core/context.ts'
import type { TurnEvent } from './core/turn.ts'
import { runDemo } from './demo.ts'
import { readProjectInstructions } from './project-instructions.ts'
import { runSessions } from './session-commands.ts'
import { formatSkillStatus, localSkills, skillLabel } from './skill-commands.ts'
import { openAgentMcp } from './mcp-agent.ts'
import { formatMcpStatus } from './mcp-status.ts'

function plainText(text: string) {
  const plain = stripVTControlCharacters(text).replaceAll('\r\n', '\n')
  return plain.replace(/[^\P{Cc}\n\t]/gu, '�')
}

function display(text: string) {
  console.log(plainText(text))
}

// 终端展示摘要，回合历史保留原始输出。
function summarize(name: string | undefined, output: string): string {
  if (name === 'load_skill') return `已加载 SKILL.md（${Buffer.byteLength(output)} 字节）`
  if (name === 'read_skill_reference') return `已加载参考资料（${Buffer.byteLength(output)} 字节）`
  if (name === 'list_files') {
    const page = JSON.parse(output) as { entries: { name: string }[] }
    return page.entries.map(entry => entry.name).join('、')
  }
  if (name === 'read_file' || name === 'read_tool_result') {
    const page = JSON.parse(output) as { content: string }
    return page.content.trimEnd()
  }
  if (name === 'run_command') {
    const result = JSON.parse(output) as { exitCode: number, stdout: string }
    return `退出码 ${result.exitCode} · ${result.stdout.trimEnd()}`
  }
  return output
}

function createRenderer() {
  const tools = new Map<string, string>()
  return (event: TurnEvent) => {
    switch (event.type) {
      case 'user.message':
        tools.clear()
        return display(`任务  ${event.text}`)
      case 'assistant.progress':
        return display(`  进度  ${event.text}`)
      case 'tool.requested':
        tools.set(event.call.id, event.call.name)
        if (event.call.name.startsWith('mcp__')) return display('  请求外部工具  ' + event.call.name)
        if (event.call.name === 'list_mcp_resources') return display('  查询 MCP 资源目录')
        if (event.call.name === 'read_mcp_resource') return display('  申请读取 MCP 资源')
        if (event.call.name === 'list_mcp_prompts') return display('  查询 MCP 提示词目录')
        if (event.call.name === 'get_mcp_prompt') return display('  申请获取 MCP 提示词模板')
        return display(`  调用  ${event.call.name} ${JSON.stringify(event.call.input)}`)
      case 'tool.result': {
        const status = { success: '成功', denied: '拒绝', cancelled: '取消', error: '失败' }
        const text = event.status === 'success'
          ? summarize(tools.get(event.callId), event.output)
          : event.output
        const preview = text.length > 1600 ? text.slice(0, 1600).toWellFormed() + '…' : text
        return display(`  ${status[event.status]}  ${preview}`)
      }
      case 'assistant.final':
      case 'assistant.question':
        return display(`  助手  ${event.text}`)
      case 'turn.stopped':
        return display(`  停止  ${event.reason}`)
    }
  }
}

export function runTerminalDemo() {
  return runTerminal('demo')
}

export function runTerminalAsk(prompt: string, flags: OnlineFlags) {
  return runTerminal('online', prompt, undefined, flags)
}

export function runTerminalChat(save: { resume?: string } | undefined, flags: OnlineFlags) {
  return runTerminal('online', undefined, save, flags)
}

export async function reviewProjectInstructions(
  content: string, readLine: (prompt: string) => Promise<string | undefined>, preview: (text: string) => void,
) {
  const question = `将 AGENTS.md（${Buffer.byteLength(content)} 字节）随本次对话发送给模型吗？[y 同意 / v 查看 / N 跳过] `
  let answer = await readLine(question)
  if (answer?.trim().toLowerCase() === 'v') {
    const visible = content.replaceAll('\r\n', '\n')
      .replace(/[^\P{Cc}\n]|\p{Bidi_Control}|\p{Zl}|\p{Zp}/gu, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    preview(visible.split('\n').map(line => '│ ' + line).join('\n'))
    answer = await readLine('以上为 AGENTS.md 内容。允许本次发送吗？[y/N] ')
  }
  return /^(y|yes)$/i.test(answer?.trim() ?? '')
}

const chatHelp = '/help 查看帮助 · /context 查看预算 · /mcp 查看服务状态 · /skills 查看技能状态\n' +
  '/compact 请求模型摘要（可能计费） · /rename 标题 修改已保存的会话名 · /clear 清空对话 · /exit 退出'

function showContext({ input, limit, source }: ContextBudget) {
  const method = source === 'estimate' ? '本地估算' : '按服务用量校准'
  const remaining = input > limit ? `超出 ${input - limit}` : `剩余 ${limit - input}`
  display(`  上下文（${method}）  输入约 ${input} / ${limit} · ${remaining} · 输出预留 ${MAX_OUTPUT_TOKENS} tokens`)
}

async function chatLoop(
  chat: Awaited<ReturnType<typeof createChat>>,
  readLine: (prompt: string) => Promise<string | undefined>,
  signal: AbortSignal,
  mcpStatus = () => formatMcpStatus([]),
) {
  display('输入预算达到 50% 时可能省略旧工具正文，达到 70% 时可能裁剪较早的完整回合。')
  display(chatHelp)
  while (!signal.aborted) {
    const line = await readLine('你  > ')
    if (signal.aborted) return 130
    if (line === undefined) return 0
    const input = line.trim()
    if (!input) continue
    if (input === '/exit') return 0
    if (/^\/rename(?:\s|$)/u.test(input)) {
      const title = input.slice('/rename'.length).trim()
      if (!chat.saved) display('未开启会话保存。请用 chat --save 开始可保存的对话。')
      else if (!title) display('请使用 /rename 新标题。')
      else await runSessions('rename', chat.saved.id, title)
      continue
    }
    if (input === '/skills') {
      display(formatSkillStatus(chat.skillStatus()))
      continue
    }
    if (input === '/mcp') {
      display(mcpStatus())
      continue
    }
    if (input === '/context') {
      showContext(chat.context())
      continue
    }
    if (input === '/compact') {
      try {
        display(await chat.compact())
      } catch (error) {
        if (signal.aborted) return 130
        throw error
      }
      continue
    }
    if (input === '/clear') {
      await chat.clear()
      display('已清空对话上下文，工作区文件保持现状。')
      if (chat.saved) display('已保存空上下文。日志中的旧记录仍保留在本机。')
      continue
    }
    if (input === '/help') {
      display(chatHelp)
      continue
    }
    if (input.startsWith('/')) {
      display('未知命令，请输入 /help 查看会话命令。')
      continue
    }
    const turn = await chat.send(line)
    if (turn.status === 'cancelled') return 130
    if (turn.status === 'failed') {
      display('本轮未加入上下文，已执行的操作仍然有效。可以继续提问。')
    }
  }
  return 130
}

async function runTerminal(
  mode: 'demo' | 'online', prompt?: string, save?: { resume?: string }, flags?: OnlineFlags,
): Promise<number> {
  const config = mode === 'online' ? await modelConfig(process.env) : undefined
  if (typeof config === 'string') {
    console.error(config)
    return 1
  }
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  const lines = createInterface({
    input: process.stdin, output: process.stdout, crlfDelay: Infinity, signal, historySize: 0,
    terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY),
  })
  // 管道按行消费预先给出的脚本。交互终端只接收提示出现后输入的回答。
  const answers = lines.terminal ? undefined : lines[Symbol.asyncIterator]()
  let closed = false
  lines.once('close', () => { closed = true })
  lines.on('SIGINT', cancel)
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)

  async function readLine(prompt: string, connection?: AbortSignal): Promise<string | undefined> {
    if (signal.aborted || connection?.aborted) return
    if (!answers) {
      if (closed) return
      if (lines.line) {
        lines.write(null, { ctrl: true, name: 'e' })
        lines.write(null, { ctrl: true, name: 'u' })
      }
      return new Promise(resolve => {
        function finish(answer?: string) {
          lines.off('close', finish)
          connection?.removeEventListener('abort', disconnected)
          resolve(answer)
        }
        const disconnected = () => finish()
        lines.once('close', finish)
        connection?.addEventListener('abort', disconnected, { once: true })
        if (connection) lines.question(prompt, { signal: connection }, finish)
        else lines.question(prompt, finish)
      })
    }
    process.stdout.write(prompt)
    // 服务意外结束时放弃这次确认，迟到的回答不能转作下一次调用的许可。
    const disconnected = Promise.withResolvers<void>()
    const stopWaiting = () => disconnected.resolve()
    connection?.addEventListener('abort', stopWaiting, { once: true })
    try {
      const answer = await Promise.race([answers.next(), disconnected.promise])
      console.log()
      if (!signal.aborted && answer && !answer.done) return answer.value
    } finally {
      connection?.removeEventListener('abort', stopWaiting)
    }
  }

  async function confirm(prompt: string, connection?: AbortSignal): Promise<'once' | 'deny'> {
    const answer = await readLine(`  ${prompt} [y/N] `, connection)
    connection?.throwIfAborted()
    return answer && /^(y|yes)$/i.test(answer.trim()) ? 'once' : 'deny'
  }

  const reviewEdit: ReviewEdit = async request => {
    display(`  修改预览  ${request.target}\n${request.diff.trimEnd()}`)
    return { requestId: request.requestId, decision: await confirm('允许本次修改吗？') }
  }
  const reviewCommand: ReviewCommand = async request => {
    display(`  程序  ${request.executable}\n  参数  ${JSON.stringify(request.args)}`)
    display(`  目录  ${request.cwd}\n  超时  ${request.timeoutMs / 1000} 秒`)
    const question = config ? '允许运行并将输出发送给模型吗？' : '允许运行一次吗？'
    return { requestId: request.requestId, decision: await confirm(question) }
  }
  const render = createRenderer()
  const shared = { signal, reviewEdit, reviewCommand }
  let mcp: Awaited<ReturnType<typeof openAgentMcp>> | undefined
  try {
    if (config) {
      let limits: ReturnType<typeof runLimits>
      try {
        limits = runLimits(process.env)
      } catch (error) {
        console.error(error instanceof Error ? error.message : '模型运行上限无效。')
        return 1
      }
      display(`CodeLite · ${config.provider.label} · ${config.model} · ${new URL(config.baseURL).origin}\n工作区 ${process.cwd()}`)
      if (limits.maxRetries) display(`模型暂时不可用时，每个请求最多重试 ${limits.maxRetries} 次，可能增加费用。`)
      const instructions = flags?.instructions
      let projectInstructions: string | undefined
      // 自动发现仅限交互终端，避免把管道里的任务或工具审批当成发送许可。
      if (instructions || lines.terminal) {
        let content: string | undefined
        try {
          content = await readProjectInstructions(process.cwd())
        } catch (error) {
          console.error(error instanceof Error ? error.message : '无法读取项目指令 AGENTS.md。')
          if (instructions) return 1
        }
        if (instructions && !content) {
          console.error('已指定 --instructions，请在工作区根目录提供非空的 AGENTS.md。')
          return 1
        }
        if (content && (instructions || await reviewProjectInstructions(content, readLine, display))) {
          projectInstructions = content
          display('项目指令 AGENTS.md 已启用，本次会话固定使用启动时的版本。工具仍需单独审批。')
        } else if (content) display('已跳过 AGENTS.md。')
        if (signal.aborted) return 130
      }
      display('大型工具结果会临时保存到本机，清空会话或正常退出时清理。')
      let streaming = false
      let usage: TokenUsage | undefined
      const options: Parameters<typeof createChat>[1] = {
        ...shared,
        maxSteps: limits.maxSteps,
        retry: {
          maxRetries: limits.maxRetries,
          onRetry: (status, attempt, ms) => display(`模型服务 HTTP ${status}，${ms} ms 后第 ${attempt} 次重试。`),
        },
        ...(projectInstructions && { projectInstructions }),
        async confirmRead(call) {
          const action = plainText(`${call.name} ${JSON.stringify(call.input)}`)
          return await confirm(`允许 ${action} 并将结果发送给模型吗？`) === 'once'
        },
        onText(chunk) {
          if (!streaming) process.stdout.write('  助手  ')
          streaming = true
          process.stdout.write(plainText(chunk))
        },
        onError: message => console.error('\n' + message),
        onBudget(budget) {
          if (budget.input >= budget.limit * 0.85 && budget.input <= budget.limit) {
            showContext(budget)
            display('  输入预算已用至少 85%，请留意后续输入的大小。')
          }
        },
        onUsage(value) {
          usage = value
        },
        onPreview(bytes, saved) {
          const state = saved ? '完整结果已暂存，可按需分段读取' : '暂存失败，无法继续读取'
          display(`  工具结果 ${bytes} 字节，仅向模型提供预览。${state}。`)
        },
        onCompact(count, savedBytes) {
          display(`  轻量压缩  本次请求缩短了 ${count} 条旧工具结果，减少 ${savedBytes} 字节。`)
        },
        onSnip(count, savedTokens) {
          display(`  历史裁剪  本次请求省略了 ${count} 条早期消息，预计节省 ${savedTokens} 个 Token。`)
        },
        onSummary: display,
        onEvent(event) {
          const alreadyShown = streaming && event.type === 'assistant.final'
          if (streaming) console.log()
          streaming = false
          if (usage) {
            display(`  本次服务用量  输入 ${usage.input} · 输出 ${usage.output} tokens`)
            usage = undefined
          }
          if (!alreadyShown) render(event)
        },
      }
      if (flags?.skills) {
        const catalog = await localSkills()
        if (catalog.entries.length) {
          display(`已启用 ${catalog.entries.length} 项技能。模型将收到名称和简介，发送正文前会单独询问。`)
        } else display('未发现可用技能，本次不启用 load_skill。')
        options.skills = {
          catalog,
          async confirm(entry, reference) {
            return await confirm(`允许将${skillLabel(entry)} 的 ${reference ?? 'SKILL.md 正文'} 发送给模型吗？`) === 'once'
          },
        }
        if (signal.aborted) return 130
      }
      if (flags?.mcp?.length) {
        mcp = await openAgentMcp(flags.mcp, {
          signal, display,
          confirm: async (question, connection) => await confirm(question, connection) === 'once',
        })
        options.mcpTools = mcp.tools
        if (signal.aborted) return 130
      }
      if (prompt === undefined) {
        if (config.autoCompact) display('自动摘要已开启，输入预算达到 85% 时可能额外请求一次模型并产生费用。')
        const chat = await createChat(config, options, save).catch((error: unknown) => {
          if (!save) throw error
          console.error('无法打开会话，请核对 ID、工作区、模型协议、模型、服务地址以及本机日志的权限和完整性。')
        })
        if (!chat) return 1
        try {
          if (chat.saved) {
            if (save?.resume) display(`已恢复 ${chat.saved.count} 条消息，旧审批和临时结果已失效。原会话保持不变。`)
            if (chat.saved.interrupted) display('上次记录未完成，已退回最近的完整记录。请核对实际文件，程序不会重试旧操作。')
            display(`会话 ID  ${chat.saved.id}`)
            display('对话和工具数据将以明文保存在 ~/.code-lite/sessions 下，/clear 不删除日志。')
          }
          return await chatLoop(chat, readLine, signal, mcp?.status)
        } finally {
          await chat.close()
        }
      }
      const turn = await runAsk(prompt, config, options)
      if (turn.status === 'cancelled') return 130
      return turn.status === 'completed' || turn.status === 'waiting' ? 0 : 1
    }
    display('CodeLite · 离线演示\n使用预设模型和真实工具。按 y 批准，回车拒绝，Ctrl+C 退出。')
    const turn = await runDemo({
      ...shared,
      onWorkspace: root => display(`临时工作区 ${root}\n`),
      onRequest: step => display(`\n模型请求 ${step}`),
      onEvent: render,
    })
    display('\n临时工作区已清理。')
    if (turn.status === 'cancelled') return 130
    return turn.status === 'completed' ? 0 : 1
  } catch (error) {
    if (signal.aborted) return 130
    throw error
  } finally {
    await mcp?.close()
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
    lines.close()
  }
}
