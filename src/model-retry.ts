import timers from 'node:timers/promises'

export interface RetryPolicy {
  maxRetries: number
  onRetry: (status: number, attempt: number, delayMs: number) => void
}

const retryable = new Set([429, 500, 502, 503, 504, 529])

function retryDelay(header: string | null, attempt: number) {
  if (header) {
    if (/^\d+$/.test(header)) return Number(header) * 1000
    // Date.parse 也接受负数、小数等非日期输入，先检查 HTTP 日期的星期前缀。
    if (/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(header)) {
      const date = Date.parse(header)
      if (Number.isFinite(date)) return Math.max(0, date - Date.now())
    }
  }
  return 500 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100)
}

export function modelFetch({ maxRetries, onRetry }: RetryPolicy, send: typeof fetch = fetch): typeof fetch {
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 3) {
    throw new RangeError('模型重试次数必须为 0 到 3 的整数')
  }
  return async (input, init) => {
    const signal = init?.signal ?? undefined
    signal?.throwIfAborted()
    let response = await send(input, init)
    if (input instanceof Request || init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string') {
      return response
    }
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      if (response.redirected || !retryable.has(response.status)) break
      const delayMs = retryDelay(response.headers.get('retry-after'), attempt)
      if (delayMs > 10_000) break

      // 丢弃中间错误响应，不让底层流的清理阻塞取消。
      void response.body?.cancel().catch(() => undefined)
      signal?.throwIfAborted()
      onRetry(response.status, attempt, delayMs)
      await timers.setTimeout(delayMs, undefined, { signal })
      signal?.throwIfAborted()
      response = await send(input, init)
    }
    return response
  }
}
