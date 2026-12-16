import { spawn } from 'node:child_process'
import { killTree } from './tools/process.ts'

const maxBytes = 1024 * 1024
const invalid = 'MCP 服务响应格式无效'
const closed = 'MCP 服务连接已关闭'
const cancelled = 'MCP 请求已取消'

export class StdioError extends Error {
  code?: number
}

type Options = {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  timeoutMs?: number
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function launch({ executable, args, cwd, env }: Options) {
  try {
    return spawn(executable, args, {
      cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
  } catch {
    throw new StdioError('MCP 服务启动失败')
  }
}

export function openStdio(options: Options) {
  const { signal, timeoutMs = 10_000 } = options
  if (signal?.aborted) throw new StdioError(cancelled)
  const child = launch(options)
  const pending = new Map<number, PromiseWithResolvers<unknown>>()
  let nextId = 1
  let failure: StdioError | undefined
  const done = Promise.withResolvers<boolean>()
  const cancel = () => stop(cancelled)
  const lifetime = new AbortController()
  let deadline: NodeJS.Timeout | undefined
  function setDeadline(ms?: number) {
    lifetime.signal.throwIfAborted()
    clearTimeout(deadline)
    if (ms !== undefined) deadline = setTimeout(() => stop('MCP 服务响应超时'), ms)
  }
  setDeadline(timeoutMs)
  let grace: NodeJS.Timeout | undefined
  let terminate: NodeJS.Timeout | undefined
  let fallback: NodeJS.Timeout | undefined

  function stop(message: string) {
    if (failure) return
    failure = new StdioError(message)
    lifetime.abort(failure)
    clearTimeout(deadline)
    signal?.removeEventListener('abort', cancel)
    for (const request of pending.values()) request.reject(failure)
    pending.clear()
    child.stdin.end()
    if (process.platform !== 'win32') {
      terminate = setTimeout(() => child.kill('SIGTERM'), 200)
    }
    grace = setTimeout(() => {
      killTree(child, success => {
        if (!success && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      })
    }, 300)
    fallback = setTimeout(() => {
      child.stdin.destroy()
      child.stdout.destroy()
      child.unref()
      done.resolve(false)
    }, 3000)
  }

  child.once('close', () => {
    stop(closed)
    clearTimeout(grace)
    clearTimeout(terminate)
    clearTimeout(fallback)
    done.resolve(true)
  })
  child.on('error', () => stop('MCP 服务启动失败'))
  child.stdin.on('error', () => stop(closed))
  child.stdout.on('error', () => stop(closed)).once('end', () => stop(closed))
  signal?.addEventListener('abort', cancel, { once: true })

  function send(fields: Record<string, unknown>) {
    if (failure) throw failure
    try {
      const line = JSON.stringify({ jsonrpc: '2.0', ...fields })
      if (Buffer.byteLength(line) + child.stdin.writableLength > maxBytes) {
        throw new StdioError('MCP 待发送数据超过上限')
      }
      child.stdin.write(line + '\n')
    } catch (error) {
      throw error instanceof StdioError ? error : new StdioError('MCP 请求发送失败')
    }
  }

  function receive(message: unknown) {
    if (!record(message) || message.jsonrpc !== '2.0') return stop(invalid)
    const { id, method, result, error } = message
    if ('method' in message) {
      if (typeof method !== 'string' || !method || 'result' in message || 'error' in message ||
        ('params' in message && !record(message.params) && !Array.isArray(message.params))) return stop(invalid)
      if (!('id' in message)) return
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) return stop(invalid)
      send(method === 'ping' ? { id, result: {} } : { id, error: { code: -32601, message: 'Method not found' } })
      return
    }

    if (typeof id !== 'number' || ('result' in message) === ('error' in message)) return stop(invalid)
    const request = pending.get(id)
    if (!request) return stop(invalid)
    if ('error' in message) {
      if (!record(error) || typeof error.code !== 'number' || !Number.isSafeInteger(error.code) ||
        typeof error.message !== 'string') return stop(invalid)
      const reason = new StdioError('MCP 服务返回请求错误')
      reason.code = error.code
      request.reject(reason)
    } else {
      request.resolve(result)
    }
    pending.delete(id)
  }

  // 按字节定位换行，凑齐整帧后才解码，避免截断跨块的多字节字符。
  const frame = Buffer.allocUnsafe(maxBytes)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let length = 0
  child.stdout.on('data', (chunk: Buffer) => {
    let start = 0
    while (!failure && start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      if (length + end - start > maxBytes) return stop('MCP 服务响应超过单帧上限')
      length += chunk.copy(frame, length, start, end)
      if (newline < 0) return
      try {
        receive(JSON.parse(decoder.decode(frame.subarray(0, length))))
      } catch {
        return stop(invalid)
      }
      length = 0
      start = newline + 1
    }
  })

  return {
    signal: lifetime.signal,
    setDeadline,
    async request(method: string, params: Record<string, unknown>): Promise<unknown> {
      const id = nextId++
      send({ id, method, params })
      const request = Promise.withResolvers<unknown>()
      pending.set(id, request)
      return request.promise
    },
    notify(method: string, params?: Record<string, unknown>) {
      send({ method, params })
    },
    async close() {
      stop(closed)
      if (!await done.promise) throw new StdioError('无法确认 MCP 服务已退出，请检查本机进程。')
    },
  }
}
