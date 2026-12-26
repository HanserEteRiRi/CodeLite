# 第 46 步 · 模型请求重试与回合上限

2026-12-27

## 目标

区分每轮可推进的模型决策步数与单个 HTTP 请求的重试次数。在服务限流或暂时不可用时，允许用户明确选择重试，不重复执行已经发生的工具操作。

## 改动与取舍

- [模型设置](../../src/model-settings.ts)校验进程级步数 1 至 50 和重试次数 0 至 3。默认 12 步，不重试。[配置查看](../../src/model-config.ts)展示实际值，保存配置时不会写入这两项。
- [终端](../../src/terminal.ts)在启动扩展之前校验上限，重试前显示 HTTP 状态、次数和等待时间。[会话入口](../../src/ask.ts)把步数传给 [Agent 循环](../../src/core/agent.ts)，将重试策略传给[模型接口](../../src/model-provider.ts)。
- [传输封装](../../src/model-retry.ts)仅重发明确的可重试 HTTP 响应对应的文本 POST。遵循服务端等待建议，长于 10 秒时返回原错误。只给 [Anthropic 会话](../../src/anthropic.ts)、[Anthropic 客户端](../../src/anthropic-client.ts)和[OpenAI 会话](../../src/openai.ts)中的常规对话和摘要启用。SDK 内置重试、连接检测重试和工具重试保持关闭。
- 更新 [README](../../README.md)、[开发指南](../development.md)和[接手笔记](../../PROJECT_MEMORY.md)，同步补全两种协议的环境变量说明。

## 验证与限制

- [传输单测](../../tests/model-retry.test.ts)覆盖退避、日期、次数、取消和不可重放的请求。[配置测试](../../tests/model-config.test.ts)验证不明文回显且不持久化。[OpenAI 回环测试](../../tests/openai.test.ts)确认一次读文件后限流，第二次尝试使用同一份结果，审批与用量不重复。[Anthropic 测试](../../tests/ask.test.ts)覆盖服务恢复及步数限制。
- 只对可判断的 HTTP 状态响应重试，不自动重发断开的响应流或网络异常请求。重试可能增加费用，服务端计费逻辑未实测。
- Node.js 26.15.0 下 npm run check 通过，411 项中 409 项通过、0 项失败、2 项跳过。两项分别受当前 Windows 用户的符号链接权限和非 Windows 平台条件限制。
