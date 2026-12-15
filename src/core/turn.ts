export interface ToolCall {
  id: string
  name: string
  input: Readonly<Record<string, unknown>>
}

export interface ToolResult {
  status: 'success' | 'error' | 'denied' | 'cancelled'
  output: string
}

export type TurnEvent = { turnId: string } & (
  | { type: 'user.message', text: string }
  | { type: 'assistant.progress', text: string }
  | { type: 'tool.requested', call: ToolCall }
  | ({ type: 'tool.result', callId: string } & ToolResult)
  | { type: 'assistant.final', text: string }
  | { type: 'assistant.question', text: string }
  | { type: 'turn.stopped', status: 'failed' | 'cancelled', reason: string }
)

type ToolRecord = { call: ToolCall } & (
  | { status: 'unresolved', output?: never }
  | ToolResult
)

type TurnOutcome =
  | { status: 'incomplete' }
  | { status: 'completed', answer: string }
  | { status: 'waiting', question: string }
  | { status: 'failed' | 'cancelled', reason: string }

export type TurnSnapshot = {
  turnId: string
  userMessage: string
  progress: string[]
  tools: ToolRecord[]
} & TurnOutcome

/** 仅根据单个回合的记录还原状态，回放时不会执行工具。 */
export function replayTurn(events: readonly TurnEvent[]): TurnSnapshot {
  const [first, ...rest] = events
  if (first?.type !== 'user.message') throw new Error('回合必须以用户消息开始')
  if (!first.turnId.trim()) throw new Error('回合 ID 不能为空')

  const progress: string[] = []
  const tools = new Map<string, ToolRecord>()
  let outcome: TurnOutcome = { status: 'incomplete' }

  for (const event of rest) {
    if (event.turnId !== first.turnId) throw new Error('不能混用不同回合的事件')
    if (outcome.status !== 'incomplete') throw new Error('回合已经结束')

    const { type } = event
    switch (type) {
      case 'user.message':
        throw new Error('重复的用户消息')
      case 'assistant.progress':
        progress.push(event.text)
        break
      case 'tool.requested': {
        const { call } = event
        if (!call.id.trim()) throw new Error('调用 ID 不能为空')
        if (tools.has(call.id)) throw new Error(`重复的调用 ID ${call.id}`)
        tools.set(call.id, { call, status: 'unresolved' })
        break
      }
      case 'tool.result': {
        const record = tools.get(event.callId)
        if (!record) throw new Error(`未知的调用 ID ${event.callId}`)
        if (record.status !== 'unresolved') throw new Error(`重复的结果 ${event.callId}`)
        tools.set(event.callId, { call: record.call, status: event.status, output: event.output })
        break
      }
      case 'assistant.final':
      case 'assistant.question':
        for (const tool of tools.values()) {
          if (tool.status === 'unresolved') throw new Error(`调用 ${tool.call.id} 未收到结果`)
        }
        outcome = type === 'assistant.final'
          ? { status: 'completed', answer: event.text }
          : { status: 'waiting', question: event.text }
        break
      case 'turn.stopped':
        outcome = { status: event.status, reason: event.reason }
        break
      default:
        throw new Error(`不支持的回合事件 ${JSON.stringify(type satisfies never)}`)
    }
  }

  return {
    turnId: first.turnId,
    userMessage: first.text,
    progress,
    tools: [...tools.values()],
    ...outcome,
  }
}
