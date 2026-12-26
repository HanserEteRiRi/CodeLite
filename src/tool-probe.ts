import { randomBytes } from 'node:crypto'
import type { TokenUsage } from './core/context.ts'
import type { ModelMessage } from './core/model.ts'
import type { ModelConfig } from './model-config.ts'
import type { ProbeResult } from './model-provider.ts'

export const toolProbeTokens = 512
export const toolProbeTimeoutMs = 45_000
const prompt = 'Call probe_value exactly once with {}. Then reply with only the exact value it returns.'

function emptyObject(input: unknown) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0
}

export async function probeTools(
  { provider, ...connection }: ModelConfig, signal: AbortSignal, timeoutMs = toolProbeTimeoutMs,
): Promise<ProbeResult & { ms: number }> {
  signal.throwIfAborted()
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  const timeout = AbortSignal.timeout(timeoutMs)
  const active = AbortSignal.any([signal, timeout])
  let diagnostic = '无法完成模型工具检测'
  let usage: TokenUsage | undefined
  try {
    const session = await provider.createSession({
      ...connection, autoCompact: false, compactableTools: new Set(), maxOutputTokens: toolProbeTokens,
      systemPrompt: () => 'Follow the tool test instructions exactly.',
      tools: [{
        name: 'probe_value', description: 'Return a random test value.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      }],
      onError: message => { diagnostic = message },
      onUsage: value => { usage = value },
      onText: () => {}, onBudget: () => {}, onCompact: () => {}, onSnip: () => {}, onSummary: () => {},
    })
    active.throwIfAborted()
    const turn = session.startTurn()
    const user: ModelMessage = { type: 'user.message', text: prompt }
    const first = await turn.respond([user], active)
    active.throwIfAborted()
    const call = first.type === 'tools' && first.calls.length === 1 ? first.calls[0] : undefined
    if (!call?.id.trim() || call.name !== 'probe_value' || !emptyObject(call.input)) {
      return { ok: false, ms: elapsed(), reason: '模型未正确调用一次无参数的 probe_value' }
    }

    // 只在调用通过校验后生成答案。同一回合保留适配器记录的原生工具调用块。
    const output = randomBytes(6).toString('hex')
    const firstUsage = usage
    usage = undefined
    const second = await turn.respond([
      user, { type: 'tool.requested', call },
      { type: 'tool.result', callId: call.id, status: 'success', output },
    ], active)
    active.throwIfAborted()
    if (second.type !== 'final' || second.text.trim() !== output) {
      return { ok: false, ms: elapsed(), reason: '模型未原样返回工具结果' }
    }
    return { ok: true, capped: false, ms: elapsed(), usage: totalUsage(firstUsage, usage) }
  } catch {
    signal.throwIfAborted()
    return { ok: false, ms: elapsed(), reason: timeout.aborted ? '模型请求超时' : diagnostic }
  }
}

function totalUsage(first?: TokenUsage, second?: TokenUsage) {
  if (!first || !second) return
  const input = first.input + second.input
  const output = first.output + second.output
  if (Number.isSafeInteger(input + output)) return { input, output }
}
