const args = process.argv.slice(2)
const helpCommands = ['--help', '-h', 'help']

if (args.length === 0 || (args.length === 1 && helpCommands.includes(args[0]))) {
  console.log(`CodeLite · 终端编程助手

用法
  node src/main.ts [选项]

选项
  -h, --help, help    显示帮助`)
} else {
  console.error('无法识别参数，请运行 node src/main.ts --help 查看用法。')
  process.exitCode = 1
}
