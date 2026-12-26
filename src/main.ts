#!/usr/bin/env node
import { cliName, commands, parseInvocation } from './cli.ts'

const { command: result, args, ...flags } = parseInvocation(process.argv.slice(2))

if (result === 'invalid-config') {
  console.error('请使用 config setup、config show、config test [--tools]、config save [--with-credential] 或 config clear。请勿在参数中输入凭证。')
  process.exitCode = 1
} else if (result === 'invalid-mcp') {
  console.error(`MCP 参数无效，请核对名称、资源 URI、JSON 对象、传输方式和变量引用。模板参数值必须是字符串。运行 ${cliName} --help 查看示例。`)
  process.exitCode = 1
} else if (result === 'invalid-skills') {
  console.error(`请使用 skills list、show、add 或 remove。运行 ${cliName} --help 查看参数。`)
  process.exitCode = 1
} else if (result === 'invalid-sessions') {
  console.error('请使用 sessions、sessions show <ID>、sessions rename <ID> "新标题" 或 sessions delete <ID>。')
  process.exitCode = 1
} else if (result === 'missing-session') {
  console.error('请使用 chat --resume <ID> 或 chat --resume-title "标题" 指定要恢复的会话。')
  process.exitCode = 1
} else if (result === 'missing-prompt') {
  console.error(`请提供任务，例如 ${cliName} ask "解释这个项目的入口"。`)
  process.exitCode = 1
} else if (result === 'unknown' || result === 'too-many') {
  const reason = result === 'too-many' ? '参数过多' : '无法识别参数'
  console.error(`${reason}，请运行 ${cliName} --help 查看用法。`)
  process.exitCode = 1
} else {
  try {
    const output = await commands[result].run(args, flags)
    if (typeof output === 'number') process.exitCode = output
    else console.log(output)
  } catch (error) {
    const missing = error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND'
    const repair = cliName === 'codelite' ? '请重新安装 CodeLite。' : '请在项目目录运行 npm ci。'
    console.error(missing ? `缺少运行依赖，${repair}` : '命令执行失败，请检查运行环境。')
    process.exitCode = 1
  }
}
