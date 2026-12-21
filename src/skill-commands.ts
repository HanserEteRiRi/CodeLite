import { homedir } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { SkillCommand } from './cli.ts'
import { confirmChange } from './confirm.ts'
import { prepareSkillChange, SkillPackageError } from './skill-package.ts'
import { discoverSkills, type SkillInfo } from './skills.ts'
import type { SkillStatus } from './tools/load-skill.ts'

export function skillLabel(skill: Pick<SkillInfo, 'scope' | 'name'>) {
  return `${skill.scope === 'project' ? '项目' : '用户'}技能  ${skill.name}`
}

export function formatSkillStatus(status: SkillStatus | undefined) {
  if (!status) return '本次对话未启用技能。可用 chat --skills 启动。'
  const { entries, skipped } = status
  const labels = { idle: '未加载', loaded: '已加载', denied: '已拒绝', failed: '加载失败' }
  const loaded = entries.filter(entry => entry.state === 'loaded').length
  const lines = entries.length
    ? [`可用技能 ${entries.length} 项 · 最近一轮已加载 ${loaded} 项`]
    : ['未发现可用技能，请检查项目或用户目录下的 .code-lite/skills。']
  for (const entry of entries) lines.push(`  ${skillLabel(entry)} · ${labels[entry.state]}`)
  if (skipped) lines.push(`已跳过 ${skipped} 个无效或不可读的技能项。`)
  return lines.join('\n')
}

export async function localSkills() {
  const catalog = await discoverSkills(process.cwd())
  if (catalog.skipped) console.error(`已跳过 ${catalog.skipped} 个无效或不可读的技能项。`)
  return catalog
}

function visiblePath(path: string) {
  return path.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, '�')
}

async function changePackage(command: Extract<SkillCommand, { action: 'add' | 'remove' }>) {
  const root = command.project ? process.cwd() : homedir()
  const adding = command.action === 'add'
  const scope = command.project ? '项目' : '用户'
  try {
    const plan = await prepareSkillChange(root, command)
    console.log(`${adding ? '安装' : '卸载'}${scope}技能  ${plan.name}  ·  ${plan.files.length} 个文件  ${plan.bytes} 字节`)
    if (adding) console.log('源目录  ' + visiblePath(plan.directory))
    console.log('目标目录  ' + visiblePath(join(root, '.code-lite', 'skills', plan.name)))
    for (const path of plan.files) console.log('  ' + path)
    if (!await confirmChange(adding ? '安装整个目录及其中的附件？' : '永久删除上列技能包及其附件？')) {
      console.log('已取消。')
      return 0
    }
    await plan.apply()
    console.log(adding ? '已安装。' : '已卸载。')
    return 0
  } catch (error) {
    console.error(error instanceof SkillPackageError ? error.message :
      `无法${adding ? '安装' : '卸载'}${scope}技能，请检查路径、权限、SKILL.md、包大小和链接。请核对目标目录。`)
    return 1
  }
}

export async function runSkills(command: SkillCommand) {
  if (command.action === 'add' || command.action === 'remove') return changePackage(command)
  const catalog = await localSkills()
  if (command.action === 'list') {
    if (!catalog.entries.length) console.log('暂无可用技能，请检查项目或用户目录下的 .code-lite/skills。')
    for (const entry of catalog.entries) console.log(`${skillLabel(entry)}  ${entry.description}`)
    return 0
  }
  const { name, reference } = command
  const entry = catalog.entries.find(item => item.name === name)
  if (!entry) {
    console.error('未找到该技能，请运行 skills list 核对名称。')
    return 1
  }
  try {
    const content = await catalog.load(name, reference)
    const visible = stripVTControlCharacters(content).replaceAll('\r\n', '\n')
      .replace(/[^\P{Cc}\n\t]|\p{Bidi_Control}/gu, '�')
    console.log(skillLabel(entry) + '  ·  ' + (reference ?? 'SKILL.md') + '\n\n' + visible)
    return 0
  } catch {
    console.error('技能已变化或文件不可读，请检查名称和路径。')
    return 1
  }
}
