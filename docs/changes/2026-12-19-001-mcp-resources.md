# 第 33 步 · 按需读取 MCP 资源

2026-12-19

## 目标

让用户在终端和 Agent 对话里查阅已批准服务的资料。先查看目录，逐次确认目标，再读取文本。仅查询目录时不获取正文。

## 改动与取舍

- [命令解析](../../src/mcp-config.ts)、[命令分发](../../src/mcp-commands.ts)、[帮助](../../src/cli.ts)与[入口提示](../../src/main.ts)增加 `mcp resources` 和 `mcp read`。默认使用用户级配置，末尾可指定 `--project`。手动查询无需模型。
- [发现流程](../../src/mcp-discovery.ts)按场景查询服务声明的能力。[资源协议](../../src/mcp-resources.ts)按 [MCP Resources 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)发送 `resources/list` 和 `resources/read`，限制单服务 16 页、512 项，拒绝重复 URI 和循环游标。资源目录出错但连接仍可用时，Agent 保留已发现的普通工具。
- [连接管理](../../src/mcp-connection.ts)复用 stdio 与 Streamable HTTP 连接，过滤含已知敏感值的条目。按服务和原始 URI 核对本次目录，确认后才读，单次限时 30 秒。[结果处理](../../src/mcp-call.ts)复用文本转义、脱敏和二进制省略计数。
- [Agent 适配器](../../src/mcp-agent.ts)仅在有可用条目时注册 `list_mcp_resources` 和 `read_mcp_resource`。模型按需查看缓存目录，[终端](../../src/terminal.ts)逐次审批读取，[模型指令](../../src/anthropic.ts)明确目录和正文只作为外部资料。结果沿原调用 ID 进入既有预览和分页流程。
- 更新[用户指南](../../README.md)、[开发指南](../development.md)和[接手笔记](../../PROJECT_MEMORY.md)。

## 验证

新增 17 项测试，涵盖[参数](../../tests/mcp-config.test.ts)、[能力隔离](../../tests/mcp-discovery.test.ts)、[分页和响应校验](../../tests/mcp-resources.test.ts)、[本地进程命令](../../tests/mcp-resources-cli.test.ts)与[模拟 HTTP 问答](../../tests/ask.test.ts)。验证未批准、错误服务或目录外 URI 均不读取，正文仅在确认后回传，映射值和会话标识不进入模型请求。仅使用临时配置、本机服务和模拟模型。

沙箱内首次全量检查有两项原有 Windows 进程终止测试失败。切换至本机环境后，`node --test tests/command.test.ts` 的 7 项均通过。Node.js 26.15.0 下 npm run check 通过，277 项中 276 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。TypeScript 与 ESLint 均通过。

## 已知限制

仅支持静态目录中的资源。目录在连接时获取，不订阅变化，不展开 URI 模板。仅返回文本，二进制块不解码。每个响应块都必须与请求 URI 相同，因此不接收一次返回多个不同 URI 的目录内容。已知敏感值只按原样匹配，URI 和正文仍可能含其他私人资料。启用会话保存后，目录、读取参数和正文或预览可能写入本地明文历史。
