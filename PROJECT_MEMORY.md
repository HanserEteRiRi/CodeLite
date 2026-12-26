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

## 2026-12-15 · 第 5 步

src/core/turn.ts 定义单回合事件 TurnEvent 和快照 TurnSnapshot。replayTurn 读取内存中的事件，按调用 ID 匹配工具结果，保留请求顺序。缺失结果保持 unresolved，收到明确结果后才允许最终答复或提问。失败或取消可中断回合。提问结束当前回合，用户回答开启下一回合。

tests/turn.test.ts 覆盖直接答复、乱序结果、缺失结果、提问、失败与取消、非法记录。含 CLI 共 12 项测试。CLI 行为未变，暂未执行工具、接入模型或持久化。下一步建议先定义模型接口，用预设回复验证对话流程。

## 2026-12-15 · 第 6 步

src/core/model.ts 的 requestModelStep 根据回合历史请求一次模型回复，只返回新增事件。模型消息保留来源和顺序，省略 turnId。src/core/mock-model.ts 的 createMockModel 按脚本提供离线回复。

tests/model.test.ts 覆盖进度、批量调用、乱序成功与失败结果、答复、追问、请求拦截、取消、脚本耗尽和非法回复。工具结果由测试提供。尚未接入真实模型、工具执行、自动循环或 CLI。

## 2026-12-15 · 第 7 步

src/core/agent.ts 的 runAgentTurn 串行执行注入的工具，自动请求下一步模型回复，返回可回放的完整事件。默认最多请求模型 12 次。工具追问时取消同批剩余调用并等待用户。执行中取消且工具未返回结果时，该调用保留为 unresolved。

tests/agent.test.ts 覆盖批量调用、异常处理、模型和工具追问、步数上限与取消。当前使用离线模拟模型和工具，尚未接入真实工具、网络或 CLI。

## 2026-12-15 · 第 8 步

src/core/tools.ts 的 defineTool 封装参数校验和执行。createToolRegistry 用 Map 按名称查找，返回应用端目录 catalog 和可传给 runAgentTurn 的 executeTool。src/tools/ask-user.ts 的 ask_user 接受唯一字段 question，去掉首尾空白后必须是非空字符串。

tests/tools.test.ts 覆盖注册冲突、参数转换与拒绝、未知工具、异常、取消信号和追问后停止同批调用。尚未接入真实模型、CLI 或文件操作。

## 2026-12-15 · 第 9 步

src/tools/workspace.ts 固定工作区根目录，检查输入路径和链接解析后的目标。src/tools/files.ts 的 createFileTools(root) 生成 list_files 和 read_file，调用方用 createToolRegistry 注册。分页从 0 开始，nextOffset 为 null 表示末页。目录按名称排序，每页最多 200 项。UTF-8 文本按 Unicode 码点分页，每次从头分块读取，默认 8000、最多 20000 个码点。

tests/files.test.ts 使用临时项目覆盖目录分页、跨块解码、参数和文件错误、越界链接、模拟模型读取真实文件。另在当前仓库分 5 页读取 src/tools/ask-user.ts，拼接内容与原文件一致。尚未接入真实模型或交互式 CLI，没有写入工具。

## 2026-12-15 · 第 10 步

createFileTools 增加 grep_files。通过 PATH 中的 rg 直接搜索工作区，不经过 shell。默认按字面量搜索，regex 可开启正则。遍历时跳过隐藏项和 node_modules，不跟随链接。按匹配行返回路径、行号和文本，默认 50 行，最多 200 行。

tests/search.test.ts 使用临时项目覆盖搜索范围、长行命中、截断、参数错误、越界、预取消和模拟模型接收搜索结果。Node.js 24 与 ripgrep 15.2 下 7 项搜索测试通过。在当前项目的 src 目录搜索 runAgentTurn，定位到 src/core/agent.ts 第 19 行。Windows 用户环境另用 winget 安装了 ripgrep 16。尚未接入交互式 CLI。

## 2026-12-15 · 第 11 步

src/core/approval.ts 的 createEditSession 按回合管理编辑授权。工具用 applyEdit 提交规范路径、原文、候选全文和读写回调。reviewEdit 按请求 ID 响应单次允许、本轮同文件允许或拒绝。保存前重读原文，内容变化则停止提交。

tests/approval.test.ts 用内存文件验证授权范围、失效响应、内容冲突、无变化跳过和取消。另用两轮模拟调用复验 T3，第一轮只允许将“甲乙甲”改成“一乙甲”，第二轮再次询问并拒绝，内容保持“一乙甲”。没有真实文件写入工具、交互式 CLI 或审批持久化。

## 2026-12-15 · 第 12 步

createFileTools 新增 write_file、edit_file 和 patch_file。批量替换先在内存中依次完成，全部命中后统一审批合并差异。原文及每一步候选全文按 UTF-8 字节计均限 4 MiB。保存前重新核对原文。

tests/edits.test.ts 在独立临时目录覆盖新建、覆盖、精确替换、T2 批次失败不部分写入、T3 跨轮重新审批、暂存后冲突、取消和路径边界。另验证了 BOM 与 CRLF 保留和 4 MiB 上限。审批模块新增运行时依赖 diff 9.0.0，变更锁文件后已执行 npm ci。尚未接入交互式 CLI 或审批持久化。

## 2026-12-15 · 第 13 步

src/tools/command.ts 的 createCommandTool 创建前台执行工具 run_command。每次调用由 reviewCommand 审批解析后的程序路径、参数、工作目录和超时。工具直接启动程序，不拼接 shell 命令。工作目录不提供系统隔离，获准程序可以访问当前权限范围内的文件和环境变量。

tests/command.test.ts 使用临时工作区和 Node 子进程覆盖逐次审批、参数传递、非零退出、输出合计 64 KiB 上限、超时、取消和越界目录。普通 Windows 环境另验证超时和取消后，测试启动的父子进程均已退出。受限沙箱若拒绝 taskkill，无法确认进程树清理时会返回 failed。

src/core/approval.ts 的 createApprovalSession 统一管理回合内的编辑与命令审批，工具从第三个参数获取 applyEdit 和 approveCommand。src/tools/executable.ts 替代 ripgrep.ts，复用可执行文件路径解析。当前未接入交互式 CLI 或后台任务管理。

## 2026-12-15 · 第 14 步

运行 npm ci 后用 `node src/main.ts demo` 或 `--demo` 启动固定离线场景。预设模型通过真实工具在临时工作区读取和修改 hello.mjs，编辑和运行分别审批。无需 API 密钥，结束后清理工作区。

src/core/agent.ts 通过 onEvent 传出事件副本，src/demo.ts 根据工具结果决定下一步，src/terminal.ts 负责终端显示、逐行审批和取消。tests/demo.test.ts 从独立目录启动 CLI，覆盖帮助、批准、拒绝、缺失和无效输入、工具顺序、脚本输出、临时目录清理和当前目录同名文件保护。另在 Windows 交互终端验证 Ctrl+C 退出码为 130 且已清理临时目录。

## 2026-12-15 · 第 15 步

`node src/main.ts ask "问题"` 在当前工作区执行单回合。src/ask.ts 读取 ANTHROPIC_MODEL 和 ANTHROPIC_API_KEY 或 ANTHROPIC_AUTH_TOKEN，支持自定义 ANTHROPIC_BASE_URL。src/anthropic.ts 使用 @anthropic-ai/sdk 1.21.0 接收流式文本和整批工具调用。发给模型的参数规范位于 src/ask.ts，新增工具时需同时更新声明与本地校验。读取和搜索回传前单独询问，编辑和命令沿用审批机制。命令子进程排除两种模型凭据。

依赖变更后已执行 npm ci。tests/ask.test.ts 使用回环 HTTP 服务模拟 Messages 接口，验证批准和拒绝读取、截断流、401 脱敏及缺失配置。未使用真实凭据，云端模型与计费未实测。demo 保持独立，尚未实现持续多轮会话。

## 2026-12-15 · 第 16 步

`node src/main.ts chat` 复用 ask 的配置与工具，支持连续追问、/help、/clear 和 /exit。src/terminal.ts 在交互终端等待提示后输入，管道则逐行消费问题和审批回答。src/ask.ts 的 createChat 将 send 和 clear 串行化，每轮创建独立权限。src/anthropic.ts 的 createAnthropicSession 复用 SDK 客户端，按回合保存已完成和等待用户的模型消息，工具批次仅在本轮内按 ID 配对。失败回合不进入后续请求，已产生的副作用仍保留。

tests/ask.test.ts 使用本地回环服务检查会话清空、断流恢复、引用块、追问及同批写入取消、跨轮调用 ID 重用和审批隔离。另在 Windows 交互终端验证 /help 与 Ctrl+C 退出码 130。未调用云端服务。历史只留在内存中，当前全量重发，尚未实现上下文预算、压缩和持久化恢复。

## 2026-12-16 · 第 17 步

src/core/context.ts 管理每次模型请求的 Token 预算。CODELITE_CONTEXT_WINDOW 默认 128000，输出预留与请求的 max_tokens 共用 8192。src/anthropic.ts 在每次请求前检查系统提示、工具声明和完整消息，有有效用量时按最近一次输入（含缓存）加输出校准，仅估算之后的追加消息。校准点依赖前缀不变，未来裁剪或替换历史时需同步失效。

chat 用 /context 本地查看预算，/clear 同时清空历史和校准点。ask 和 chat 在预计输入达到 85% 时提醒，超过上限时由 Agent 记录停止原因，不发送该次请求。tests/context.test.ts 和 tests/ask.test.ts 覆盖估算、缓存合计、异常计数、预算边界、工具返回后拦截和失败回合隔离。使用本地回环服务，未实测云端。按 UTF-8 字节数除以 3 的估算有误差，尚无自动裁剪或压缩。

## 2026-12-16 · 第 18 步

src/ask.ts 在 ask 和 chat 中为每轮创建独立的结果投影。src/core/result-budget.ts 先限制单项 24000 和同批 60000 个 UTF-8 字节，后续由模型适配器检查整个请求的 Token 预算。回合原始事件保持完整，模型请求与历史归档共用同一预览。src/tools/tool-results.ts 为会话管理临时目录和随机引用，第 9 个工具 read_tool_result 逐次审批，按码点分页并校验 SHA-256。

tests/tool-results.test.ts 与 tests/ask.test.ts 覆盖字节阈值、Unicode、转义、暂存失败、篡改、审批、跨轮复用和断流清理。正常退出和 /clear 都会清理暂存目录，失败回合丢弃新增引用。异常终止可能留下明文临时文件，尚未实现持久会话或历史压缩。使用模拟服务，未调用云端。

## 2026-12-16 · 第 19 步

src/core/tools.ts 收集工具的 compactable 声明，不向服务发送本地策略。src/anthropic.ts 在每步预计输入达到可用预算 50% 时调用 src/microcompact.ts，保留最近 3 条候选、首次发送的结果和所有非成功记录。仅替换配对成功且替换后更短的正文。已暂存的结果保留 ref。历史前缀变化后废弃旧校准并重新估算。

会话保存当前模型消息、已发送消息数和校准点。每轮先在独立视图上试算，仅完成或等待回答时提交。tests/microcompact.test.ts 和 tests/ask.test.ts 验证首次保护、50% 边界、跨批 ID、签名、压缩后分页、断流回退和超限拦截。使用本地模拟服务，未调用云端。普通结果被省略后无法凭占位符恢复原文，尚无会话持久化或自动摘要。

## 2026-12-16 · 第 20 步

README.md 面向使用者，分步教程和开发检查已移到 docs/development.md。每次提交都要在 docs/changes/ 单独记录。src/snip.ts 选择连续完整旧回合，src/anthropic.ts 在输入占用达到 70% 时尝试裁剪，要求至少 6 条消息且预计净省 2000 Token。裁剪同步调整本轮起点和已发送边界，更新系统提示并废弃旧校准。失败时沿用上次已提交的历史。

tests/snip.test.ts 和 tests/ask.test.ts 使用合成对话及本地服务覆盖候选选择、保护规则、收益门槛、工具续接和断流回退。裁剪依赖结构与错误关键词，无法判断所有早期信息的重要程度。目前没有摘要和跨进程恢复。

## 2026-12-16 · 第 21 步

chat 新增 /compact。CODELITE_AUTO_COMPACT=1 开启自动摘要，默认关闭。src/summary.ts 选择完整回合、投影旧消息并校验摘要。src/anthropic.ts 复用流校验逻辑，发起无工具摘要请求，保留首条任务及至少 6 条近期消息。新摘要归入助手角色。摘要用量不校准主会话，自动模式先试算后提交，失败 3 次暂停。

tests/summary.test.ts 与 tests/ask.test.ts 覆盖边界、工具配对、过长或无效摘要、断流回滚、预算和连续失败。使用本地模拟服务，摘要语义质量和真实费用未实测。会话仍只在进程内有效。

## 2026-12-16 · 第 22 步

chat --save 开启本机明文 JSONL 日志，chat --resume <ID> 在相同工作区、模型、服务地址下从最近检查点派生新会话。普通 chat 默认不保存。src/session-store.ts 管理日志与校验，src/ask.ts 区分退出和 /clear，src/summary.ts 与 src/anthropic.ts 投影并验证上下文。恢复不重放工具或继承审批。中断后应核对文件，/clear 保留旧日志。尚无会话列表和自动清理。

GitHub About 和 package.json 使用相同项目简介。仓库使用 MIT 许可证，版权署名 HanserEteRiRi。

## 2026-12-16 · 第 23 步

src/session-commands.ts 提供离线 sessions 列表、rename 和 delete。chat --resume-title 先查找唯一标题再按 ID 恢复，保存模式下可用 /rename。src/session-store.ts 校验工作区日志并独立存放 .title，自定义标题不进入模型上下文。删除有确认和变化检查，无跨进程锁。当前列表逐份扫描日志，不清理旧会话。

## 2026-12-16 · 第 24 步

sessions show <ID> 离线只读回放。src/session-store.ts 逐条校验，src/transcript.ts 按回合提取新增内容，保留摘要、清空及中断标记。src/ask.ts 的 turn 附加本轮工具状态和上下文变动标志，stopped 仅记录失败或取消信息，不替代恢复用检查点。旧日志只能区分成功与未成功。查看本机历史时注意 /clear 前的内容仍可见。

## 2026-12-16 · 第 25 步

ask 和 chat 支持工作区根目录 AGENTS.md。src/project-instructions.ts 校验 UTF-8、文件身份和 32 KiB 上限。交互模式可预览后同意，管道默认跳过，紧跟命令的 --instructions 显式启用。src/anthropic.ts 在会话内固定系统提示词，主请求和预算共用同一版本。/clear 保留指令，恢复时重新选择。工具授权、独立摘要请求和会话存储保持隔离。

## 2026-12-16 · 第 26 步

skills list / show 提供离线查看，ask 和 chat 使用 --skills 启用技能目录。src/skills.ts 在项目和用户 .code-lite/skills 下发现 SKILL.md，有效项目项优先。src/instruction-file.ts 与项目指令共享读取校验。模型只收到目录中的名称和简介，src/tools/load-skill.ts 按名称逐次确认，重新检查文件摘要后返回正文。正文会进入工具历史。尚无安装、卸载和技能附件读取命令。

## 2026-12-16 · 第 27 步

skills add / remove 默认管理用户技能，--project 指向工作区。src/skill-package.ts 预览并复核全包，安装不覆盖已有目录，卸载按清单逐项删除。skills show <名称> references/文件 可离线查看参考资料。src/tools/load-skill.ts 记录本轮成功加载的技能，每轮由 src/ask.ts 清空。read_skill_reference 单独确认后读取当前版本的文本资料，正文摘要仍须匹配。没有自动执行脚本的入口。

Node.js 26.15.0 下 npm run check 通过，191 项中 190 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-16 · 第 28 步

mcp list / add / remove 离线管理用户或 --project 目录下的 .code-lite/mcp.json。src/mcp-config.ts 统一校验 stdio 和 http 配置，变量只保存引用。src/mcp-commands.ts 显示摘要并确认增删，src/mcp-store.ts 用 mcp.json.tmp 独占写入，复核原始字节后改名。尚未接入 ask / chat，不能启动服务、解析凭据或发布工具。后续连接需独立授权。

Node.js 26.15.0 下 npm run check 通过，205 项中 204 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-16 · 第 29 步

mcp tools <名称> [--project] 仅连接一个明确批准的本地 stdio 服务。src/mcp-local.ts 负责启动预览、程序和配置复核、环境映射及清理。src/mcp-stdio.ts 实现按行 JSON-RPC、ID 配对、总计 10 秒的发现时限和关闭。src/mcp-discovery.ts 协商版本与能力，分页取得工具定义。终端只展示工具名称，不自动注册到 ask / chat，未实现 tools/call 或 HTTP 连接。

Node.js 26.15.0 下 npm run check 通过，224 项中 223 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-16 · 第 30 步

mcp call <服务> <工具> [JSON对象] [--project] 可手动调用本地 stdio 工具。src/mcp-local.ts 分开处理启动和执行审批。src/mcp-call.ts 按本次发现的工具定义检查参数与结构化结果，src/mcp-schema.ts 支持受限 JSON Schema 子集。发现限时 10 秒，等待用户确认时暂停，发送 tools/call 后单独限时 30 秒，不自动重试。尚未向 ask / chat 注册 MCP 工具，不支持 HTTP 调用。

Node.js 26.15.0 下 npm run check 通过，236 项中 235 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-17 · 第 31 步

ask 和 chat 用 --mcp 名称 或 --project-mcp 名称 显式选择本地服务，可组合不同名服务。src/mcp-agent.ts 将批准后的工具定义和执行函数接入 src/ask.ts 的注册表，原工具名和连接保留在本地。src/terminal.ts 负责启动及逐次调用审批、断开和退出处理，src/mcp-local.ts 复用命令行连接逻辑。跨轮复用，恢复时重新选择。仅支持本地 stdio，不自动重连。

Node.js 26.15.0 下 npm run check 通过，245 项中 244 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-17 · 第 32 步

mcp tools、mcp call 和 ask / chat 共用 src/mcp-connection.ts。src/mcp-local.ts 负责本地程序，src/mcp-http.ts 与 src/mcp-http-response.ts 负责 Streamable HTTP 请求、会话和 JSON / SSE 响应。批准后复核地址和请求头配置、读取引用变量，调用逐次确认。发现 10 秒，调用 30 秒，按需 DELETE 清理 2 秒。仅 HTTPS 或回环 HTTP，不跟随重定向，不自动重试，不支持 OAuth 登录和旧版独立 SSE。

Node.js 26.15.0 下 npm run check 通过，260 项中 259 项通过，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-19 · 第 33 步

mcp resources <服务> 和 mcp read <服务> <URI> 支持 --project，复用两种传输。src/mcp-discovery.ts 按场景查询能力，src/mcp-resources.ts 负责分页和内容校验。src/mcp-agent.ts 仅在有可用资源时提供 list_mcp_resources 和 read_mcp_resource。src/mcp-connection.ts 按服务与目录原始 URI 复核，读取逐次确认，正文脱敏后再输出。暂不支持资源模板、订阅或二进制正文。

Node.js 26.15.0 下 npm run check 通过，277 项中 276 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-21 · 第 34 步

mcp prompts <服务> 和 mcp get <服务> <模板名> [JSON对象] 均支持 --project。src/mcp-prompts.ts 校验分页、字符串参数和消息角色，src/mcp-discovery.ts 分别处理模板与资源目录错误。src/mcp-agent.ts 只在有可用模板时提供 list_mcp_prompts 和 get_mcp_prompt。src/mcp-connection.ts 复核目录、逐次审批并脱敏。返回的 user / assistant 仅作文本标签，保留在单个工具结果中。暂不支持非文本消息、目录变更通知或参数补全。

Node.js 26.15.0 下 npm run check 通过，295 项中 294 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-21 · 第 35 步

chat 的 /mcp 只显示本次选择的服务。src/mcp-agent.ts 记录审批、连接结果与实际注册数量，src/mcp-connection.ts 在通信时更新错误，src/mcp-status.ts 根据连接信号生成报告。src/terminal.ts 本地处理查询，不请求模型或探测服务，/clear 后保留，退出时释放。

Node.js 26.15.0 下 npm run check 通过，300 项中 299 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-21 · 第 36 步

chat 的 /skills 显示会话目录、来源和最近一轮的加载状态。src/tools/load-skill.ts 记录本轮成功加载、拒绝或失败，只有加载成功才能申请附件。src/ask.ts 在新问题和 /clear 时重置状态。src/terminal.ts 与 src/skill-commands.ts 本地显示，不重新扫描或请求模型。未启用与空目录单独提示，恢复会话不继承旧的加载状态。

Node.js 26.15.0 下 npm run check 通过，306 项中 305 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。

## 2026-12-21 · 第 37 步

CodeLite 可从 npm 本地压缩包安装。npm pack 自动编译 src 到 dist，并携带运行依赖。codelite 命令和源码入口共用命令解析与 Agent 循环，工作区仍取进程当前目录。已在 Windows 当前用户下安装 0.1.0，更新源码后需重新打包安装。操作见 README.md 和 [安装日志](docs/changes/2026-12-21-004-cli-install.md)。

Node.js 26.15.0 下 npm run check 通过，307 项中 306 项通过、0 项失败，1 项因 Windows 文件符号链接权限跳过。新增 tests/package.test.ts 验证空缓存离线安装及异地技能发现。

## 2026-12-22 · 第 38 步

config show、save、clear 管理用户目录的 .code-lite/model.json。src/model-config.ts 在 ask 和 chat 启动时解析环境变量、已保存配置及默认值。Windows 可通过 save --with-credential 加密保存凭证并绑定完整服务地址。src/config-store.ts 复用 MCP 的读写保护。已更新本机安装版，未设置真实凭证。详见[变更日志](docs/changes/2026-12-22-001-model-config.md)。

Node.js 26.15.0 下 npm run check 通过，315 项中 313 项通过、0 项失败，非 Windows 用例和文件符号链接权限用例各跳过 1 项。

## 2026-12-22 · 第 39 步

codelite config setup 提供交互向导。src/setup-input.ts 隔离编辑和隐藏输入，src/model-setup.ts 收集并确认配置，src/model-settings.ts 统一校验，src/model-config.ts 复用凭证加密和写入流程。已更新本机安装版。详见[变更日志](docs/changes/2026-12-22-002-config-setup.md)。

Node.js 26.15.0 下 npm run check 通过，327 项中 325 项通过、0 项失败，非 Windows 用例和文件符号链接权限用例各跳过 1 项。Windows 伪终端验证隐藏输入、加密保存、跨进程启动和 Ctrl+C 取消。

## 2026-12-22 · 第 40 步

config test 经确认后发送一次短消息，检查流式文本、耗时和用量。src/model-connection.ts 不进入 Agent 循环，src/anthropic-client.ts 与正常对话共用认证、流校验和诊断。已更新本机安装版。仅使用本机模拟服务，未验证真实 API。详见[变更日志](docs/changes/2026-12-22-003-model-connection.md)。

Node.js 26.15.0 下 npm run check 通过，338 项中 336 项通过、0 项失败，非 Windows 用例和文件符号链接权限用例各跳过 1 项。

## 2026-12-22 · 第 41 步

src/model-provider.ts 统一检测和会话接口。config show、config test、ask 与 chat 显示模型协议，默认 anthropic，拒绝未知 CODELITE_PROVIDER。会话指纹区分协议，原 Anthropic 会话兼容。已更新本机安装版。详见[变更日志](docs/changes/2026-12-22-004-provider-interface.md)。

Node.js 26.15.0 下 npm run check 通过，343 项中 341 项通过、0 项失败，非 Windows 和符号链接权限用例各跳过 1 项。第 42 步接入 OpenAI Responses API，先用模拟服务验证独立配置和凭证隔离、连接检测及流式文本。

## 2026-12-22 · 第 42 步

CODELITE_PROVIDER=openai 启用 OpenAI Responses，默认仍为 anthropic。src/openai.ts 处理检测和文本流，src/model-session.ts 复用预算、摘要、裁剪和恢复。独立 openai.json 与 OPENAI_*，Windows 凭证按协议和地址隔离。本机安装版已更新。详见[变更日志](docs/changes/2026-12-22-005-openai-responses.md)。

Node.js 26.15.0 下 npm run check 通过，361 项中 359 项通过、0 项失败，非 Windows 和符号链接权限用例各跳过 1 项。回环服务验证成功，未连接真实模型。下一步接入 OpenAI Function Calling、审批、结果配对和历史恢复。

## 2026-12-22 · 第 43 步

OpenAI Responses 已接入原有工具注册与审批循环。src/openai-stream.ts 校验流式参数、调用及完成状态，src/openai-history.ts 转换工具定义和存档，src/openai.ts 仅在当前回合随工具结果续传原生推理项。检测与摘要不发工具。详见[变更日志](docs/changes/2026-12-22-006-openai-function-calling.md)。

Node.js 26.15.0 下 npm run check 通过，374 项中 372 项通过、0 项失败，非 Windows 和符号链接权限用例各跳过 1 项。本机安装版已更新，回环服务验证工具执行和结果配对。尚未使用真实服务，下一步可用独立的本机配置开展小范围联调。

## 2026-12-27 · 第 44 步

保存型会话增加 tool-start 和 tool-end。src/core/agent.ts 在执行前和回执后等待日志同步，src/transcript.ts 还原未完成回合中的已知状态，只从上一个完整检查点续聊。已在临时项目实际中断进程并验证恢复。 Node.js 26.15.0 下 npm run check 通过，382 项中 380 项通过、0 项失败、2 项跳过。 详见[变更日志](docs/changes/2026-12-27-001-tool-journal.md)。

## 2026-12-27 · 第 45 步

config test --tools 通过当前协议在隔离会话验证一次无参数请求与随机值回传。最多两次、每次 512 输出、总计 45 秒。两种协议的回环测试通过，未配置或调用真实 OpenAI 服务。 Node.js 26.15.0 下 npm run check 通过，400 项中 398 项通过、0 项失败、2 项跳过。 详见[变更日志](docs/changes/2026-12-27-002-tool-probe.md)。

## 2026-12-27 · 第 46 步

CODELITE_MAX_STEPS 设置每轮最多 1 至 50 步，默认 12。CODELITE_MAX_RETRIES 为 0 至 3，默认 0。src/model-retry.ts 只重试会话中明确的暂时 HTTP 错误，不重放工具或已开始的流。 Node.js 26.15.0 下 npm run check 通过，411 项中 409 项通过、0 项失败、2 项跳过。 详见[变更日志](docs/changes/2026-12-27-003-model-retries.md)。
