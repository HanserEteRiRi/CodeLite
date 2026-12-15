import { stat } from 'node:fs/promises'
import { defineTool, type Tool } from '../core/tools.ts'
import type { ToolCall, ToolResult } from '../core/turn.ts'
import { findExecutable, isProgramName } from './executable.ts'
import { runProcess } from './process.ts'
import { openWorkspace } from './workspace.ts'

function parseCommand(input: ToolCall['input']) {
  if (Object.keys(input).some(key => !['command', 'args', 'cwd', 'timeoutMs'].includes(key))) return
  const { command, args = [], cwd = '.', timeoutMs = 30000 } = input
  if (!isProgramName(command)) return
  if (typeof cwd !== 'string' || !cwd.trim() || !cwd.isWellFormed()) return
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) return
  if (!Array.isArray(args)) return
  const values: string[] = []
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0') || !arg.isWellFormed()) return
    values.push(arg)
  }
  return { command, args: Object.freeze(values), cwd, timeoutMs }
}

/** 仅限定启动目录。获准的进程仍具有当前用户的系统权限。 */
export async function createCommandTool(root: string): Promise<Tool> {
  const resolveTarget = await openWorkspace(root)
  return defineTool({
    name: 'run_command',
    compactable: true,
    description: '逐次审批后运行前台程序。command 为程序名，args 为字符串数组，cwd 为相对目录，timeoutMs 默认 30000。',
    parse: parseCommand,
    async run(input, signal, { approveCommand }): Promise<ToolResult> {
      const cwd = await resolveTarget(input.cwd, 'directory', signal)
      if (typeof cwd !== 'string') return cwd
      const executable = await findExecutable(input.command)
      if (!executable) return { status: 'error', output: '找不到可直接启动的程序' }
      const before = await stat(executable, { bigint: true })
      const directory = await stat(cwd, { bigint: true })
      const command = Object.freeze({ executable, cwd, args: input.args, timeoutMs: input.timeoutMs })
      if (!await approveCommand(command)) return { status: 'denied', output: '未获命令执行授权' }

      // 审批后仍使用原先的绝对路径，并检查目录指向及程序版本。
      const current = await stat(executable, { bigint: true })
      const resolved = await resolveTarget(input.cwd, 'directory', signal)
      const actual = resolved === cwd ? await stat(cwd, { bigint: true }) : undefined
      if (actual?.dev !== directory.dev || actual.ino !== directory.ino ||
          current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) {
        return { status: 'denied', output: '程序或工作目录已变化，请重新审批' }
      }
      signal?.throwIfAborted()
      return runProcess(command, signal)
    },
  })
}
