import { openConfirmations } from './confirm.ts'
import { modelConfig } from './model-config.ts'
import type { ConnectionOptions, ModelProvider } from './model-provider.ts'

const prompt = 'Reply with OK.'
const deadlineMs = 15_000

// 确认提示和请求使用同一个适配器，检测不创建会话。
export async function probeModel(
  { provider, ...connection }: ConnectionOptions & { provider: ModelProvider },
  signal: AbortSignal, timeoutMs = deadlineMs,
) {
  signal.throwIfAborted()
  const timeout = AbortSignal.timeout(timeoutMs)
  const active = AbortSignal.any([signal, timeout])
  const start = performance.now()
  const elapsed = () => Math.round(performance.now() - start)
  try {
    const result = await provider.probe(connection, prompt, active)
    active.throwIfAborted()
    return { ...result, ms: elapsed() }
  } catch {
    signal.throwIfAborted()
    return { ok: false as const, ms: elapsed(), reason: timeout.aborted ? '模型请求超时' : '无法完成模型连接检测' }
  }
}

export async function runConnectionTest() {
  const config = await modelConfig(process.env)
  if (typeof config === 'string') {
    console.error(config)
    return 1
  }

  console.log(`模型协议  ${config.provider.label} · 模型  ${config.model} · 服务  ${new URL(config.baseURL).origin}`)
  console.log(`发送一次固定短消息「${prompt}」，最多请求 ${config.provider.probeTokens} 个输出 Token，可能计费。不发送项目内容和对话历史。`)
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
