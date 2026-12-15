import { randomUUID } from 'node:crypto'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runAgentTurn } from './core/agent.ts'
import type { ReviewCommand, ReviewEdit } from './core/approval.ts'
import type { Model, ModelMessage, ModelReply } from './core/model.ts'
import { createToolRegistry } from './core/tools.ts'
import { replayTurn, type TurnEvent, type TurnSnapshot } from './core/turn.ts'
import { askUserTool } from './tools/ask-user.ts'
import { createCommandTool } from './tools/command.ts'
import { createFileTools } from './tools/files.ts'

export interface DemoOptions {
  signal: AbortSignal
  reviewEdit: ReviewEdit
  reviewCommand: ReviewCommand
  onEvent: (event: TurnEvent) => void
  onRequest: (step: number) => void
  onWorkspace: (root: string) => void
}

const path = 'hello.mjs'
const greeting = '你好，CodeLite！'
const original = "console.log('Hello')\n"
const expected = original.replace('Hello', greeting)

function call(id: string, name: string, input: Record<string, unknown>): ModelReply {
  return { type: 'tools', calls: [{ id, name, input }] }
}

function demoModel(onRequest: DemoOptions['onRequest'], scriptChanged: () => boolean): Model {
  let step = 0
  let denied = false

  function next(last: ModelMessage | undefined): ModelReply {
    if (last?.type === 'user.message') return { type: 'progress', text: '先检查示例目录和脚本内容。' }
    if (last?.type === 'assistant.progress') return call('list', 'list_files', {})
    if (last?.type !== 'tool.result') throw new Error('缺少工具结果')
    const { callId, status, output } = last
    if (status !== 'success' && status !== 'denied') throw new Error('演示工具执行失败')

    switch (callId) {
      case 'list': {
        const page = JSON.parse(output) as { entries: { name: string, type: string }[] }
        if (page.entries.some(item => item.name === path && item.type === 'file')) {
          return call('read', 'read_file', { path })
        }
        break
      }
      case 'read':
      case 'verify': {
        const page = JSON.parse(output) as { content: string, truncated: boolean }
        const before = callId === 'read'
        if (page.truncated || page.content !== (before || denied ? original : expected)) break
        if (before) return call('edit', 'edit_file', { path, search: 'Hello', replace: greeting })
        if (denied) return { type: 'final', text: '编辑未获批准，已复查文件并保留原文。' }
        return call('run', 'run_command', { command: 'node', args: [path] })
      }
      case 'edit':
        denied = status === 'denied'
        return call('verify', 'read_file', { path })
      case 'run': {
        if (scriptChanged()) throw new Error('等待审批期间脚本发生变化')
        if (status === 'denied') return { type: 'final', text: '文件修改已核对，已跳过运行。' }
        const run = JSON.parse(output) as { outcome: string, exitCode: number, stdout: string, truncated: boolean }
        if (run.outcome === 'exited' && run.exitCode === 0 && !run.truncated &&
            run.stdout.replace(/\r\n$/, '\n') === greeting + '\n') {
          return { type: 'final', text: '文件内容和运行输出均符合预期，验证通过。' }
        }
      }
    }
    throw new Error('演示结果与预期不符')
  }

  return {
    respond(messages, signal) {
      onRequest(++step)
      signal?.throwIfAborted()
      return Promise.resolve(next(messages.at(-1)))
    },
  }
}

export async function runDemo(options: DemoOptions): Promise<TurnSnapshot> {
  const root = await mkdtemp(join(tmpdir(), 'codelite-demo-'))
  const created = await lstat(root, { bigint: true })
  let turn: TurnSnapshot
  let cleaned = false
  try {
    const file = join(root, path)
    await writeFile(file, original, { flag: 'wx' })
    options.onWorkspace(root)
    const { executeTool } = createToolRegistry([
      askUserTool, ...await createFileTools(root), await createCommandTool(root),
    ])
    let changed = false
    const events = await runAgentTurn({
      turnId: randomUUID(),
      userMessage: '将 hello.mjs 中的 Hello 改成“你好，CodeLite！”并运行验证。',
      model: demoModel(options.onRequest, () => changed),
      executeTool,
      signal: options.signal,
      onEvent: options.onEvent,
      reviewEdit: options.reviewEdit,
      async reviewCommand(request, signal) {
        const reply = await options.reviewCommand(request, signal)
        // 审批等待期间脚本可能又被改动，只允许执行已核对的示例。
        if (reply.decision !== 'once' || signal?.aborted) return reply
        changed = true
        const info = await lstat(file)
        if (!info.isFile() || info.size !== Buffer.byteLength(expected) || await readFile(file, 'utf8') !== expected) {
          return { requestId: request.requestId, decision: 'deny' }
        }
        changed = false
        return reply
      },
    })
    turn = replayTurn(events)
  } finally {
    const current = await lstat(root, { bigint: true })
    if (current.dev === created.dev && current.ino === created.ino && current.isDirectory()) {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
      cleaned = true
    }
  }
  if (!cleaned) throw new Error('临时工作区已被替换，停止清理')
  return turn
}
