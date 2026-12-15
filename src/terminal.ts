import { createInterface } from 'node:readline'
import { stripVTControlCharacters } from 'node:util'
import { modelConfig, runAsk } from './ask.ts'
import type { ReviewCommand, ReviewEdit } from './core/approval.ts'
import type { TurnEvent } from './core/turn.ts'
import { runDemo } from './demo.ts'

function plainText(text: string) {
  const plain = stripVTControlCharacters(text).replaceAll('\r\n', '\n')
  return plain.replace(/[^\P{Cc}\n\t]/gu, '�')
}

function display(text: string) {
  console.log(plainText(text))
}

// 终端展示摘要，回合历史保留原始输出。
function summarize(name: string | undefined, output: string): string {
  if (name === 'list_files') {
    const page = JSON.parse(output) as { entries: { name: string }[] }
    return page.entries.map(entry => entry.name).join('、')
  }
  if (name === 'read_file') {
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
        return display(`任务  ${event.text}`)
      case 'assistant.progress':
        return display(`  进度  ${event.text}`)
      case 'tool.requested':
        tools.set(event.call.id, event.call.name)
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
  return runTerminal()
}

export function runTerminalAsk(prompt: string) {
  return runTerminal(prompt)
}

async function runTerminal(prompt?: string): Promise<number> {
  const config = prompt === undefined ? undefined : modelConfig(process.env)
  if (typeof config === 'string') {
    console.error(config)
    return 1
  }
  const controller = new AbortController()
  const { signal } = controller
  const cancel = () => controller.abort()
  const lines = createInterface({ input: process.stdin, output: process.stdout, crlfDelay: Infinity, signal })
  const answers = lines[Symbol.asyncIterator]()
  lines.on('SIGINT', cancel)
  process.once('SIGINT', cancel)

  async function confirm(prompt: string): Promise<'once' | 'deny'> {
    process.stdout.write(`  ${prompt} [y/N] `)
    const answer = await answers.next()
    if (answer.done || !process.stdin.isTTY || signal.aborted) console.log()
    if (signal.aborted || answer.done) return 'deny'
    return /^(y|yes)$/i.test(answer.value.trim()) ? 'once' : 'deny'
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
  try {
    if (config && prompt !== undefined) {
      display(`CodeLite · ${config.model} · ${new URL(config.baseURL).origin}\n工作区 ${process.cwd()}`)
      let streaming = false
      const turn = await runAsk(prompt, config, {
        ...shared,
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
        onEvent(event) {
          if (streaming) {
            console.log()
            streaming = false
            if (event.type === 'assistant.final') return
          }
          render(event)
        },
      })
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
  } finally {
    process.off('SIGINT', cancel)
    lines.close()
  }
}
