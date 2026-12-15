# CodeLite 重建进度

## 2026-12-15 · 第 1 步

新版在 codex/rebuild 分支从零开始。保留旧版 main。以功能规格和新版验收场景指导开发，目录可重新设计。

当前只实现命令行帮助和参数错误处理。入口是 src/main.ts，测试是 tests/cli.test.ts。开发环境使用 Node.js 24，直接运行可擦除类型语法的 TypeScript。尚未配置静态类型检查和 Lint。

## 2026-12-15 · 第 2 步

src/cli.ts 的 parseArgs 判断输入，formatHelp 生成帮助文字，两者共享 helpAliases。src/main.ts 负责实际输入、输出和退出码。当前支持零个或一个参数，多个参数会单独报错。

使用 Node.js 24.22.3 执行 `node --test tests/cli.test.ts`，1 项函数单元测试和 3 项进程测试全部通过。

## 2026-12-15 · 第 3 步

src/cli.ts 的 commands 统一管理帮助和版本命令，别名索引与帮助菜单从命令表生成。src/main.ts 按解析结果分发。版本号只在 package.json 定义，起始开发版本为 0.1.0。命令仍仅支持零个或一个参数。

Node.js 24.22.3 下 `node --test tests/cli.test.ts` 共 6 项通过。尚未配置静态类型检查和 Lint。

## 2026-12-15 · 第 4 步

用户指定新版完整接替旧版 main。切换后以 main 为准，前三步所述分支约定只记录当时状态。重建代码保留自 d0aed52 起的提交链。

推荐 Node.js 26.15.0 与 npm 11.21.3，保留 Node.js 24 的运行兼容性与类型基线。仅开发阶段使用 TypeScript 6.0、ESLint 10 及 typescript-eslint 8。package-lock.json 固定依赖，运行时零第三方依赖。

`npm run check` 或 `node --run check` 依次执行严格类型检查、带类型信息的 ESLint 和自动发现的测试。Node.js 26.15.0 干净安装后，类型检查、Lint 和 6 项测试通过。参数解析显式区分缺少参数和空字符串，测试显式等待 node:test 返回的 Promise。
