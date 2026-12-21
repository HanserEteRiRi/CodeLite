import { createInterface } from 'node:readline/promises'
import { PassThrough, Writable } from 'node:stream'
import type { ReadStream, WriteStream } from 'node:tty'

export function openSetupInput(input: ReadStream = process.stdin, output: WriteStream = process.stdout) {
  const unsafe = new Error('无法安全隐藏输入，请在交互式终端中运行配置向导。')
  if (!input.isTTY || !output.isTTY || !input.readable || !output.writable ||
      typeof input.setRawMode !== 'function') throw unsafe

  const wasRaw = input.isRaw
  let closed = false
  let pending: PassThrough | undefined

  function forward(chunk: Buffer | string) {
    pending?.write(chunk)
  }

  function close() {
    if (closed) return
    closed = true
    input.pause()
    input.off('data', forward)
    input.off('end', close)
    input.off('close', close)
    pending?.destroy()
    try {
      if (input.isRaw !== wasRaw) input.setRawMode(wasRaw)
    } finally {
      input.off('error', close)
    }
  }

  input.on('error', close)
  try {
    input.setRawMode(true)
    if (closed || !input.isRaw) throw unsafe
  } catch {
    close()
    throw unsafe
  }
  input.once('end', close)
  input.once('close', close)
  input.on('data', forward)
  input.resume()

  function ask(prompt: string, secret = false): Promise<string | undefined> {
    if (closed) return Promise.resolve(undefined)
    if (pending) throw new Error('请先完成当前输入。')
    if (!input.isRaw) {
      close()
      throw unsafe
    }

    // 每题独立编辑，隔离多行粘贴和 Ctrl+Y 可恢复的剪切内容。
    const keys = new PassThrough()
    pending = keys
    const lines = createInterface({
      input: keys, terminal: true, historySize: 0, prompt,
      output: secret ? new Writable({ write(_chunk, _encoding, done) { done() } }) : output,
    })

    return new Promise(resolve => {
      keys.once('close', () => lines.close())
      lines.once('SIGINT', () => lines.close())
      lines.once('line', answer => {
        pending = undefined
        resolve(answer)
        lines.close()
        keys.destroy()
      })
      lines.once('close', () => {
        if (secret) output.write('\r\n')
        if (pending === keys) {
          close()
          resolve(undefined)
        }
      })
      if (secret) output.write(prompt)
      else lines.prompt()
    })
  }

  return { ask, close }
}
