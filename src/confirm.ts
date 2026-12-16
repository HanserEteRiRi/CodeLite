import { createInterface } from 'node:readline'

/** 一条命令共用一个输入迭代器，避免第一次确认时丢掉后续输入。 */
export function openConfirmations(onInterrupt?: () => void) {
  const lines = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 })
  const answers = lines[Symbol.asyncIterator]()
  const close = () => lines.close()
  lines.on('SIGINT', () => {
    onInterrupt?.()
    close()
  })

  async function ask(question: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    process.stdout.write(question + ' [y/N] ')
    signal?.addEventListener('abort', close, { once: true })
    try {
      const answer = await answers.next()
      signal?.throwIfAborted()
      return !answer.done && /^(y|yes)$/i.test(answer.value.trim())
    } finally {
      signal?.removeEventListener('abort', close)
    }
  }
  return { ask, close }
}

export async function confirmChange(question: string) {
  const prompts = openConfirmations()
  try {
    return await prompts.ask(question)
  } finally {
    prompts.close()
  }
}
