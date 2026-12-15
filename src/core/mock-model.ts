import type { Model, ModelReply } from './model.ts'

export function createMockModel(script: readonly ModelReply[]): Model {
  let index = 0
  return {
    async respond(_messages, signal) {
      signal?.throwIfAborted()
      const reply = script[index]
      if (!reply) throw new Error('模拟模型脚本已耗尽')
      index++
      return Promise.resolve(structuredClone(reply))
    },
  }
}
