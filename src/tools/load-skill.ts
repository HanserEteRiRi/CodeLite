import { defineTool } from '../core/tools.ts'
import { validReference, type SkillCatalog, type SkillInfo } from '../skills.ts'

export interface SkillAccess {
  catalog: SkillCatalog
  confirm: (entry: SkillInfo, reference?: string) => Promise<boolean>
}

type LoadState = 'loaded' | 'denied' | 'failed'

export interface SkillStatus {
  skipped: number
  entries: { name: string, scope: SkillInfo['scope'], state: LoadState | 'idle' }[]
}

export function createSkillTools({ catalog, confirm }: SkillAccess) {
  const states = new Map<string, LoadState>()

  function status(): SkillStatus {
    return {
      skipped: catalog.skipped,
      entries: catalog.entries.map(({ name, scope }) => ({ name, scope, state: states.get(name) ?? 'idle' })),
    }
  }

  // 同一轮内已成功加载的正文不会因后续重复请求被拒绝或失败而消失。
  function record(name: string, state: LoadState) {
    if (states.get(name) !== 'loaded') states.set(name, state)
  }

  const load = defineTool({
    name: 'load_skill',
    description: '按目录中的准确名称申请读取 SKILL.md，获取本任务可参考的工作流程。只接受 name，不运行脚本。',
    parse(input) {
      if (Object.keys(input).length !== 1 || !Object.hasOwn(input, 'name')) return
      return catalog.entries.find(entry => entry.name === input.name)
    },
    async run(entry, signal) {
      if (!await confirm(entry)) {
        signal?.throwIfAborted()
        record(entry.name, 'denied')
        return { status: 'denied', output: '用户未授权发送技能正文' }
      }
      signal?.throwIfAborted()
      try {
        const content = await catalog.load(entry.name)
        signal?.throwIfAborted()
        record(entry.name, 'loaded')
        return { status: 'success', output: content }
      } catch {
        signal?.throwIfAborted()
        record(entry.name, 'failed')
        return { status: 'error', output: '技能已变化或无法读取，请重新启动会话以刷新目录' }
      }
    },
  })

  const reference = defineTool({
    name: 'read_skill_reference',
    description: '本轮 load_skill 成功后，按技能名称 name 和正文给出的包内相对路径 path（以 references/ 开头）申请一份文本资料。',
    parse(input) {
      if (Object.keys(input).length !== 2 || !Object.hasOwn(input, 'name') || !Object.hasOwn(input, 'path') ||
          typeof input.path !== 'string' || !validReference(input.path)) return
      const entry = catalog.entries.find(item => item.name === input.name)
      if (entry) return { entry, path: input.path }
    },
    async run({ entry, path }, signal) {
      if (states.get(entry.name) !== 'loaded') return { status: 'error', output: '请先在本轮用 load_skill 加载该技能' }
      if (!await confirm(entry, path)) return { status: 'denied', output: '用户未授权发送参考资料' }
      signal?.throwIfAborted()
      try {
        const content = await catalog.load(entry.name, path)
        signal?.throwIfAborted()
        return { status: 'success', output: content }
      } catch {
        signal?.throwIfAborted()
        return { status: 'error', output: '技能已变化或参考资料不可读' }
      }
    },
  })
  return { tools: catalog.entries.length ? [load, reference] : [], reset: () => states.clear(), status }
}
