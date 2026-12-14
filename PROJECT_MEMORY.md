# CodeLite 重建进度

## 2026-12-15 · 第 1 步

新版在 codex/rebuild 分支从零开始。保留旧版 main。以功能规格和新版验收场景指导开发，目录可重新设计。

当前只实现命令行帮助和参数错误处理。入口是 src/main.ts，测试是 tests/cli.test.ts。开发环境使用 Node.js 24，直接运行可擦除类型语法的 TypeScript。尚未配置静态类型检查和 Lint。

## 2026-12-15 · 第 2 步

src/cli.ts 的 parseArgs 判断输入，formatHelp 生成帮助文字，两者共享 helpAliases。src/main.ts 负责实际输入、输出和退出码。当前支持零个或一个参数，多个参数会单独报错。

使用 Node.js 24.22.3 执行 `node --test tests/cli.test.ts`，1 项函数单元测试和 3 项进程测试全部通过。下一步建议用第二个命令学习如何让命令定义与帮助内容保持一致。
