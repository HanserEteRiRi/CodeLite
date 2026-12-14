import { formatHelp, parseArgs } from './cli.ts'

const result = parseArgs(process.argv.slice(2))

if (result === 'help') {
  console.log(formatHelp())
} else {
  const reason = result === 'too-many' ? '参数过多' : '无法识别参数'
  console.error(`${reason}，请运行 node src/main.ts --help 查看用法。`)
  process.exitCode = 1
}
