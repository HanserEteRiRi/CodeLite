import { stripVTControlCharacters } from 'node:util'
import type { SessionEventType } from './session-store.ts'
import { projectHistory } from './summary.ts'

const labels = { success: '成功', error: '失败', denied: '拒绝', cancelled: '取消', unresolved: '结果未知' }
const unfinished = '[回合未完成，工具执行结果未知]'
type ToolState = { name: string, status: keyof typeof labels }

function invalid(): never {
  throw new Error('会话历史无效')
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  return value as Record<string, unknown>
}

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) invalid()
  return value
}

// 日志内容不可信。正文续行缩进，工具名和 ID 保持单行。
function display(value: string, multiline = true) {
  return stripVTControlCharacters(value).replace(/\r\n?|\p{Zl}|\p{Zp}/gu, '\n')
    .replace(/[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu, c => c === '\n' ? (multiline ? '\n  ' : ' ') : '')
}

function tool(name: string, id: string) {
  return display(name, false) + ' [' + display(id, false) + ']'
}

function statuses(value: unknown, stopped: boolean) {
  if (!Array.isArray(value)) invalid()
  const result = new Map<string, ToolState>()
  for (const entry of value as unknown[]) {
    const item = object(entry)
    const id = text(item.id)
    const status = text(item.status)
    if (!Object.hasOwn(labels, status) || (!stopped && status === 'unresolved') || result.has(id)) invalid()
    result.set(id, { name: stopped ? text(item.name) : '', status: status as keyof typeof labels })
  }
  return result
}

// 追加、恢复和查看共用同一套顺序检查。旧日志和未执行的调用可以没有执行记录。
export function createToolJournal() {
  const tools = new Map<string, ToolState>()
  let started = false
  let pending: string | undefined

  function accept(type: SessionEventType, checkpoint?: unknown) {
    if (type === 'tool-start' || type === 'tool-end') {
      const item = object(checkpoint)
      const id = text(item.id)
      if (!started || Object.keys(item).length !== 2) invalid()
      if (type === 'tool-start') {
        if (pending !== undefined || tools.has(id)) invalid()
        tools.set(id, { name: text(item.name), status: 'unresolved' })
        pending = id
      } else {
        const status = text(item.status)
        if (pending !== id || !Object.hasOwn(labels, status) || status === 'unresolved') invalid()
        tools.get(id)!.status = status as ToolState['status']
        pending = undefined
      }
      return
    }
    if (tools.size) {
      const stopped = type === 'stopped'
      if (!stopped && (type !== 'turn' || pending !== undefined)) invalid()
      const final = object(checkpoint)
      const details = statuses(stopped ? final.tools : final.toolStatuses, stopped)
      for (const [id, state] of tools) {
        const detail = details.get(id)
        if (detail?.status !== state.status || (stopped && detail.name !== state.name)) invalid()
      }
    }
    started = type === 'begin'
    pending = undefined
    tools.clear()
  }
  return { accept, tools }
}

function showStopped(lines: string[], checkpoint: Record<string, unknown>) {
  const { status, reason, tools } = checkpoint
  if (status !== 'failed' && status !== 'cancelled') invalid()
  lines.push(status === 'failed' ? '[回合失败]' : '[回合取消]', '原因  ' + display(text(reason)))
  for (const [id, item] of statuses(tools, true)) {
    lines.push('工具 ' + tool(item.name, id) + '（' + labels[item.status] + '）')
  }
}

function showHistory(lines: string[], checkpoint: Record<string, unknown>, summary: boolean, inherited: boolean) {
  if (!Array.isArray(checkpoint.messages)) invalid()
  const messages = projectHistory(checkpoint.messages, checkpoint.messages.length, 'checkpoint')
  if (!messages) invalid()
  if (inherited && !summary) lines.push('[继承的会话上下文]')
  if (checkpoint.snipped === true) lines.push('[已裁剪上下文]')
  const summarized = summary || checkpoint.summarized === true
  const last = messages.findLastIndex(m => m.role === 'user' && typeof m.content === 'string')
  // 继承的检查点从头展示，摘要已包含在其中。
  if (summary || (summarized && !inherited && last > 1)) {
    lines.push('摘要  ' + display(text(messages[1]?.content)))
  }
  if (summary) return
  if (last < 0 && !inherited) invalid()
  const details = checkpoint.toolStatuses === undefined ? undefined : statuses(checkpoint.toolStatuses, false)
  const names = new Map<string, string>()
  // 同一个调用 ID 可以跨轮复用。附加状态仅描述最后一轮。
  for (let i = inherited ? 0 : last; i < messages.length; i++) {
    const { role, content } = messages[i]!
    if (typeof content === 'string') {
      const label = role === 'user' ? '用户' : summarized && i === 1 ? '摘要' : '助手'
      lines.push(label + '  ' + display(content))
      continue
    }
    for (const block of content) {
      if (block.type === 'text') lines.push('助手  ' + display(block.text))
      if (block.type === 'tool_use') {
        names.set(block.id, block.name)
        lines.push('工具  ' + tool(block.name, block.id), '  参数  ' + display(JSON.stringify(block.input)))
      }
      if (block.type === 'tool_result') {
        const id = block.tool_use_id
        const name = names.get(id)
        if (!name || typeof block.content !== 'string') invalid()
        let label = block.is_error ? '未成功' : '成功'
        if (details && i >= last) {
          const detail = details.get(id)
          if (!detail || (detail.status !== 'success') !== Boolean(block.is_error)) invalid()
          label = labels[detail.status]
          details.delete(id)
        }
        lines.push('结果  ' + tool(name, id) + '（' + label + '）  ' + display(block.content))
      }
    }
  }
  if (details?.size) invalid()
}

export function createTranscript() {
  const lines: string[] = []
  const journal = createToolJournal()
  let previous: SessionEventType | undefined

  function accept(type: SessionEventType, checkpoint?: unknown) {
    journal.accept(type, checkpoint)
    if (type === 'tool-start' || type === 'tool-end') return
    if (previous === 'begin' && type !== 'turn' && type !== 'stopped') lines.push(unfinished)
    if (type === 'clear') lines.push('[已清空上下文]')
    if (type === 'stopped') showStopped(lines, object(checkpoint))
    if (type === 'turn' || type === 'summary') {
      showHistory(lines, object(checkpoint), type === 'summary', previous === undefined)
    }
    previous = type
  }

  function finish(truncated: boolean) {
    if (journal.tools.size) {
      const tools = [...journal.tools].map(([id, item]) => '工具 ' + tool(item.name, id) + '（' + labels[item.status] + '）')
      return [...lines, '[回合未完成，请核对已执行的操作]', ...tools].join('\n')
    }
    const warn = previous === 'begin' || truncated
    return (warn ? [...lines, unfinished] : lines).join('\n') || '暂无会话记录。'
  }

  return { accept, finish }
}
