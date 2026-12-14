# CodeLite

CodeLite 是一个逐步重建的终端编程助手。当前版本只支持查看帮助和报告参数错误。

## 第 1 步 · 从终端启动程序

在项目根目录使用 Node.js 24 运行以下命令，无需安装依赖。

```powershell
node src/main.ts --help
node src/main.ts --oops
node --test tests/cli.test.ts
```

第一条显示帮助，第二条演示参数错误，第三条自动验证这些行为。

打开 [程序入口](src/main.ts)，找到 `process.argv.slice(2)`。Node.js 将运行程序的位置和脚本路径放在参数列表的前两项，剩余部分才是你输入的选项。

试着把 `--help` 换成 `-h`，再换成 `--oops`。每次运行后，在 PowerShell 输入 `$LASTEXITCODE`。帮助命令返回 0，参数错误返回 1。[自动化测试](tests/cli.test.ts) 会启动独立进程检查输出和这个数字。
