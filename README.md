# CodeLite

CodeLite 是一个逐步重建的终端编程助手。用 `demo` 离线体验预设任务，用 `ask` 向 Anthropic 模型发送单轮任务，或用 `chat` 连续对话。

## 快速体验

在项目根目录安装依赖并启动演示。推荐 Node.js 26 LTS，兼容 Node.js 24。

```powershell
npm ci
node src/main.ts demo
```

`--demo` 也能启动演示。先查看 `hello.mjs` 的修改预览，输入 `y` 同意编辑，再输入 `y` 允许运行 `node hello.mjs`。终端会显示脚本输出「你好，CodeLite！」和验证结果。演示只运行这个固定场景，结束后会清理临时工作区，当前目录的同名文件保持不变。

## 向模型提问

在项目根目录完成 `npm ci` 后，使用 PowerShell 7 设置当前会话的模型 ID 和密钥。请使用你的账号可用的模型 ID。密钥输入时会被遮挡，无需写入仓库。

```powershell
$env:ANTHROPIC_MODEL = Read-Host "模型 ID"
$env:ANTHROPIC_API_KEY = Read-Host "Anthropic API Key" -MaskInput
node src/main.ts ask "请读取 src/main.ts 并解释入口流程"
```

默认服务是 `https://api.anthropic.com`。也可设置 `ANTHROPIC_BASE_URL` 指向受信任、支持 Messages 流式协议的服务，仅回环地址允许 HTTP。使用 Bearer 认证时可设置 `ANTHROPIC_AUTH_TOKEN`，若两种凭据同时存在则优先使用该令牌。

**发送前请确认服务地址和当前目录。** 问题会发给配置的模型服务，可能产生 API 费用。读取、搜索和列目录会询问是否允许回传结果。编辑和运行命令分别审批。获准的命令可以访问当前用户权限下的资源，程序输出会回传给模型。只在信任操作时输入 `y`，回车拒绝，Ctrl+C 取消。

## 连续追问

设置好上面的环境变量后运行 `node src/main.ts chat`。每次看到输入提示再输入一行。例如先问「请读取 src/main.ts，说明程序从哪里开始」，审阅读取请求后，再问「刚才的入口在哪些情况下会返回退出码 1？」。

| 在对话提示符下输入 | 效果 |
|---|---|
| `/help` | 查看会话命令 |
| `/context` | 在本地查看当前输入占用、剩余预算、估算来源和输出预留 |
| `/clear` | 接下来的模型请求从空历史开始，保留已写入的文件和终端显示 |
| `/exit` | 结束当前会话，释放内存中的历史 |

会话命令在本地处理。工具审批时只接受 `y` 或 `yes` 表示批准，其余输入均视为拒绝。管道输入按行依次用作提问和审批回答，请勿把不可信文本直接传给程序。

**每次请求都会重发当前会话的历史，包括已获准回传的工具结果或预览。** 输入预算达到 50% 时，程序可能省略部分较早的工具结果正文，终端会报告缩短的条数和字节数。长对话仍可能超出模型的上下文窗口。目前没有自动摘要或跨进程恢复。`/clear` 无法撤回已经发给服务的内容。

`ask` 和 `chat` 会把超出预算的工具结果以明文暂存到系统临时目录中的独立 `codelite-results-*` 目录。模型收到预览后，可通过 `read_tool_result` 申请分段读取，每次仍需审批。`/clear` 和正常退出会清理这些文件。强制结束进程或清理失败时，本机可能留有副本。

`ask` 和 `chat` 默认按 128000 个 Token 的窗口检查每次请求，预留 8192 个给模型输出。这个值由 CodeLite 设定，程序不会自动探测服务上限。如需调整，请在启动前按模型支持的窗口设置环境变量，例如 `$env:CODELITE_CONTEXT_WINDOW = '64000'`。该值必须是大于 8192 的十进制安全整数，并为系统提示、工具定义及对话留出足够空间。

## 开发与验证

完整开发检查还需要在 PATH 中提供 ripgrep。Windows 可用 `winget install --exact --id BurntSushi.ripgrep.MSVC --scope user` 安装，重新打开终端后验证。

```powershell
rg --version
npm ci
npm run check
```

统一检查依次执行静态类型检查、ESLint 和自动化测试。任一步失败即停止。已安装依赖时，`node --run check` 也可以执行同一套检查。

| 单独执行 | 检查范围 |
|---|---|
| `npm run typecheck` | 严格检查源码和测试，限制为 Node.js 可直接运行的 TypeScript 语法，不生成 JavaScript 文件 |
| `npm run lint` | 按类型信息检查源码和测试，包含遗漏处理的 Promise，警告也会使检查失败 |
| `npm test` | 自动运行 tests 目录及子目录中的所有 `*.test.ts` |

## 第 1 步 · 从终端启动程序

在项目根目录运行以下命令。

```powershell
node src/main.ts --help
node src/main.ts --oops
node --test tests/cli.test.ts
```

第一条显示帮助，第二条演示参数错误，第三条自动验证这些行为。

打开 [程序入口](src/main.ts)，找到 `process.argv.slice(2)`。Node.js 将运行程序的位置和脚本路径放在参数列表的前两项，剩余部分才是你输入的选项。

试着把 `--help` 换成 `-h`，再换成 `--oops`。每次运行后，在 PowerShell 输入 `$LASTEXITCODE`。帮助命令返回 0，参数错误返回 1。[自动化测试](tests/cli.test.ts) 会启动独立进程检查输出和这个数字。

## 第 2 步 · 将判断和输出分开

在 [cli.ts](src/cli.ts) 中，`parseArgs` 接收字符串数组，返回一个表示判断结果的字符串。在 [main.ts](src/main.ts) 中，程序读取真实参数，再根据结果决定输出内容和退出状态。

| 传给 parseArgs 的数组 | 返回值 | 终端行为 |
|---|---|---|
| `[]` 或 `['-h']` | `'help'` | 显示帮助，退出码 0 |
| `['--oops']` | `'unknown'` | 提示无法识别参数，退出码 1 |
| `['--help', 'extra']` | `'too-many'` | 提示参数过多，退出码 1 |

试试以下两条命令。第一条直接调用函数，第二条运行完整程序。它们使用相同的输入。

```powershell
node --input-type=module -e "import { parseArgs } from './src/cli.ts'; console.log(parseArgs(['--help', 'extra']))"
node src/main.ts --help extra
```

第一条输出 `too-many`，第二条给出中文提示。[测试文件](tests/cli.test.ts) 也分成两种检查。单元测试直接检查函数返回值，进程测试检查用户能看到的输出和退出码。

## 第 3 步 · 命令注册与版本查询

运行 `node src/main.ts --version` 查看 [package.json](package.json) 中的版本号。`-v` 和 `version` 是等价写法。版本命令只向标准输出写入版本号，方便其他脚本读取。

[命令表](src/cli.ts) 集中定义每个命令的别名、说明和处理函数。程序启动时建立别名索引，发现重复别名就报错。帮助菜单由同一张表生成，入口只处理分发、输出和退出状态。

## 第 4 步 · 提交前检查

运行 `npm run check` 时，TypeScript 先检查数据类型是否匹配，ESLint 再检查容易引发问题的写法，例如忘记处理异步操作的结果。最后运行自动化测试，验证程序行为。

## 第 5 步 · 回放一轮对话

[回合模块](src/core/turn.ts) 的 `replayTurn` 按顺序读取内存中的事件，还原用户消息、助手进度、工具调用和回合状态。回放不会重新执行工具。

每次工具调用都有独立 ID。同一个工具连续读取两个文件，即使第二个先返回，也能分清哪个读取失败。中断时缺少结果的调用保留为 `unresolved`。助手可以在报告工具失败后结束回合，回合完成并不代表所有工具都成功。

运行 `node --test tests/turn.test.ts` 验证回放规则。

## 第 6 步 · 离线请求一次模型回复

[模型接口](src/core/model.ts) 让回合逻辑可以用[预设回复](src/core/mock-model.ts) 离线测试。每次调用 `requestModelStep` 只请求一次，返回本次新增的事件。调用方把这些事件追加到历史中，遇到工具请求时，先补齐每个调用的结果再请求下一步。

运行 `node --test tests/model.test.ts` 查看进度、批量工具请求、乱序返回结果、最终答复和追问等场景。这组测试手动提供工具结果。

## 第 7 步 · 自动推进一轮对话

[执行循环](src/core/agent.ts) 的 `runAgentTurn` 从用户消息开始，每次请求一次模型，按顺序执行同批工具调用，把结果交给模型继续处理。模型或工具提出问题时，循环停下等待用户。返回的完整事件可用 `replayTurn` 回放。

每轮默认最多请求模型 12 次，可通过 `maxSteps` 调整。运行 `node --test tests/agent.test.ts`，用预设回复和模拟工具离线验证正常答复、追问、失败、取消和步数上限。

## 第 8 步 · 注册工具并向用户提问

[工具注册表](src/core/tools.ts) 用 `Map` 按名称查找工具。每个工具通过 `defineTool` 定义自己的参数规则，只有 `parse` 校验和转换成功后，`run` 才会执行。

用 `createToolRegistry([askUserTool])` 注册 [ask_user](src/tools/ask-user.ts)，把返回的 `executeTool` 传给 `runAgentTurn`。当模型请求 `ask_user` 时，工具只接受一个 `question` 字段。执行循环记录去掉首尾空白的问题，取消同批后续调用，等待用户回答。

运行 `node --test tests/tools.test.ts` 离线验证。工具目录 `catalog` 仅供应用端查看名称和描述。

## 第 9 步 · 浏览目录与分段读取文件

用 `createToolRegistry(await createFileTools(root))` 将[文件工具](src/tools/files.ts)绑定到指定目录。把注册表的 `executeTool` 传给 `runAgentTurn`，执行循环就能把读取结果交回模型。

| 工具 | 输入 | 返回内容 |
|---|---|---|
| `list_files` | `path` 默认是根目录，`limit` 默认及上限为 200 | 当前目录按名称排序的一页条目，含类型和目录项总数 |
| `read_file` | 必填相对路径 `path`，`limit` 默认 8000，最大 20000 | UTF-8 文本片段，按 Unicode 码点计数 |

两个工具的 `offset` 均从 0 开始。解析返回的 JSON 文本后，把 `nextOffset` 作为下一次的 `offset`，直到它为 `null`。例如读取「甲乙甲」，传入 `offset=1` 和 `limit=1` 会得到「乙」，下次从 2 开始。

[工作区模块](src/tools/workspace.ts) 拒绝绝对路径、含 `..` 的路径段和越界链接。目录按页返回前会先列举并排序全部直接子项。文件按块解码，每次从头跳过指定数量的码点，读到下一页的首个码点即可停止。偏移越大，需要扫描的前缀越长。

运行 `node --test tests/files.test.ts`，用临时目录、真实文件和模拟模型验证读操作。

## 第 10 步 · 在工作区搜索文本

`grep_files` 直接启动 ripgrep，不经过 shell。运行搜索或完整测试前，请确保 PATH 中有 `rg`，可用 `rg --version` 检查。默认从工作区根目录递归搜索，跳过隐藏项和 `node_modules` 目录，不跟随链接。用 `path` 可限定相对目录或单个文件。

搜索 `{"pattern":"甲.乙"}` 时，点号按原文匹配。加上 `"regex":true` 后也能匹配「甲和乙」。结果按行返回工作区相对路径、从 1 开始的行号和文本。同一行多次命中只计一次。`limit` 默认 50，最多 200。长行只展示首个命中附近的片段。命中行数或文本被截断时，`truncated` 为 `true`。

搜索限时 15 秒。没有命中时返回成功和空数组，正则表达式无效、找不到 `rg` 或搜索进程失败时返回错误。

运行 `node --test tests/search.test.ts` 验证搜索和模拟模型接收结果的流程。

## 第 11 步 · 编辑前审批

调用 `runAgentTurn` 时可传入 `reviewEdit`，让应用预览目标路径、原文和候选全文。工具从 `run` 的第三个参数中取出 `applyEdit`，用它提交编辑方案，并提供重读原文和保存内容的回调。审批响应必须对应本次请求，没有审批器时默认拒绝修改。

例如，允许本轮修改文件 A 后，下一次编辑 A 可以沿用授权，前提是原文仍是上次保存的内容。修改文件 B 或开始下一轮对话时需要重新审批。每次保存前都会重读原文，发现内容变化就停止提交。文件不存在用 `null` 表示，空文件用 `""` 表示。

运行 `node --test tests/approval.test.ts` 可用内存文件验证审批流程。

## 第 12 步 · 审批后写入工作区文件

| 工具 | 用法 |
|---|---|
| `write_file` | 用 `content` 新建或覆盖 `path` 指定的文件。获准后才会创建缺失的父目录。 |
| `edit_file` | 在 `path` 中精确查找 `search` 并替换为 `replace`。默认替换首项，`replaceAll: true` 替换全部。 |
| `patch_file` | 按顺序把 `replacements` 中的替换应用于同一文件。每一项都基于上一项的结果。 |

例如对「甲乙甲」先把首个「甲」改成「一」，再把「一乙」改成「二」，审批时会看到从「甲乙甲」到「二甲」的统一差异（diff）。若第二项找不到原文，工具会报告失败序号，第一项也不会写入。

原文及每一步候选全文按 UTF-8 编码均不得超过 4 MiB。内容不变时跳过审批和保存。需要审批时，`diff` 库生成的逐行预览通过 `reviewEdit` 的 `diff` 字段传给应用，保留前后各三行上下文。未提供审批器时拒绝修改。

写入路径的各级目录和文件都不能是符号链接。获准后工具先写同目录临时文件，重新核对原文，再重命名替换已有文件。新建文件使用硬链接，目标已存在或文件系统不支持硬链接时会失败。此流程不会锁定文件，最后一次检查与替换之间仍有短暂的并发修改窗口。

运行 `node --test tests/edits.test.ts`，通过模拟模型在独立临时目录验证真实文件修改。审批记录不持久化。

## 第 13 步 · 逐次审批前台命令

用 `createToolRegistry([await createCommandTool(root)])` 注册 `run_command`。例如运行 `node --run test` 时，将程序名和参数分开传入。工具直接启动程序，不拼接 shell 命令。

```json
{"command":"node","args":["--run","test"],"cwd":".","timeoutMs":30000}
```

每次调用都要由 `runAgentTurn` 的 `reviewCommand` 回调单独批准。审批时可检查可执行文件的绝对路径、参数数组、工作目录和超时。缺少审批器、拒绝或响应与当前请求不符时，程序不会启动。

**请勿批准不可信的命令。** `cwd` 默认是工作区根目录，只限定程序的启动位置，不提供系统隔离。获准的程序可以在当前进程权限范围内访问工作区外的文件和环境变量。

工具只支持前台运行。超时默认 30 秒，最长 120 秒。结果包含结束原因、退出码、标准输出和错误输出，两路输出合计最多 64 KiB。运行 `node --test tests/command.test.ts` 可用临时工作区验证执行流程。

## 第 14 步 · 在终端体验一轮离线对话

`demo` 在临时工作区依次调用 `list_files`、`read_file` 和 `edit_file`，让你预览把「Hello」改成「你好，CodeLite！」的差异。输入 `n` 拒绝编辑，助手会重新读取文件确认保留原文。批准编辑后仍可拒绝 `run_command`，跳过脚本运行。输入无效或输入流结束时默认拒绝。

运行 `node --test tests/demo.test.ts` 验证帮助菜单、各审批分支和工作区清理。批准或拒绝都属于正常结束，退出码为 0。按 Ctrl+C 中断时退出码为 130。

## 第 15 步 · 流式模型请求与工具往返

[在线入口](src/ask.ts) 把当前目录作为工作区，将工具的名称、描述和参数规范交给[模型适配器](src/anthropic.ts)。适配器通过官方 SDK 接收 [Messages 流式事件](https://platform.claude.com/docs/en/build-with-claude/streaming)。文本随到随显示，工具输入要等消息完整结束并通过校验后才可执行。

同一批工具的结果通过调用 ID 与请求一一对应，拒绝或失败会标记为错误。每次 `ask` 独立运行一轮，最多请求模型 12 次，单次超时 120 秒，不自动重试。助手提出追问时本轮结束。要接着回答，请从一开始就使用 `chat`。

`node --test tests/ask.test.ts` 通过本地 HTTP 服务和测试凭据检查流式回复、工具回传、拒绝、断流和认证错误，不需要云端账号。

## 第 16 步 · 多轮会话

[终端](src/terminal.ts)把每条新问题交给 [createChat](src/ask.ts) 的 `send`。每次调用都会启动独立的 Agent 回合和审批流程。[模型适配器](src/anthropic.ts) 在内存中保留已完成或等待回答的回合消息，下一次请求时将它们放到本轮消息之前。旧的工具调用只作为历史提供给模型。

例如，模型在同一批中先用 `ask_user` 询问目标文件，再请求写入。执行循环会取消这次写入。下一轮模型会看到提问、写入取消的结果，以及你刚才的回答。如果还需写入，模型要重新发起请求并经过审批。

模型请求失败时，终端允许继续提问，下一轮沿用上一次完整的历史。失败回合中已经写入的文件或已运行的命令不会自动撤销，继续前请核对实际结果。

## 第 17 步 · Agent 的上下文预算

上下文窗口限制模型在一次请求中能处理的输入和输出。Agent 完成一次任务可能多次请求模型，每次工具返回都会改变下一步的输入。CodeLite 在[模型适配器](src/anthropic.ts)组装好消息后、发送请求前检查预算。

默认可用输入为 `128000 − 8192 = 119808` 个 Token。估计占用达到可用输入的 85% 时终端会提醒，超过上限时直接停止本轮。可以缩短问题、要求分段读取文件，或在 `chat` 中使用 `/clear`。程序不会静默删除历史或拆开工具请求与结果。

[计量模块](src/core/context.ts)先把系统提示、工具定义和消息序列化为 JSON，按每 3 个 UTF-8 字节约 1 个 Token 向上取整。这种估算有误差，模型服务仍可能拒绝请求。输入 `/context` 时，即使刚清空历史，也能看到系统提示和工具定义的占用。

模型服务返回完整回复后，终端显示该次请求的服务用量。输入包含[常规输入、缓存写入和缓存读取](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance)。[流式用量为累计值](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types)，只读取完整回复的最终统计。下一步以最近一次有效输入加输出为基准，只估算新增内容。

例如上次输入 10000、输出 500，随后工具返回约 2000 个 Token，下一步预计输入为 12500。这个数字表示下一步的上下文占用，整场会话的费用需要按各次请求另外计算。

运行 `node --test tests/context.test.ts tests/ask.test.ts` 可以离线验证用量校准、请求拦截和清空历史。

## 第 18 步 · 工具结果预算与按需读取

Agent 可以保留工具交回的原始结果，同时为模型准备一份较短的内容。这种做法称为上下文卸载（context offloading）。例如搜索返回 80 KB 的匹配结果，模型先看预览，只有需要更多线索时才申请读取后续片段。

[预算模块](src/core/result-budget.ts) 按 UTF-8 字节数计算工具结果正文。单项上限为 24000 字节，同一次模型回复触发的整批上限为 60000 字节。超过限制时先处理最大的结果，按原顺序保留每个调用的 ID 和状态。预览最多 2000 个 Unicode 码点，连同引用、偏移和 JSON 转义一起计入结果预算。整个请求仍要通过第 17 步的 Token 检查。

[临时存储](src/tools/tool-results.ts) 为每份结果生成随机引用 `ref`。模型可以用 `read_tool_result` 传入该引用和预览中的 `nextOffset` 作为 `offset`。每页最多 2000 个码点，下一页偏移为 `null` 时结束。偏移以工具返回的原文为准，可能包含 JSON 字段。工具自身的搜索行数、读取页长和命令输出限制仍然生效。

分页前检查文件身份并核对 SHA-256 摘要，每次读取都需要扫描完整文件。暂存失败时仅返回受限预览及错误说明。引用只在本会话中可用，失败回合新增的引用会被丢弃。

运行 `node --test tests/tool-results.test.ts tests/ask.test.ts` 验证预算边界、分页审批、跨轮复用、篡改拒绝和临时文件清理。

## 第 19 步 · 旧工具结果轻量压缩

一次任务里，Agent 可能反复把已读过的内容发给模型。[轻量压缩](src/microcompact.ts) 用本地规则缩短这些重复输入，无需额外请求模型。`ask` 和 `chat` 在每个模型步骤前检查可用输入预算，占用达到 50% 时尝试压缩。

例如，Agent 同批读取了 5 份文件。第一次发送时，模型能看到全部 5 份结果或预览。下一次请求若达到阈值，最早两份正文可以换成 `[工具结果已省略]`，最近三份保留。每条调用和结果仍保持原来的位置和 ID。

- 只有声明了 `compactable` 的工具参与。当前包括 `list_files`、`read_file`、`grep_files`、`run_command` 和 `read_tool_result`。程序只缩短成功结果，始终保护最近三条候选以及尚未发送过的结果。
- 编辑、向用户提问、失败、拒绝及取消记录保留原文。替换后没有节省字节的结果也保持原样。终端报告的是请求中减少的 UTF-8 字节数，实际 Token 用量以服务端统计为准。
- 已暂存的完整结果保留原引用，可重新申请从偏移 0 读取。普通结果不会因压缩而写入磁盘。模型不能凭占位符恢复正文，必要时可重新申请读取文件。已执行的命令不会被自动重放。

修改历史前缀后，程序会重新估算整个请求，超限仍会拦截。回合完成或等待用户时，压缩过的消息才进入后续会话。失败或取消时，沿用此前的历史和用量校准。终端已经显示的内容保持原样。

运行 `node --test tests/microcompact.test.ts tests/ask.test.ts` 检查压缩边界、调用配对和跨轮恢复。
