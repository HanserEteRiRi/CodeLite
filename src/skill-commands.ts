import { stripVTControlCharacters } from 'node:util'
import { discoverSkills, type SkillInfo } from './skills.ts'

export function skillLabel(skill: SkillInfo) {
  return `${skill.scope === 'project' ? '项目' : '用户'}技能  ${skill.name}`
}

export async function localSkills() {
  const catalog = await discoverSkills(process.cwd())
  if (catalog.skipped) console.error(`已跳过 ${catalog.skipped} 个无效或不可读的技能项。`)
  return catalog
}

export async function runSkills(name?: string) {
  const catalog = await localSkills()
  if (!name) {
    if (!catalog.entries.length) console.log('暂无可用技能，请检查项目或用户目录下的 .code-lite/skills。')
    for (const entry of catalog.entries) console.log(`${skillLabel(entry)}  ${entry.description}`)
    return 0
  }
  const entry = catalog.entries.find(item => item.name === name)
  if (!entry) {
    console.error('未找到该技能，请运行 skills list 核对名称。')
    return 1
  }
  try {
    const content = await catalog.load(name)
    const visible = stripVTControlCharacters(content).replaceAll('\r\n', '\n')
      .replace(/[^\P{Cc}\n\t]|\p{Bidi_Control}/gu, '�')
    console.log(skillLabel(entry) + '  ·  SKILL.md\n\n' + visible)
    return 0
  } catch {
    console.error('技能已变化或不可读，请重新检查。')
    return 1
  }
}
