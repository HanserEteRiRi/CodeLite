const maxBytes = 1024 * 1024
const invalid = 'MCP HTTP 服务响应格式无效'

export class McpHttpError extends Error {}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// JSON 中没有 undefined，用它标记可以跳过的通知。
function parseMessage(text: string, id: number): unknown {
  const message: unknown = JSON.parse(text)
  if (!record(message) || message.jsonrpc !== '2.0') throw new McpHttpError(invalid)
  if ('method' in message) {
    if (typeof message.method !== 'string' || !message.method || 'result' in message || 'error' in message ||
      ('params' in message && !record(message.params) && !Array.isArray(message.params))) {
      throw new McpHttpError(invalid)
    }
    if ('id' in message) throw new McpHttpError('暂不支持 MCP HTTP 服务发起的请求')
    return undefined
  }
  if (message.id !== id || ('result' in message) === ('error' in message)) throw new McpHttpError(invalid)
  if ('error' in message) {
    const error = message.error
    if (!record(error) || !Number.isSafeInteger(error.code) || typeof error.message !== 'string') {
      throw new McpHttpError(invalid)
    }
    throw new McpHttpError('MCP HTTP 服务返回请求错误')
  }
  return message.result
}

function eventParser(id: number) {
  const data: string[] = []
  return (line: string): unknown => {
    if (line === '') {
      const text = data.join('\n')
      data.length = 0
      if (text) return parseMessage(text, id)
    } else if (line === 'data') {
      data.push('')
    } else if (line.startsWith('data:')) {
      data.push(line.slice(line[5] === ' ' ? 6 : 5))
    }
    return undefined
  }
}

export async function readHttpResult(response: Response, id: number): Promise<unknown> {
  if (response.body?.locked) throw new McpHttpError(invalid)
  const reader = response.body?.getReader()
  if (!reader) throw new McpHttpError(invalid)
  try {
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (type !== 'application/json' && type !== 'text/event-stream') {
      throw new McpHttpError('MCP HTTP 服务响应类型不支持')
    }
    const buffer = Buffer.allocUnsafe(maxBytes)
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    const parseLine = eventParser(id)
    let length = 0
    let start = 0
    for (;;) {
      const chunk = await reader.read().catch(() => { throw new McpHttpError('读取 MCP HTTP 响应失败') })
      if (chunk.done) break
      const value: unknown = chunk.value
      if (!(value instanceof Uint8Array)) throw new McpHttpError(invalid)
      if (length + value.length > maxBytes) throw new McpHttpError('MCP HTTP 服务响应超过 1 MiB')
      buffer.set(value, length)
      length += value.length
      if (type === 'application/json') continue

      // 按字节寻找完整行，跨块的 CRLF 只计一次，UTF-8 字符也不会被拆开解码。
      for (let i = length - value.length; i < length; i++) {
        if (buffer[i] !== 13 && buffer[i] !== 10) continue
        if (buffer[i] !== 10 || buffer[i - 1] !== 13) {
          const line = decoder.decode(buffer.subarray(start, i))
          const result = parseLine(start === 0 ? line.replace(/^\uFEFF/, '') : line)
          if (result !== undefined) return result
        }
        start = i + 1
      }
    }
    if (type === 'application/json') {
      const result = parseMessage(decoder.decode(buffer.subarray(0, length)).replace(/^\uFEFF/, ''), id)
      if (result !== undefined) return result
    }
    throw new McpHttpError(invalid)
  } catch (error) {
    throw error instanceof McpHttpError ? error : new McpHttpError(invalid)
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
