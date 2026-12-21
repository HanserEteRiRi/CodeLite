# 第 42 步 · 接入 OpenAI Responses API

2026-12-22

## 目标

让用户在不更改原有 Anthropic 配置的情况下切换到 OpenAI，检查连接、提问、连续对话并恢复历史。先验证文本链路，下一步再独立接入工具调用。

## 改动与取舍

- [协议注册](../../src/model-provider.ts)新增 openai，默认仍为 anthropic。[OpenAI 适配器](../../src/openai.ts)通过官方 SDK 7.80.0 发送 Responses 请求。[package.json](../../package.json) 和锁文件固定 SDK 版本，随离线安装包分发。
- [配置入口](../../src/model-config.ts)、[字段校验](../../src/model-settings.ts)、[向导](../../src/model-setup.ts)与[配置存储](../../src/config-store.ts)按协议选择变量、文件和默认地址。OpenAI 使用 openai.json 和 OPENAI_* 变量。[Windows 凭证保护](../../src/windows-credential.ts)把新凭证绑定到协议和完整服务地址，旧 Anthropic 凭证继续可用。[命令执行器](../../src/tools/process.ts)过滤两种服务的模型密钥。
- 从 [Anthropic 适配器](../../src/anthropic.ts)提取[共享会话逻辑](../../src/model-session.ts)，统一控制预算、裁剪、摘要与成功提交。沿用现有存档结构，新协议只接受交替排列的用户与助手文本。专用内容块仍由 Anthropic 适配器处理。
- [会话入口](../../src/ask.ts)、[终端](../../src/terminal.ts)、[系统指令](../../src/system-prompt.ts)及[帮助](../../src/cli.ts)明确 OpenAI 的文本能力范围，工具注册表为空，启用技能或 MCP 时提前停止。
- 更新[用户说明](../../README.md)、[开发说明](../development.md)及[接手笔记](../../PROJECT_MEMORY.md)。

## 数据流

用户先问「什么是闭包」，再输入「举例」。第二次请求向 /v1/responses 发送系统指令、第一问、第一答和本轮新问题。程序逐段显示文本，收到完整结束事件后核对正文和用量。失败回合不会进入下轮上下文。请求设置 `store: false`，历史由本机管理，只有用户选择保存或恢复时才写会话日志。

连接检测先确认，再发送一次固定短消息，最多请求 64 个输出 Token，不带系统指令、工具和历史。检测不回显回复，遇到超时、断流、重定向或协议异常时停止，关闭自动重试。

## 验证与限制

- Node.js 26.15.0 下按锁文件执行 `npm ci`。完整 `npm run check` 通过，361 项中 359 项通过，0 项失败。当前 Windows 账户无创建文件符号链接的权限，另有一项仅适用非 Windows，合计跳过 2 项。
- [OpenAI 集成测试](../../tests/openai.test.ts)覆盖请求结构、凭证隔离、取消、认证失败、重定向、异常结束、工具输出、增量不一致、多轮回滚、清空和跨进程恢复。[连接测试](../../tests/model-connection.test.ts)验证主动取消和超时。[配置测试](../../tests/model-config.test.ts)、[向导测试](../../tests/model-setup.test.ts)及[命令测试](../../tests/command.test.ts)验证配置与凭证边界。
- 本机安装版经离线更新并核对构建产物。从隔离目录运行已安装的 codelite，未知协议和取消均未发送请求，确认后本机回环服务仅收到一次请求，检测未创建会话或配置。
- 仅使用模拟服务和合成凭证。未验证真实模型访问权限、账单或网络。推理模型可能在短检测内耗尽输出额度。OpenAI 工具调用与结果回传留到第 43 步。
