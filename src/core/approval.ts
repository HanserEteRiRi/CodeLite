import { randomUUID } from 'node:crypto'
import type { ToolResult } from './turn.ts'

export interface Edit {
  readonly target: string
  readonly before: string | null
  readonly after: string
}

export interface EditReview extends Edit {
  readonly requestId: string
  readonly turnId: string
  readonly callId: string
}

export type ReviewEdit = (
  request: EditReview,
  signal?: AbortSignal,
) => Promise<{ requestId: string, decision: 'once' | 'turn' | 'deny' }>

export type ApplyEdit = (
  edit: Edit,
  readCurrent: (target: string) => Promise<string | null>,
  commit: (edit: Edit) => Promise<void>,
) => Promise<ToolResult>

function denied(): ToolResult {
  return { status: 'denied', output: '未获编辑授权' }
}

export function createEditSession(turnId: string, review?: ReviewEdit, signal?: AbortSignal) {
  const versions = new Map<string, string>()
  const closed = new AbortController()
  const stop = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal

  async function ask(request: EditReview) {
    if (!review) return 'deny'
    const interrupted = Promise.withResolvers<undefined>()
    const cancel = () => interrupted.resolve(undefined)
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const reply = await Promise.race([review(request, signal), interrupted.promise])
      if (reply?.requestId !== request.requestId) return 'deny'
      const { decision } = reply
      return decision === 'once' || decision === 'turn' ? decision : 'deny'
    } catch {
      return 'deny'
    } finally {
      stop.removeEventListener('abort', cancel)
    }
  }

  function forCall(callId: string): ApplyEdit {
    let used = false
    return async (input, readCurrent, commit) => {
      signal?.throwIfAborted()
      if (used || closed.signal.aborted) return denied()
      used = true
      const { target, before, after } = input
      const edit = Object.freeze({ target, before, after })
      // 同一文件只有沿用上次成功写入的内容，才能继续使用本回合授权。
      if (versions.get(target) !== before) versions.delete(target)
      if (before === after) return { status: 'success', output: '内容未变化' }

      let remember = versions.has(target)
      if (!remember) {
        const request = Object.freeze({ ...edit, turnId, callId, requestId: randomUUID() })
        const decision = await ask(request)
        signal?.throwIfAborted()
        if (closed.signal.aborted || decision === 'deny') return denied()
        remember = decision === 'turn'
      }

      try {
        const current = await readCurrent(target)
        signal?.throwIfAborted()
        if (closed.signal.aborted) return denied()
        if (current !== before) {
          versions.delete(target)
          return { status: 'error', output: '文件内容已变化，未写入' }
        }
        await commit(edit)
        if (remember && !stop.aborted) versions.set(target, after)
        return { status: 'success', output: '编辑已保存' }
      } catch {
        versions.delete(target)
        signal?.throwIfAborted()
        return { status: 'error', output: '文件读取或写入失败' }
      }
    }
  }

  function close() {
    closed.abort()
    versions.clear()
  }

  return { forCall, close }
}
