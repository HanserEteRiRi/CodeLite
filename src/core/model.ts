import { replayTurn, type ToolCall, type ToolResult, type TurnEvent } from './turn.ts'

export type ModelMessage =
  | { type: 'user.message', text: string }
  | { type: 'assistant.progress', text: string }
  | { type: 'tool.requested', call: ToolCall }
  | ({ type: 'tool.result', callId: string } & ToolResult)

export type ModelReply =
  | { type: 'progress', text: string }
  | { type: 'final', text: string }
  | { type: 'question', text: string }
  | { type: 'tools', calls: readonly ToolCall[] }

export interface Model {
  respond(messages: readonly ModelMessage[], signal?: AbortSignal): Promise<ModelReply>
}

function toMessage(event: TurnEvent): ModelMessage {
  const { type } = event
  switch (type) {
    case 'user.message':
    case 'assistant.progress':
      return { type, text: event.text }
    case 'tool.requested':
      return { type, call: structuredClone(event.call) }
    case 'tool.result':
      return { type, callId: event.callId, status: event.status, output: event.output }
    default:
      throw new Error('回合已经结束')
  }
}

function toEvents(turnId: string, reply: ModelReply): TurnEvent[] {
  if (reply.type === 'tools') {
    if (!reply.calls.length) throw new Error('工具调用列表不能为空')
    return reply.calls.map((call) => {
      if (!call.name.trim()) throw new Error('工具名不能为空')
      return { turnId, type: 'tool.requested', call: structuredClone(call) }
    })
  }

  if (!reply.text.trim()) throw new Error('模型回复不能为空')
  return [{ turnId, type: `assistant.${reply.type}`, text: reply.text }]
}

/** 只请求一次模型，由调用方决定何时追加事件、执行工具或继续对话。 */
export async function requestModelStep(
  model: Model,
  events: readonly TurnEvent[],
  signal?: AbortSignal,
): Promise<TurnEvent[]> {
  signal?.throwIfAborted()
  const turn = replayTurn(events)
  if (turn.status !== 'incomplete') throw new Error('回合已经结束')
  const pending = turn.tools.find(tool => tool.status === 'unresolved')
  if (pending) throw new Error(`调用 ${pending.call.id} 未收到结果`)

  const reply = await model.respond(events.map(toMessage), signal)
  signal?.throwIfAborted()
  const next = toEvents(turn.turnId, reply)
  replayTurn([...events, ...next])
  return next
}
