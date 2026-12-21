import { createClient, diagnostic, receiveMessage, type ConnectionOptions } from './anthropic-client.ts'
import { openConfirmations } from './confirm.ts'
import { readTokenUsage } from './core/context.ts'
import { modelConfig } from './model-config.ts'

const maxTokens = 8
const deadlineMs = 15_000

// 仅检测正常对话所需的 Messages 流，不建立 Agent 回合或调用工具。
export async function probeModel(config: ConnectionOptions, signal: AbortSignal, timeoutMs = deadlineMs) {
  signal.throwIfAborted()
  const timeout = AbortSignal.timeout(timeoutMs)
  const active = AbortSignal.any([signal, timeout])
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  try {
    const client = createClient(config)
    const stream = client.messages.stream({
      model: config.model,
      messages: [{ role: 'user', content: 'Reply with OK.' }],
      max_tokens: maxTokens,
    }, { signal: active })
    const message = await receiveMessage(stream, active)
    const capped = message.stop_reason === 'max_tokens'
    if (message.role !== 'assistant' || (!capped && message.stop_reason !== 'end_turn') ||
        message.content.some(block => !['text', 'thinking', 'redacted_thinking'].includes(block.type)) ||
        !message.content.some(block => block.type === 'text' && typeof block.text === 'string' && block.text.trim())) {
      return { ok: false as const, ms: elapsed(), reason: '服务已响应，但未返回正常结束的非空文本，请检查模型和流式协议' }
    }
    return { ok: true as const, ms: elapsed(), capped, usage: readTokenUsage(message.usage) }
  } catch (error) {
    signal.throwIfAborted()
    return { ok: false as const, ms: elapsed(), reason: diagnostic(error, timeout.aborted) }
  }
}

export async function runConnectionTest() {
  const config = await modelConfig(process.env)
  if (typeof config === 'string') {
    console.error(config)
    return 1
  }

  console.log(`模型  ${config.model} · 服务  ${new URL(config.baseURL).origin}`)
  console.log(`发送一次固定短消息「Reply with OK.」，最多请求 ${maxTokens} 个输出 Token，可能计费。不发送项目内容和对话历史。`)
  const controller = new AbortController()
  const cancel = () => controller.abort()
  const prompts = openConfirmations(cancel)
  process.once('SIGINT', cancel)
  process.once('SIGTERM', cancel)
  try {
    const confirmed = await prompts.ask('确认测试连接？', controller.signal)
    prompts.close()
    if (!confirmed) {
      console.log('已取消，未发送请求。')
      return controller.signal.aborted ? 130 : 0
    }
    const result = await probeModel(config, controller.signal)
    if (!result.ok) {
      console.error(`连接检测失败 · ${result.ms} ms · ${result.reason}。`)
      return 1
    }
    console.log(`连接成功 · 流式响应耗时 ${result.ms} ms${result.capped ? ' · 已达到检测输出上限' : ''}`)
    if (result.usage) console.log(`服务报告用量  输入 ${result.usage.input} · 输出 ${result.usage.output} Token`)
    return 0
  } catch (error) {
    if (!controller.signal.aborted) throw error
    console.error('已中止连接检测。已发出的请求仍可能计费。')
    return 130
  } finally {
    prompts.close()
    process.off('SIGINT', cancel)
    process.off('SIGTERM', cancel)
  }
}
