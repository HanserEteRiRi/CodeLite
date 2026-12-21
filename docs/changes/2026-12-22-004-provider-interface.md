# 第 41 步 · 统一模型供应商接口

2026-12-22

## 目标

让连接检测与对话共用模型协议选择。用可替换的会话接口隔离模型协议，保留已有 Anthropic 配置、会话和工具审批行为，为 OpenAI Responses API 接入做准备。

## 改动与取舍

- [统一接口](../../src/model-provider.ts)定义工具描述、连接检测、模型回合、快照、摘要及上下文用量。只允许程序内注册的协议，缺省选择 Anthropic Messages。通过[配置模块](../../src/model-config.ts)生成本次运行的配置，未知协议在发出请求前报错。环境变量不指定动态模块路径。
- [终端](../../src/terminal.ts)和[连接检测](../../src/model-connection.ts)显示生效的协议。确认与计时仍由命令负责，流式请求和响应解析由[协议客户端](../../src/anthropic-client.ts)处理。
- [会话入口](../../src/ask.ts)传递通用工具描述和[系统提示词](../../src/system-prompt.ts)。[Anthropic 适配器](../../src/anthropic.ts)负责参数命名转换和历史编码。工具执行、审批和异常回合处理继续由应用和 Agent 核心控制。
- [会话存储](../../src/session-store.ts)沿用旧 Anthropic 指纹。其他协议的指纹加入协议标识，避免模型与地址相同的不同协议互相恢复。
- [README](../../README.md)说明当前支持范围。[开发指南](../development.md)及[接手笔记](../../PROJECT_MEMORY.md)记录接入方式和第 42 步安排。

## 验证

Windows、Node.js 26.15.0 与 npm 11.21.3 下运行 npm run check。类型检查和 ESLint 通过。343 项测试中 341 项通过、0 项失败，非 Windows 专用测试与需文件符号链接权限的测试各跳过 1 项。

[替代模型测试](../../tests/model-provider.test.ts)用离线适配器跑完请求读取、用户拒绝、返回结果及提交回合的流程，并验证失败回合不提交。[会话测试](../../tests/session-store.test.ts)验证旧版兼容、同协议恢复和跨协议拒绝。[配置测试](../../tests/model-config.test.ts)、[命令行检测](../../tests/config-test.test.ts)、[流式测试](../../tests/model-connection.test.ts)和[离线安装测试](../../tests/package.test.ts)覆盖来源显示、未知协议、响应验证和安装包。

已离线更新本机安装版并核对相关模块。通过临时工作区和回环服务验证未知协议、拒绝请求和确认请求三个场景，只有确认请求时服务收到一条短消息。

## 已知限制

当前只有 Anthropic Messages 正式适配器。替代协议只用于隔离测试。历史压缩与转录仍按现有历史格式工作，不能跨协议继续对话。未连接真实模型，未使用真实密钥。
