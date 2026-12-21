import { execFile, spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import type { Readable } from 'node:stream'
import type { CommandSpec } from '../core/approval.ts'
import type { ToolResult } from '../core/turn.ts'

type Outcome = 'exited' | 'timeout' | 'cancelled' | 'failed'

function captureOutput() {
  let remaining = 64 * 1024
  let truncated = false
  const output = { stdout: '', stderr: '' }

  function capture(name: keyof typeof output) {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
    return (chunk: Buffer) => {
      const count = Math.min(remaining, chunk.length)
      if (count < chunk.length) truncated = true
      // 两条流独立保留跨块字符。截断后不刷新未完成的 UTF-8 序列。
      if (count) output[name] += decoder.decode(chunk.subarray(0, count), { stream: true })
      remaining -= count
    }
  }

  function result(outcome: Outcome, exitCode: number | null = null): ToolResult {
    const ok = outcome === 'exited' && exitCode === 0
    return {
      status: ok ? 'success' : outcome === 'cancelled' ? 'cancelled' : 'error',
      output: JSON.stringify({ outcome, exitCode, ...output, truncated }),
    }
  }

  return { capture, result }
}

const windows = process.platform === 'win32'

export function killTree(child: ChildProcess, done: (success: boolean) => void) {
  const pid = child.pid
  if (!pid || pid <= 1 || pid === process.pid) return done(false)
  try {
    if (!windows) {
      // detached 使子进程成为独立进程组的组长。
      process.kill(-pid, 'SIGKILL')
      return done(true)
    }
    const root = process.env.SystemRoot
    if (!root || !isAbsolute(root) || child.exitCode !== null || child.signalCode !== null) {
      return done(false)
    }
    execFile(join(root, 'System32', 'taskkill.exe'), ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, shell: false, timeout: 2000 }, error => done(!error))
  } catch {
    done(false)
  }
}

export async function runProcess(command: CommandSpec, signal?: AbortSignal): Promise<ToolResult> {
  const { capture, result } = captureOutput()
  if (signal?.aborted) return result('cancelled')
  const { executable, args, cwd, timeoutMs } = command
  let child: ChildProcessByStdio<null, Readable, Readable>
  // 在本机执行项目脚本时，不把模型认证凭据传给子进程。
  const env = Object.fromEntries(Object.entries(process.env).filter(
    ([name]) => !/^(?:ANTHROPIC_(API_KEY|AUTH_TOKEN)|OPENAI_(API_KEY|ADMIN_KEY))$/i.test(name),
  ))
  try {
    child = spawn(executable, args, {
      cwd, env, shell: false, windowsHide: true, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    return result('failed')
  }

  return new Promise<ToolResult>(resolve => {
    let stopping: 'timeout' | 'cancelled' | undefined
    let closed = false
    let killed: boolean | undefined
    let failed = false
    let fallback: NodeJS.Timeout | undefined
    const timer = setTimeout(() => stop('timeout'), timeoutMs)
    const cancel = () => stop('cancelled')

    function finish(outcome: Outcome, code: number | null = null) {
      clearTimeout(timer)
      clearTimeout(fallback)
      signal?.removeEventListener('abort', cancel)
      resolve(result(outcome, code))
    }

    function checkStopped() {
      if (stopping && closed && killed !== undefined) finish(killed ? stopping : 'failed')
    }

    function stop(reason: 'timeout' | 'cancelled') {
      if (stopping) return
      stopping = reason
      // 进程树终止和输出管道关闭都必须得到确认，否则报告失败。
      fallback = setTimeout(() => {
        child.stdout.destroy()
        child.stderr.destroy()
        child.unref()
        finish('failed')
      }, 3000)
      killTree(child, success => {
        killed = success
        if (!success && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        checkStopped()
      })
    }

    const markFailed = () => { failed = true }
    child.stdout.on('data', capture('stdout')).on('error', markFailed)
    child.stderr.on('data', capture('stderr')).on('error', markFailed)
    child.on('error', markFailed)
    child.once('close', code => {
      closed = true
      if (stopping) checkStopped()
      else if (failed || code === null) finish('failed')
      else finish('exited', code)
    })
    signal?.addEventListener('abort', cancel, { once: true })
  })
}
