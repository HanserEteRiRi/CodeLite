import { defineTool } from '../core/tools.ts'

export const askUserTool = defineTool({
  name: 'ask_user',
  description: '通过 question 字段向用户提出一个问题，等待用户回答。',
  parse(input) {
    if (Reflect.ownKeys(input).length !== 1 || !Object.hasOwn(input, 'question')) return
    const { question } = input
    if (typeof question !== 'string') return
    return question.trim() || undefined
  },
  run(question) {
    return { question }
  },
})
