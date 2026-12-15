export const DEFAULT_CONTEXT_WINDOW = 128000
export const MAX_OUTPUT_TOKENS = 8192

export interface ContextBudget {
  input: number
  limit: number
  source: 'estimate' | 'calibrated'
}

export class ContextBudgetExceeded extends Error {
  constructor(budget: ContextBudget) {
    super(`上下文预算不足，预计输入 ${budget.input} 个 Token，上限 ${budget.limit}。请缩短问题或减少工具返回内容，chat 可用 /clear 清空历史。`)
  }
}

export interface TokenUsage {
  input: number
  output: number
}

export interface Calibration {
  messageCount: number
  usage: TokenUsage
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** SDK 合并后的计数是整次请求的总量，缓存写入和读取也占上下文。 */
export function readTokenUsage(value: unknown): TokenUsage | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const usage = value as Record<string, unknown>
  const input = usage.input_tokens
  const output = usage.output_tokens
  const created = usage.cache_creation_input_tokens ?? 0
  const cached = usage.cache_read_input_tokens ?? 0
  if (!count(input) || !count(output) || !count(created) || !count(cached)) return
  const total = input + created + cached
  if (!count(total + output)) return
  return { input: total, output }
}

function estimate(value: object) {
  return Math.ceil(Buffer.byteLength(JSON.stringify(value)) / 3)
}

export function contextBudget(
  request: { system: string, tools: readonly unknown[], messages: readonly unknown[] },
  contextWindow = DEFAULT_CONTEXT_WINDOW,
  calibration?: Calibration,
  outputReserve = MAX_OUTPUT_TOKENS,
): ContextBudget {
  const limit = contextWindow - outputReserve
  if (calibration && count(calibration.messageCount) && calibration.messageCount <= request.messages.length) {
    const { messageCount, usage } = calibration
    const extra = request.messages.slice(messageCount)
    const input = usage.input + usage.output + (extra.length ? estimate(extra) : 0)
    return { input, limit, source: 'calibrated' }
  }
  return { input: estimate(request), limit, source: 'estimate' }
}
