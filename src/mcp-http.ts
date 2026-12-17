import { validMcpUrl } from './mcp-config.ts'
import { supportedProtocol } from './mcp-discovery.ts'
import { McpHttpError, readHttpResult } from './mcp-http-response.ts'

interface HttpOptions {
  url: string
  headers: Record<string, string>
  signal?: AbortSignal
  timeoutMs?: number
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {})
}

export function openHttp(options: HttpOptions) {
  if (!validMcpUrl(options.url)) throw new McpHttpError('MCP HTTP 地址无效。')
  const headers = new Headers(options.headers)
  headers.set('Accept', 'application/json, text/event-stream')
  headers.delete('Mcp-Session-Id')
  headers.delete('MCP-Protocol-Version')
  const lifetime = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, lifetime.signal]) : lifetime.signal
  let timer: NodeJS.Timeout | undefined
  let nextId = 1
  let sessionId: string | undefined
  let closed = false

  function setDeadline(ms?: number) {
    clearTimeout(timer)
    if (ms !== undefined && !signal.aborted) {
      timer = setTimeout(() => lifetime.abort(new McpHttpError('MCP HTTP 请求超时。')), ms)
      timer.unref()
    }
  }
  setDeadline(options.timeoutMs ?? 10_000)

  function initialize(response: Response, result: unknown) {
    if (!result || typeof result !== 'object' || !('protocolVersion' in result) || !supportedProtocol(result.protocolVersion)) {
      throw new McpHttpError('MCP HTTP 服务返回了不支持的协议版本。')
    }
    headers.set('MCP-Protocol-Version', result.protocolVersion)
    const value = response.headers.get('Mcp-Session-Id')
    if (value !== null) {
      if (!/^[!-~]{1,1024}$/.test(value)) throw new McpHttpError('MCP HTTP 会话标识无效。')
      sessionId = value
      headers.set('Mcp-Session-Id', value)
    }
  }

  async function post(method: string, params?: Record<string, unknown>, id?: number): Promise<unknown> {
    try {
      signal.throwIfAborted()
      const body = JSON.stringify({ jsonrpc: '2.0', id, method, params })
      if (Buffer.byteLength(body) > 1024 * 1024) throw new McpHttpError('MCP HTTP 请求超过 1 MiB。')
      const requestHeaders = new Headers(headers)
      requestHeaders.set('Content-Type', 'application/json')
      const response = await fetch(options.url, {
        method: 'POST', headers: requestHeaders, body, signal, redirect: 'manual', credentials: 'omit',
      })
      const status = response.status
      if (!response.ok) {
        discard(response)
        if (status === 401 || status === 403) throw new McpHttpError('MCP HTTP 认证失败或权限不足，请检查请求头。')
        if (status >= 300 && status < 400) throw new McpHttpError('MCP HTTP 服务要求重定向，已停止连接。')
        if (status === 404 && sessionId) {
          sessionId = undefined
          const expired = new McpHttpError('MCP HTTP 会话已失效，请重新连接。')
          lifetime.abort(expired)
          throw expired
        }
        throw new McpHttpError(`MCP HTTP 服务返回状态码 ${status}。`)
      }
      const returnedId = response.headers.get('Mcp-Session-Id')
      if (method !== 'initialize' && returnedId !== null && returnedId !== sessionId) {
        discard(response)
        throw new McpHttpError('MCP HTTP 会话标识发生变化。')
      }
      if (id === undefined) {
        discard(response)
        if (status !== 202) throw new McpHttpError('MCP HTTP 服务未确认通知。')
        return
      }
      const result = await readHttpResult(response, id)
      if (method === 'initialize') initialize(response, result)
      return result
    } catch (error) {
      if (signal.aborted) {
        if (lifetime.signal.reason instanceof McpHttpError) throw lifetime.signal.reason
        throw new McpHttpError('MCP HTTP 请求已取消。')
      }
      if (error instanceof McpHttpError) throw error
      throw new McpHttpError('无法访问 MCP HTTP 服务，请检查地址和网络。')
    }
  }

  // 中断请求后只尝试一次会话清理，不重放工具调用。部分服务不允许客户端主动结束会话。
  async function close() {
    if (closed) return
    closed = true
    setDeadline()
    lifetime.abort()
    if (!sessionId) return
    try {
      const response = await fetch(options.url, {
        method: 'DELETE', headers, signal: AbortSignal.timeout(2000), redirect: 'manual', credentials: 'omit',
      })
      discard(response)
      if (response.ok || response.status === 405 || response.status === 404) return
    } catch {
      // 清理失败不能覆盖原始调用结果。
    }
    console.error('未能确认远程 MCP 会话已关闭。')
  }

  return {
    signal, setDeadline, close,
    get sessionId() { return sessionId },
    request(method: string, params: Record<string, unknown>) { return post(method, params, nextId++) },
    async notify(method: string, params?: Record<string, unknown>) { await post(method, params) },
  }
}
