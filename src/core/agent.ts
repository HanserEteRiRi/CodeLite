import { createApprovalSession, type ReviewCommand, type ReviewEdit, type ToolPermissions } from './approval.ts'
import { ContextBudgetExceeded } from './context.ts'
import { requestModelStep, type Model } from './model.ts'
import { replayTurn, type ToolCall, type ToolResult, type TurnEvent } from './turn.ts'

export type ToolExecutor = (
  call: ToolCall,
  signal?: AbortSignal,
  permissions?: ToolPermissions,
) => Promise<ToolResult | { question: string }>

export const DEFAULT_MAX_STEPS = 12

export interface AgentOptions {
  turnId: string
  userMessage: string
  model: Model
  executeTool: ToolExecutor
  reviewEdit?: ReviewEdit
  reviewCommand?: ReviewCommand
  onEvent?: (event: TurnEvent) => void
  onToolStart?: (tool: Pick<ToolCall, 'id' | 'name'>) => Promise<void>
  onToolEnd?: (tool: { id: string, status: ToolResult['status'] }) => Promise<void>
  maxSteps?: number
  signal?: AbortSignal
}

/** 每一步只计一次模型请求，同批工具按请求顺序执行。 */
export async function runAgentTurn(options: AgentOptions): Promise<TurnEvent[]> {
  const approvals = createApprovalSession(options)
  try {
    return await runLoop(options, approvals.forCall)
  } finally {
    // 完成、追问、中断和异常退出都必须释放本轮权限。
    approvals.close()
  }
}

async function runLoop(
  options: AgentOptions,
  permissionsForCall: (id: string) => ToolPermissions,
): Promise<TurnEvent[]> {
  const { turnId, userMessage, model, executeTool, maxSteps = DEFAULT_MAX_STEPS, signal } = options
  if (!Number.isSafeInteger(maxSteps) || maxSteps <= 0) {
    throw new RangeError('maxSteps 必须是正安全整数')
  }
  const events: TurnEvent[] = []
  function record(event: TurnEvent) {
    events.push(event)
    // 终端只接收副本，避免显示逻辑改写回合历史。
    options.onEvent?.(structuredClone(event))
  }

  record({ turnId, type: 'user.message', text: userMessage })
  replayTurn(events)

  function stop(reason: string): TurnEvent[] {
    record(signal?.aborted
      ? { turnId, type: 'turn.stopped', status: 'cancelled', reason: '回合已取消' }
      : { turnId, type: 'turn.stopped', status: 'failed', reason })
    return events
  }

  for (let step = 0; step < maxSteps; step++) {
    let next: TurnEvent[]
    try {
      next = await requestModelStep(model, events, signal)
      signal?.throwIfAborted()
    } catch (error) {
      return stop(error instanceof ContextBudgetExceeded ? error.message : '模型请求失败')
    }
    for (const event of next) record(event)

    let question: string | undefined
    for (const event of next) {
      if (event.type === 'assistant.final' || event.type === 'assistant.question') return events
      if (event.type !== 'tool.requested') continue
      const { id: callId, name } = event.call
      let result: ToolResult
      const skip = signal?.aborted || question !== undefined
      // 日志写入失败必须中断回合，不能当作工具错误交给模型重试。
      if (!skip && options.onToolStart) await options.onToolStart({ id: callId, name })
      if (skip || signal?.aborted) {
        result = { status: 'cancelled', output: '工具未执行' }
      } else {
        try {
          const reply = await executeTool(structuredClone(event.call), signal, permissionsForCall(callId))
          if ('question' in reply) {
            question = reply.question
            result = question.trim()
              ? { status: 'success', output: question }
              : { status: 'error', output: '工具返回的问题为空' }
          } else {
            result = reply
          }
        } catch {
          // 取消时无法确认正在执行的调用是否完成，留给回放标记为 unresolved。
          if (signal?.aborted) continue
          result = { status: 'error', output: '工具执行失败' }
        }
      }
      if (!skip && options.onToolEnd) await options.onToolEnd({ id: callId, status: result.status })
      record({ turnId, type: 'tool.result', callId, status: result.status, output: result.output })
    }
    if (signal?.aborted) break
    if (question !== undefined) {
      if (!question.trim()) return stop('工具返回的问题为空')
      record({ turnId, type: 'assistant.question', text: question })
      return events
    }
  }
  return stop('模型请求次数已达上限')
}
