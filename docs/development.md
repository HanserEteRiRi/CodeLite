# CodeLite 开发指南

[返回使用指南](../README.md) · [变更日志](changes/)

本指南按实现顺序介绍架构、工具与测试，命令均从仓库根目录运行。各步骤记录加入相应功能时的行为，当前使用方法以使用指南为准。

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

打开 [程序入口](../src/main.ts)，找到 `process.argv.slice(2)`。Node.js 将运行程序的位置和脚本路径放在参数列表的前两项，剩余部分才是你输入的选项。

试着把 `--help` 换成 `-h`，再换成 `--oops`。每次运行后，在 PowerShell 输入 `$LASTEXITCODE`。帮助命令返回 0，参数错误返回 1。[自动化测试](../tests/cli.test.ts) 会启动独立进程检查输出和这个数字。

## 第 2 步 · 将判断和输出分开

在 [cli.ts](../src/cli.ts) 中，`parseArgs` 接收字符串数组，返回一个表示判断结果的字符串。在 [main.ts](../src/main.ts) 中，程序读取真实参数，再根据结果决定输出内容和退出状态。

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

第一条输出 `too-many`，第二条给出中文提示。[测试文件](../tests/cli.test.ts) 也分成两种检查。单元测试直接检查函数返回值，进程测试检查用户能看到的输出和退出码。

## 第 3 步 · 命令注册与版本查询

运行 `node src/main.ts --version` 查看 [package.json](../package.json) 中的版本号。`-v` 和 `version` 是等价写法。版本命令只向标准输出写入版本号，方便其他脚本读取。

[命令表](../src/cli.ts) 集中定义每个命令的别名、说明和处理函数。程序启动时建立别名索引，发现重复别名就报错。帮助菜单由同一张表生成，入口只处理分发、输出和退出状态。

## 第 4 步 · 提交前检查

运行 `npm run check` 时，TypeScript 先检查数据类型是否匹配，ESLint 再检查容易引发问题的写法，例如忘记处理异步操作的结果。最后运行自动化测试，验证程序行为。

## 第 5 步 · 回放一轮对话

[回合模块](../src/core/turn.ts) 的 `replayTurn` 按顺序读取内存中的事件，还原用户消息、助手进度、工具调用和回合状态。回放不会重新执行工具。

每次工具调用都有独立 ID。同一个工具连续读取两个文件，即使第二个先返回，也能分清哪个读取失败。中断时缺少结果的调用保留为 `unresolved`。助手可以在报告工具失败后结束回合，回合完成并不代表所有工具都成功。

运行 `node --test tests/turn.test.ts` 验证回放规则。

## 第 6 步 · 离线请求一次模型回复

[模型接口](../src/core/model.ts) 让回合逻辑可以用[预设回复](../src/core/mock-model.ts) 离线测试。每次调用 `requestModelStep` 只请求一次，返回本次新增的事件。调用方把这些事件追加到历史中，遇到工具请求时，先补齐每个调用的结果再请求下一步。

运行 `node --test tests/model.test.ts` 查看进度、批量工具请求、乱序返回结果、最终答复和追问等场景。这组测试手动提供工具结果。

## 第 7 步 · 自动推进一轮对话

[执行循环](../src/core/agent.ts) 的 `runAgentTurn` 从用户消息开始，每次请求一次模型，按顺序执行同批工具调用，把结果交给模型继续处理。模型或工具提出问题时，循环停下等待用户。返回的完整事件可用 `replayTurn` 回放。

每轮默认最多请求模型 12 次，可通过 `maxSteps` 调整。运行 `node --test tests/agent.test.ts`，用预设回复和模拟工具离线验证正常答复、追问、失败、取消和步数上限。

## 第 8 步 · 注册工具并向用户提问

[工具注册表](../src/core/tools.ts) 用 `Map` 按名称查找工具。每个工具通过 `defineTool` 定义自己的参数规则，只有 `parse` 校验和转换成功后，`run` 才会执行。

用 `createToolRegistry([askUserTool])` 注册 [ask_user](../src/tools/ask-user.ts)，把返回的 `executeTool` 传给 `runAgentTurn`。当模型请求 `ask_user` 时，工具只接受一个 `question` 字段。执行循环记录去掉首尾空白的问题，取消同批后续调用，等待用户回答。

运行 `node --test tests/tools.test.ts` 离线验证。工具目录 `catalog` 仅供应用端查看名称和描述。

## 第 9 步 · 浏览目录与分段读取文件

用 `createToolRegistry(await createFileTools(root))` 将[文件工具](../src/tools/files.ts)绑定到指定目录。把注册表的 `executeTool` 传给 `runAgentTurn`，执行循环就能把读取结果交回模型。

| 工具 | 输入 | 返回内容 |
|---|---|---|
| `list_files` | `path` 默认是根目录，`limit` 默认及上限为 200 | 当前目录按名称排序的一页条目，含类型和目录项总数 |
| `read_file` | 必填相对路径 `path`，`limit` 默认 8000，最大 20000 | UTF-8 文本片段，按 Unicode 码点计数 |

两个工具的 `offset` 均从 0 开始。解析返回的 JSON 文本后，把 `nextOffset` 作为下一次的 `offset`，直到它为 `null`。例如读取「甲乙甲」，传入 `offset=1` 和 `limit=1` 会得到「乙」，下次从 2 开始。

[工作区模块](../src/tools/workspace.ts) 拒绝绝对路径、含 `..` 的路径段和越界链接。目录按页返回前会先列举并排序全部直接子项。文件按块解码，每次从头跳过指定数量的码点，读到下一页的首个码点即可停止。偏移越大，需要扫描的前缀越长。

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

[在线入口](../src/ask.ts) 把当前目录作为工作区，将工具的名称、描述和参数规范交给[模型适配器](../src/anthropic.ts)。适配器通过官方 SDK 接收 [Messages 流式事件](https://platform.claude.com/docs/en/build-with-claude/streaming)。文本随到随显示，工具输入要等消息完整结束并通过校验后才可执行。

同一批工具的结果通过调用 ID 与请求一一对应，拒绝或失败会标记为错误。每次 `ask` 独立运行一轮，最多请求模型 12 次，单次超时 120 秒，不自动重试。助手提出追问时本轮结束。要接着回答，请从一开始就使用 `chat`。

`node --test tests/ask.test.ts` 通过本地 HTTP 服务和测试凭据检查流式回复、工具回传、拒绝、断流和认证错误，不需要云端账号。

## 第 16 步 · 多轮会话

[终端](../src/terminal.ts)把每条新问题交给 [createChat](../src/ask.ts) 的 `send`。每次调用都会启动独立的 Agent 回合和审批流程。[模型适配器](../src/anthropic.ts) 在内存中保留已完成或等待回答的回合消息，下一次请求时将它们放到本轮消息之前。旧的工具调用只作为历史提供给模型。

例如，模型在同一批中先用 `ask_user` 询问目标文件，再请求写入。执行循环会取消这次写入。下一轮模型会看到提问、写入取消的结果，以及你刚才的回答。如果还需写入，模型要重新发起请求并经过审批。

模型请求失败时，终端允许继续提问，下一轮沿用上一次完整的历史。失败回合中已经写入的文件或已运行的命令不会自动撤销，继续前请核对实际结果。

## 第 17 步 · Agent 的上下文预算

上下文窗口限制模型在一次请求中能处理的输入和输出。Agent 完成一次任务可能多次请求模型，每次工具返回都会改变下一步的输入。CodeLite 在[模型适配器](../src/anthropic.ts)组装好消息后、发送请求前检查预算。

默认可用输入为 `128000 − 8192 = 119808` 个 Token。估计占用达到可用输入的 85% 时终端会提醒，超过上限时直接停止本轮。可以缩短问题、要求分段读取文件，或在 `chat` 中使用 `/clear`。程序不会静默删除历史或拆开工具请求与结果。

[计量模块](../src/core/context.ts)先把系统提示、工具定义和消息序列化为 JSON，按每 3 个 UTF-8 字节约 1 个 Token 向上取整。这种估算有误差，模型服务仍可能拒绝请求。输入 `/context` 时，即使刚清空历史，也能看到系统提示和工具定义的占用。

模型服务返回完整回复后，终端显示该次请求的服务用量。输入包含[常规输入、缓存写入和缓存读取](https://platform.claude.com/docs/en/build-with-claude/prompt-caching#tracking-cache-performance)。[流式用量为累计值](https://platform.claude.com/docs/en/build-with-claude/streaming#event-types)，只读取完整回复的最终统计。下一步以最近一次有效输入加输出为基准，只估算新增内容。

例如上次输入 10000、输出 500，随后工具返回约 2000 个 Token，下一步预计输入为 12500。这个数字表示下一步的上下文占用，整场会话的费用需要按各次请求另外计算。

运行 `node --test tests/context.test.ts tests/ask.test.ts` 可以离线验证用量校准、请求拦截和清空历史。

## 第 18 步 · 工具结果预算与按需读取

Agent 可以保留工具交回的原始结果，同时为模型准备一份较短的内容。这种做法称为上下文卸载（context offloading）。例如搜索返回 80 KB 的匹配结果，模型先看预览，只有需要更多线索时才申请读取后续片段。

[预算模块](../src/core/result-budget.ts) 按 UTF-8 字节数计算工具结果正文。单项上限为 24000 字节，同一次模型回复触发的整批上限为 60000 字节。超过限制时先处理最大的结果，按原顺序保留每个调用的 ID 和状态。预览最多 2000 个 Unicode 码点，连同引用、偏移和 JSON 转义一起计入结果预算。整个请求仍要通过第 17 步的 Token 检查。

[临时存储](../src/tools/tool-results.ts) 为每份结果生成随机引用 `ref`。模型可以用 `read_tool_result` 传入该引用和预览中的 `nextOffset` 作为 `offset`。每页最多 2000 个码点，下一页偏移为 `null` 时结束。偏移以工具返回的原文为准，可能包含 JSON 字段。工具自身的搜索行数、读取页长和命令输出限制仍然生效。

分页前检查文件身份并核对 SHA-256 摘要，每次读取都需要扫描完整文件。暂存失败时仅返回受限预览及错误说明。引用只在本会话中可用，失败回合新增的引用会被丢弃。

运行 `node --test tests/tool-results.test.ts tests/ask.test.ts` 验证预算边界、分页审批、跨轮复用、篡改拒绝和临时文件清理。

## 第 19 步 · 旧工具结果轻量压缩

一次任务里，Agent 可能反复把已读过的内容发给模型。[轻量压缩](../src/microcompact.ts) 用本地规则缩短这些重复输入，无需额外请求模型。`ask` 和 `chat` 在每个模型步骤前检查可用输入预算，占用达到 50% 时尝试压缩。

例如，Agent 同批读取了 5 份文件。第一次发送时，模型能看到全部 5 份结果或预览。下一次请求若达到阈值，最早两份正文可以换成 `[工具结果已省略]`，最近三份保留。每条调用和结果仍保持原来的位置和 ID。

- 只有声明了 `compactable` 的工具参与。当前包括 `list_files`、`read_file`、`grep_files`、`run_command` 和 `read_tool_result`。程序只缩短成功结果，始终保护最近三条候选以及尚未发送过的结果。
- 编辑、向用户提问、失败、拒绝及取消记录保留原文。替换后没有节省字节的结果也保持原样。终端报告的是请求中减少的 UTF-8 字节数，实际 Token 用量以服务端统计为准。
- 已暂存的完整结果保留原引用，可重新申请从偏移 0 读取。普通结果不会因压缩而写入磁盘。模型不能凭占位符恢复正文，必要时可重新申请读取文件。已执行的命令不会被自动重放。

修改历史前缀后，程序会重新估算整个请求，超限仍会拦截。回合完成或等待用户时，压缩过的消息才进入后续会话。失败或取消时，沿用此前的历史和用量校准。终端已经显示的内容保持原样。

运行 `node --test tests/microcompact.test.ts tests/ask.test.ts` 检查压缩边界、调用配对和跨轮恢复。

## 第 20 步 · 按完整回合裁剪历史

同一条历史记录里可能同时有用户要求、工具调用和结果。若仅按长度删除最早的消息，就可能留下缺少调用的工具结果。[裁剪选择器](../src/snip.ts) 以真实用户输入为回合起点，将工具调用及其结果放在同一个回合内，按完整回合选择一段连续历史。

[模型适配器](../src/anthropic.ts) 在一次请求预计占用可用输入预算的 70% 时开始尝试裁剪，目标是降到约 60%。每轮最多采用一次。总消息数不超过 18 时跳过。保留第一轮、最近 12 条消息所在的完整回合、尚未发给模型的消息和本轮任务。只考虑普通问答与已配对的只读工具回合。写入、命令、追问、错误、未知结构及相邻回合受到保护。

候选段至少包含 6 条消息，优先选估算占用最大的连续片段。程序在系统提示中标注发生过裁剪，扣除这段说明的成本后仍需预计净省至少 2000 个 Token。替换后程序重新估算整份请求，必要时继续尝试轻量压缩，超限仍会拦截。失败和取消不会改变上次提交的历史。

例如，连续 10 轮普通问答后再提问，首轮和最近 6 轮保留。第 2 至 4 轮合计 6 条消息，只有满足预算、内容与净收益条件才会移除。终端仍能看到此前输出。裁剪不生成摘要，也不额外请求模型。

运行 `node --test tests/snip.test.ts tests/ask.test.ts` 可验证完整回合选择、保护区、预算净收益、裁剪后继续调用工具和断流回退。

## 第 21 步 · 用模型整理早期对话

本地裁剪会丢弃旧消息。希望保留其中的目标、决策和进度时，可以在 `chat` 中输入 `/compact`，让模型把早期对话改写成一条简短的助手消息。新摘要会合并并替换上一次摘要。模型可能遗漏或误解历史，摘要不能代表用户的新指令或操作授权。

[摘要模块](../src/summary.ts) 选取已经发送过的完整回合，保留最近至少 6 条消息。如果边界落在一组工具调用中，就保留整个回合。摘要材料包含真实用户输入、助手可见文本、工具名称、调用 ID、错误标记等。每次调用的参数与结果各保留前 500 个 Unicode 码点，排除思考和签名块。

[模型适配器](../src/anthropic.ts) 用独立请求整理历史，不提供工具，最多输出 2048 个 Token。摘要前检查请求预算，返回后校验流完整性、文本和净收益。主会话保留首条真实用户消息，随后是标明来源的助手摘要和未改动的近期回合。替换后重新估算主会话，摘要请求的用量单独展示。

启用自动摘要后，每轮首次请求在本地裁剪前检查 85% 阈值和 20000 个 Token 的最低输入预算。新问题参与预算检查，正文不会发给摘要请求。自动摘要在本轮完成或等待用户时才提交，失败或取消则回退。连续三次自动摘要请求失败后，本次会话暂停自动尝试。手动摘要成功或清空会话会重置计数。

运行 `node --test tests/summary.test.ts tests/ask.test.ts` 可验证摘要选择、无工具请求、预算、失败恢复和自动暂停。

## 第 22 步 · 让对话跨进程恢复

检查点保存 Agent 在一个完整回合结束时能继续使用的上下文。比如助手读过入口文件并向用户追问，重启后模型能看到读取结果和问题，用户直接回答即可。旧工具调用只作为历史数据出现，后续工具执行仍走本轮的审批流程。

1. `chat --save` 在用户目录启用[会话日志](../src/session-store.ts)。JSONL 每行一条独立记录，文件头绑定版本、会话 ID、工作区和模型服务指纹。每行使用序号和 SHA-256 校验意外损坏。校验值无法防止有写权限的人伪造记录。
2. [会话入口](../src/ask.ts) 在回合开始前写入 `begin`，仅在完成或等待用户时提交 `turn`。手动摘要成功写入 `summary`，清空写入 `clear`。关闭终端只清理暂存文件。失败回合不会覆盖上次检查点。
3. [历史投影](../src/summary.ts) 校验角色及工具配对。检查点保留模型看到的工具参数和结果，不保存供应商思考块、签名、认证配置或审批状态。[模型适配器](../src/anthropic.ts) 保留裁剪及已发送边界，去掉暂存结果的读取入口，恢复后重新估算预算。
4. `chat --resume <ID>` 只读扫描旧文件，未换行的末条记录按中断处理，完整行校验失败时拒绝恢复。恢复后将最新检查点写入新文件，多个分支可以独立继续。存储开销随每次保存的完整上下文累积。

运行 `node --test tests/session-store.test.ts tests/ask.test.ts tests/summary.test.ts tests/cli.test.ts` 可验证日志完整性、恢复时的权限隔离、临时引用失效和默认不保存。

## 第 23 步 · 本机会话管理

会话标题是方便人查找任务的元数据。用户在保存模式下输入 `/rename 入口重构`，[终端](../src/terminal.ts) 会直接更新本机标题，不触发 Agent 回合。独立的 [sessions 命令](../src/session-commands.ts) 也能在没有模型配置时查看、改名和删除。

[存储模块](../src/session-store.ts) 复用恢复时的日志校验，按工作区筛选并按日志修改时间倒序展示。默认标题来自最新检查点的首条有效用户文本，跳过工具结果。自定义标题写入同目录的临时文件，同步到磁盘后再替换独立的 `.title` 文件。这样改名不占用会话的日志序号，也不改变原先的模型输入。

按标题恢复仅接受唯一匹配，然后沿用完整 ID 恢复时的模型与服务地址校验。删除需完整 ID 和明确确认。确认后再次读取会话，检查标题、日志更新时间和中断状态有无变化，再清理指定文件。没有跨进程锁，应先退出目标会话。

运行 `node --test tests/session-management.test.ts tests/ask.test.ts tests/cli.test.ts` 验证工作区隔离、改名、按标题恢复、分支独立和删除确认。

## 第 24 步 · 只读会话转录

同一份日志可以生成两个视图。继续聊天需要最近的完整上下文，查看记录则需要按时间排列的历史。两个视图都复用[存储模块](../src/session-store.ts)的工作区隔离、文件检查和逐行校验。

例如第一轮读取文件成功，第二轮用户拒绝再次读取，随后执行 `/clear`。日志依次写入 `begin → turn → begin → turn → clear`。第二个检查点已包含第一轮，[转录模块](../src/transcript.ts) 只追加本轮提问及回答，按回合内的调用 ID 关联结果。查看时能看到两次读取和清空标记，恢复时上下文为空。分支的第一条检查点直接展示所有继承的消息。

[会话入口](../src/ask.ts) 为新回合记录每个工具的状态，并从[模型适配器](../src/anthropic.ts)取回已采用的摘要与裁剪标志。失败或取消时另写 `stopped`，仅记录原因、工具名、调用 ID 和状态。只有 `begin` 或尾行截断时提示结果未知。旧日志继续按 `is_error` 显示成功或未成功。查看时不创建 Agent，不读取临时结果文件，所有完整记录校验通过后才向终端输出。

运行 `node --test tests/transcript.test.ts tests/ask.test.ts tests/cli.test.ts` 验证投影去重、工具状态、跨进程只读访问和对损坏日志的处理。

## 第 25 步 · 将项目约定加入系统提示词

系统提示词为每次模型请求提供稳定的行为约定。CodeLite 将用户同意启用的项目规则与内置规则放在请求的 `system` 字段。聊天记录保留用户和助手的消息，审批仍由本机工具执行流程控制。

例如用户问“这个项目怎么检查代码”，项目约定写明使用 `npm run check`。数据会经过以下环节。

1. [命令解析](../src/cli.ts) 仅识别紧跟 `ask` 或 `chat` 的 `--instructions`。[终端](../src/terminal.ts) 在交互模式下提供预览和确认。管道输入没有显式开关时跳过读取，不会把预先提供的审批回答当成发送许可。
2. [读取模块](../src/project-instructions.ts) 检查根目录的 `AGENTS.md`，限制 32768 字节并严格解码。只读取一次，预览与发送使用同一份内容。文件元数据用于检测常见的并发变更，读取过程没有加锁。
3. [会话入口](../src/ask.ts) 将已选择的正文传给[模型适配器](../src/anthropic.ts)。适配器标明指令来源和适用范围，用户问题进入 `messages`。主请求、工具结果续接、预算估算和上下文裁剪共用同一份规则。独立的摘要请求不附加该文件。
4. 如果模型请求执行 `npm run check`，仍须经用户审批。会话检查点不另存系统提示词，重启时重新选择。模型回答、文件读取等普通消息可能包含被引用的项目内容。

运行 `node --test tests/project-instructions.test.ts tests/cli.test.ts tests/ask.test.ts` 验证文件边界、交互选择、预算限制、工具审批和恢复后的指令来源。

## 第 26 步 · 技能发现与按需加载

渐进式披露让模型先根据简短的目录判断哪些工作流程与当前任务有关。每次主请求都带上目录，正文只在模型申请且用户同意后作为工具结果进入上下文。

1. [命令入口](../src/cli.ts) 提供离线 `skills list` 与 `skills show <名称>`。在线模式下，`--skills` 和 `--instructions` 可按任意顺序放在 `ask` 或 `chat` 之后、任务或会话参数之前。
2. [发现模块](../src/skills.ts) 先查工作区，再查用户主目录的 `.code-lite/skills/<名称>/SKILL.md`。只接受非链接目录和普通文件，复用[指令文件读取](../src/instruction-file.ts)的校验。发现时读取本机文件，保留来源、简介和原始字节的 SHA-256 摘要。正文不会作为简介的备用来源。
3. 文件可使用一对 `---` 包围单行元数据。若有 `name`，必须与目录名相同。`description` 最多 256 个码点，缺失时显示“未提供描述”。只支持简单单行格式，不支持嵌套和多行 YAML。
4. [会话入口](../src/ask.ts) 仅在存在已启用的技能时注册 [load_skill](../src/tools/load-skill.ts)。[模型适配器](../src/anthropic.ts) 把名称与简介编入系统提示词，一并计入请求预算。加载工具只接受已发现的准确名称，先请用户确认，再重新检查目录、读取内容并校验摘要。内容变更时拒绝加载，不在会话中切换来源。
5. 例如模型选中 `check-entry` 后，获准的正文按调用 ID 作为 `tool_result` 返回。大文件仍遵守工具结果预算，后续分页、文件读取或命令执行都要单独确认。模型是否选择技能取决于任务和模型判断。

运行 `node --test tests/skills.test.ts tests/cli.test.ts tests/ask.test.ts` 验证目录优先级、文件变更、按名加载、拒绝和其他工具的审批隔离。

## 第 27 步 · 本地技能包和参考资料

技能包归本地命令管理，Agent 只能请求阅读。两条路径共享[文件读取校验](../src/instruction-file.ts)，对话只引入任务需要的资料。

1. [离线命令](../src/skill-commands.ts) 按 `--project` 选择工作区或默认用户目录。[包管理模块](../src/skill-package.ts) 检查目录边界、名称、文件类型和大小，生成清单与 SHA-256 摘要。确认后重新扫描，若包发生变化就停止。安装将复核后的字节写入同层临时目录，再改名发布。卸载逆序逐项移除清单中的文件和目录，遇到未列出的新文件会停止。
2. [会话入口](../src/ask.ts) 在每次提问时清空本轮已加载的技能名。[技能工具](../src/tools/load-skill.ts) 只有在 `load_skill` 成功后才允许为对应技能申请 `read_skill_reference`。这个集合不写入会话检查点。已经进入历史的内容仍可能被模型看到。
3. 例如正文提及 `references/guide.md`，模型提交 `{"name":"check-entry","path":"references/guide.md"}`。用户确认本次发送后，[技能目录](../src/skills.ts) 复核原技能来源与主文件摘要，逐级检查目录，只读取指定参考文件的当前版本。结果按调用 ID 回到模型，大结果继续使用现有预览和分页机制。参考资料未在发现阶段做快照，技能工具不执行脚本。

运行 `node --test tests/skill-package.test.ts tests/skills.test.ts tests/cli.test.ts tests/ask.test.ts` 验证清单、变更检测、安装范围、越界处理及每轮审批。

## 第 28 步 · MCP 服务配置管理

MCP 允许 Agent 通过统一协议发现和使用外部服务提供的工具。本步将服务登记与运行授权分开。配置描述如何找到服务，保存后不会改变对话的工具目录。

1. 例如 `mcp add docs --project -- node ./server.js` 进入[命令解析](../src/cli.ts)。[配置模块](../src/mcp-config.ts)把 `--` 后的程序和参数存成两个字段，推断 `stdio`。提供 `--url` 则推断 `http`。可选的 `--protocol` 必须与推断结果一致。命令行与本地文件共用同一套校验。
2. [命令处理](../src/mcp-commands.ts)只读取工作区的 `.code-lite/mcp.json`。省略 `--project` 则只读取用户主目录。文件格式为 `{"version":1,"servers":[]}`。两个范围各自维护服务列表，避免将用户的请求头或环境变量混入同名项目配置。环境变量映射和请求头仅保留引用，不解析真实值。
3. [存储模块](../src/mcp-store.ts)返回服务列表和保存函数。用户确认后，先独占创建同目录的 `mcp.json.tmp`，写入并复核内容。原文件仍与预览时的字节一致才改名替换。临时文件兼作写锁，遇到其他写入或遗留文件时提示用户检查。文件上限 256 KiB，链接、无效 UTF-8 或未知结构一律拒绝。
4. 成功后 `mcp list --project` 显示 `docs`、`stdio` 和数量摘要。普通 `ask`、`chat` 不加载这些配置，不启动服务，也不会把服务信息写入模型提示词。

运行 `node --test tests/mcp-config.test.ts tests/mcp-store.test.ts tests/mcp-cli.test.ts tests/ask.test.ts` 验证参数、文件边界、并发保存、敏感信息隐藏和对话隔离。

## 第 29 步 · 本地 MCP 握手与工具发现

工具发现回答的是“这个服务提供什么”。`mcp tools docs --project` 每次只检查一个经过确认的本地服务。最终的目录只显示在终端，不写入会话或模型工具表。

1. [命令层](../src/mcp-commands.ts)按作用域查找 `docs`。[启动入口](../src/mcp-local.ts)解析程序路径，列出参数、工作目录和变量映射，请求一次确认。批准后重读配置，复核所选服务、程序和目录身份，按白名单构造环境。脚本参数对应的文件内容不在复核范围内。
2. [传输层](../src/mcp-stdio.ts)直接启动子进程，在标准输入和输出之间交换换行分隔的 JSON-RPC 消息。每个请求分配一个数字 ID，响应按 ID 找回等待结果的调用，通知不占 ID。按字节拼完整行再解码，单帧最多 1 MiB。服务的诊断输出不转发到终端。详见 [MCP stdio 传输规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)。
3. [协议层](../src/mcp-discovery.ts)首先发 `initialize`，声明客户端信息和协议版本。接受 2025-11-25、2025-06-18、2025-03-26 或 2024-11-05。完成版本和能力检查后发 `notifications/initialized`。仅当服务声明工具能力时才请求 `tools/list`，后续请求带上一页的游标。最多 16 页、512 个工具，拒绝重复名称、循环游标和异常定义。参见 [MCP 连接生命周期](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle)和[工具发现](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)。
4. 例如服务返回 `docs.find`，客户端保留它的参数定义，只打印名称。没有 `tools/call`。正常结束、取消、超时和协议错误都会关闭标准输入，拒绝未完成的请求。服务拒绝退出时复用[进程树清理](../src/tools/process.ts)，无法确认进程退出时报告错误。

运行 `node --test tests/mcp-stdio.test.ts tests/mcp-discovery.test.ts tests/mcp-tools.test.ts` 验证消息分帧、请求配对、授权、协商、分页和退出。

## 第 30 步 · 本地 MCP 工具调用

一次工具调用有两次独立的授权。启动服务让程序在本机运行。工具授权则对应指定工具和本次参数。用户可以在看到具体调用时停止，不发送执行请求。

1. [参数入口](../src/mcp-config.ts)把 `mcp call docs docs.find '{"query":"会话恢复"}' --project` 解析成服务、工具、参数对象和范围。先检查对象格式及大小，再由[本地入口](../src/mcp-local.ts)显示程序信息，获准后完成握手。
2. [工具发现](../src/mcp-discovery.ts)保留输入及可选的输出定义。[校验器](../src/mcp-schema.ts)把受支持的 JSON Schema 子集转换为本地检查函数，检查必填项、类型、嵌套对象、额外属性、数组、枚举、常量和边界。规则和数据限制深度与规模，不转换类型、不补默认值。`$ref`、正则和组合规则等未实现的约束会阻止调用。
3. [调用模块](../src/mcp-call.ts)只选择当前连接公布的同名工具。输入通过校验后，[确认模块](../src/confirm.ts)再次询问。[传输层](../src/mcp-stdio.ts)在等待用户时暂停发现计时，断开连接会中断确认。批准后单独计时 30 秒，发送一次 `tools/call`，参数为 `{"name":"docs.find","arguments":{"query":"会话恢复"}}`。
4. 按 [MCP 工具调用规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)区分 JSON-RPC 错误和工具报告的 `isError`。成功响应保留文本和 `structuredContent`，如果服务声明了 `outputSchema`，结构化结果必须存在且通过校验。终端隐藏已映射的环境变量值，转义控制字符，限制展示长度。失败后不自动重放请求，避免重复副作用。

运行 `node --test tests/mcp-call.test.ts tests/mcp-schema.test.ts tests/mcp-config.test.ts tests/mcp-stdio.test.ts` 验证双重确认、参数和输出校验、调用次数及断开处理。

## 第 31 步 · 把本地 MCP 工具接入 Agent 循环

动态注册让同一个 Agent 循环能使用不同服务。每个工具包含两部分。模型收到名称、描述和输入规则，本机保留调用原服务所需的连接和函数。模型只需选择工具并提供参数。

1. [命令解析](../src/cli.ts)只在 `ask` 和 `chat` 开头识别 `--mcp` 与 `--project-mcp`。[终端](../src/terminal.ts)逐个征求启动和发送定义的许可，复用[本地连接](../src/mcp-local.ts)的配置复核、环境隔离与握手。每个服务独立处理，未选中的服务不会启动。
2. [MCP 适配器](../src/mcp-agent.ts)检查输入和输出规则，为工具生成模型可用的名称。常规名称如 `mcp__docs__find`，遇到点号、超长或分隔符歧义时追加稳定摘要。调用时闭包保留原工具名，无需拆分模型名称。定义合计限制 128 KiB，跳过不支持或含映射变量值的定义。
3. [会话入口](../src/ask.ts)把动态工具与内置工具一起注册。[模型适配器](../src/anthropic.ts)将服务的输入定义作为 `input_schema`，与其余工具一起计入请求预算。工具描述与输出不能改变权限。参见 [Anthropic 工具声明](https://platform.claude.com/docs/en/agents-and-tools/tool-use/implement-tool-use)。
4. 例如模型请求 `mcp__docs__find`，输入 `{"query":"会话恢复"}`。[调用模块](../src/mcp-call.ts)按本次发现的规则校验参数，终端显示来源、原名和参数。获准后才向同一连接发送 [MCP tools/call](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)。结果经过输出检查和脱敏，按原调用 ID 作为 `tool_result` 回到模型。拒绝或错误同样配对，超长结果沿用预览与分页。
5. 工具列表在会话内固定。发现限时 10 秒，空闲和等待确认不计时，每次执行单独限时 30 秒。跨轮复用连接，退出或发生异常时清理。恢复历史不恢复服务连接和审批。

运行 `node --test tests/ask.test.ts tests/cli.test.ts tests/mcp*.test.ts` 检查作用域、协议、审批、调用配对、故障隔离和资源回收。

## 第 32 步 · 用 Streamable HTTP 调用远程 MCP 工具

Agent 只需要知道工具名称、说明和参数规则。传输层负责把同一条 JSON-RPC 请求送到本地进程或远程地址。这样，模型提出的调用仍然经过同一套参数校验和逐次审批。

1. [连接管理](../src/mcp-connection.ts)按配置选择本地程序或 HTTP 端点。HTTP 预览显示规范化地址、请求头名称与变量引用。批准后重读配置，核对所选服务，再解析环境变量。只允许 HTTPS 或本机回环 HTTP，不跟随重定向。
2. [HTTP 客户端](../src/mcp-http.ts)按 [MCP Streamable HTTP 规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)发送 POST。[工具发现](../src/mcp-discovery.ts)等待初始化通知得到 202 确认，再请求工具列表。后续请求携带协商的协议版本和服务分配的可选会话标识。
3. 例如模型选择 `mcp__docs__find`。[适配器](../src/mcp-agent.ts)通过注册表找到 `docs` 连接。用户批准参数后，客户端向该地址发送 `tools/call`，参数为 `{"name":"find","arguments":{"query":"会话恢复"}}`。远端只收到这次调用所需的参数和协议数据，不会自动获得整段模型对话。
4. [响应解析](../src/mcp-http-response.ts)根据内容类型解析 JSON 或逐行读取 SSE 事件。SSE 可以在连接仍然打开时交付结果。代码跳过注释和通知，要求响应 ID 匹配本次请求，取到结果后即取消读取。单次请求和响应各限 1 MiB。[结果处理](../src/mcp-call.ts)检查输出并隐藏原样回显的映射值和会话标识，再显示给用户或作为 `tool_result` 返回模型。
5. 发现限时 10 秒，工具调用限时 30 秒，等待审批不计时。超时或会话失效后停止使用该连接，不自动重放。关闭时若有有效会话标识，向原地址发一次 DELETE，最多等待 2 秒。服务可返回 405 表示不允许主动关闭。

运行 `node --test tests/mcp-http*.test.ts tests/mcp-tools.test.ts tests/ask.test.ts` 验证响应分块、认证、会话、命令行审批和模型回传。测试使用本机模拟服务和临时配置。

## 第 33 步 · 按需读取 MCP 资源

资源能为 Agent 提供外部上下文。CodeLite 将目录和正文分开加载。模型首次请求只带可用的工具定义，之后可按任务查询目录，再申请读取指定资料。

1. [发现流程](../src/mcp-discovery.ts)在握手后检查服务声明的能力。手动命令只查所需目录。Agent 同时支持工具和资源，资源列表异常时，若连接仍可用就保留已发现的工具。
2. [资源协议](../src/mcp-resources.ts)按 [MCP Resources 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/resources)用 `resources/list` 分页，单服务最多 16 页、512 项。URI 只作标识，原样去重和匹配。[连接管理](../src/mcp-connection.ts)过滤元数据里原样出现的映射值和会话标识。
3. [Agent 适配器](../src/mcp-agent.ts)在存在可用资源时注册两个本地工具。调用 `list_mcp_resources({})` 时，从内存按服务返回目录，无需再次请求服务。模型可用 `read_mcp_resource({"server":"docs","uri":"docs://guide/start"})` 提出读取申请。工具名称和参数结构由 CodeLite 定义。
4. 同一 URI 可能出现在多个服务中。先按服务名找到批准过的连接，再精确核对目录中的 URI。终端展示来源、资源名和 URI，逐次确认后才发 `resources/read`，参数只有 `{"uri":"docs://guide/start"}`。读取限时 30 秒。响应任一内容块的 URI 不符即拒绝整个响应。
5. [结果处理](../src/mcp-call.ts)隐藏已知敏感值，跳过二进制块。手动读取在本地显示，Agent 读取沿原调用 ID 返回 `tool_result`，长文本使用已有的结果预览和分页机制。目录与正文都作为外部资料，不能改变审批权限。

运行 `node --test tests/mcp-resources*.test.ts tests/mcp-discovery.test.ts tests/mcp-config.test.ts tests/ask.test.ts` 验证协议解析、作用域、服务路由、审批和模型回传。

## 第 34 步 · 按参数获取 MCP 提示词模板

模板把可复用的任务说明留在服务端。CodeLite 只在用户批准后发送参数，服务将它们填入模板，返回带角色的消息序列。目录和正文分开获取，沿用 [MCP Prompts 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/prompts)的 `prompts/list` 和 `prompts/get`。

1. [发现流程](../src/mcp-discovery.ts)检查服务声明的能力。手动查询模板时只请求模板目录。Agent 中资源和模板目录单独处理，某个目录格式错误时，只要连接仍可用，其他能力仍保留。
2. [协议层](../src/mcp-prompts.ts)按游标分页，单服务最多 16 页、512 个模板。拒绝重复模板名、重复参数和循环游标。[连接管理](../src/mcp-connection.ts)过滤含已知敏感值的目录条目。模板名和参数名限 128 个 UTF-16 代码单元，不含空白或控制字符，每个模板最多 128 个参数。
3. [Agent 适配器](../src/mcp-agent.ts)仅在有可用模板时注册 `list_mcp_prompts` 和 `get_mcp_prompt`。前者读取本次连接缓存的目录，后者按 `server` 路由到原连接，按 `name` 精确查找模板。检查 `arguments` 中的必填项、未知字段、字符串类型和 32 KiB 限制。确认界面展示即将发送的值，审批等待不占用 30 秒请求限时。
4. 例如模型请求 `{"server":"docs","name":"review","arguments":{"file":"src/main.ts"}}`。批准后向 docs 发送 `prompts/get`，请求参数只包含 `name` 和 `arguments`。路径本身是普通字符串。CodeLite 不读取该文件，也不会自动跟随返回的资源链接。
5. 返回内容中的 `user`、`assistant` 按顺序保留为文本标签。未知角色或无效消息会导致整次获取失败。脱敏后，手动命令在终端显示文本，对话中则按原调用 ID 回传单个 `tool_result`。[模型指令](../src/anthropic.ts)把模板限定为参考资料，工具权限继续由本机执行流程控制。

运行 `node --test tests/mcp-prompts*.test.ts tests/mcp-discovery.test.ts tests/mcp-config.test.ts tests/ask.test.ts` 检查模板协议、参数校验、目录隔离、双重确认和消息角色。

## 第 35 步 · 在对话中查看 MCP 状态

运行状态属于本机对话进程。[终端循环](../src/terminal.ts)直接处理 `/mcp`，在调用 `chat.send` 之前显示报告并等待下一行。命令和报告不会作为对话消息写入历史，也不会触发模型请求、服务探测或新的审批。

1. [Agent 适配器](../src/mcp-agent.ts)按启动参数顺序记录每项服务。未找到、已拒绝和连接失败的服务保留在总数中。没有可用能力时主动关闭。普通工具按实际注册数统计，资源和模板用过滤后的目录长度，查询目录的共用工具不重复计入各个服务。
2. [连接管理](../src/mcp-connection.ts)为三类请求共用计时和错误记录。请求失败时仅保留本地生成的安全提示，下一次成功应答会清除这条提示。用户拒绝和参数校验失败发生在请求发送之前，不改变上一次通信的记录。
3. [状态报告](../src/mcp-status.ts)在查询时检查连接的 `AbortSignal`。例如，HTTP 401 会显示最近请求失败，已有会话返回 404 时连接失效，报告显示已断开并扣减连接数。报告不展示服务地址、程序参数、认证信息、会话标识和工具正文。
4. `/clear` 只重置对话上下文，服务连接和状态记录继续使用。退出后状态随进程释放，恢复旧对话时按本次选择重新建立连接。

运行 `node --test --test-name-pattern="/mcp|MCP 状态" tests/ask.test.ts tests/mcp-status.test.ts` 验证本地命令、目录统计、错误隔离和连接变化。

## 第 36 步 · 在对话中查看技能加载状态

技能有两个不同的有效期。可用目录在启动时确定，申请参考资料所需的正文加载记录只对一次提问有效。`/skills` 把两者合并展示，让用户知道本次能用哪些技能、最近一轮实际读取了哪些正文。

1. 启用 `--skills` 后，[终端](../src/terminal.ts)保留本次扫描结果，即使可用目录为空，也能与未启用区分。空目录不会向模型注册加载或读取参考资料的工具。
2. [技能工具](../src/tools/load-skill.ts)用名称索引本轮状态。目录项初始为未加载，正文获准并成功读取后才标记为已加载。拒绝和失败不会授予参考资料读取资格，也不会撤销同一轮已经成功加载的事实。附件仍按份审批。
3. [对话入口](../src/ask.ts)在新问题和清空上下文时重置状态。恢复会话时重新构建目录和状态，历史消息中的工具结果不参与当前授权判断。
4. 输入 `/skills` 后，终端在发送模型请求前直接调用 `chat.skillStatus()`。[状态展示](../src/skill-commands.ts)只用名称、来源、加载状态和跳过数量。查询不会触发文件读取、创建新的 Agent 回合或写入会话日志。

运行 `node --test --test-name-pattern="/skills|技能状态|同一轮内" tests/ask.test.ts tests/skills.test.ts` 验证加载、拒绝、文件变化、同名优先、历史隔离和重置。

## 第 37 步 · 从安装包启动 CodeLite

开发时仍可直接运行 `node src/main.ts demo`。安装版使用同一套命令解析和 Agent 循环。安装位置只决定从哪里加载程序，工作区由启动命令时的当前目录决定。

1. `npm run build` 按 [构建配置](../tsconfig.build.json) 编译 src。TypeScript 的 [rewriteRelativeImportExtensions](https://www.typescriptlang.org/tsconfig/rewriteRelativeImportExtensions.html) 将相对导入中的 `.ts` 改为 `.js`，动态加载的命令也能独立运行。编译失败时不输出新文件。
2. `npm pack` 通过 [prepack](https://docs.npmjs.com/cli/v11/using-npm/scripts/) 先运行构建。[package.json](../package.json) 使用 [npm 的 files、bundleDependencies 和 bin](https://docs.npmjs.com/cli/v11/configuring-npm/package-json/) 控制项目文件、随包运行依赖和命令入口。保留 `private` 防止误发布。安装时无需执行构建脚本。
3. 例如在目标项目运行 `codelite skills list`，npm 生成的启动器执行 `dist/main.js`。[命令解析](../src/cli.ts) 分派到[技能命令](../src/skill-commands.ts)，后者按 `process.cwd()` 和用户主目录发现技能，只在终端显示目录信息。

运行 `node --test tests/package.test.ts` 可验证实际压缩包。测试将项目模块清单与 src 对照，使用临时缓存和安装目录离线安装，再从带有自建技能的外部工作区调用入口。删除或改名源码后，若清单提示多余模块，检查 dist 中是否有上次编译留下的同名产物。安装及更新步骤见 [README](../README.md)。

## 第 38 步 · 用户模型配置和凭证

[命令入口](../src/cli.ts)只允许查看、保存和清除配置，参数不接收凭证值。[配置模块](../src/model-config.ts)把进程环境、用户文件和默认值合并为一份启动配置。`config show` 使用同一套解析规则展示来源，只显示服务来源地址，不解密、不访问模型。保存操作完全取自环境变量与默认值，需确认后才替换文件。

1. [共享文件模块](../src/config-store.ts)负责检查目录、普通文件、大小、写锁和写入前的原文比对。模型配置限 64 KiB，只认用户主目录下的 `.code-lite/model.json`。MCP 保留独立的结构校验和 256 KiB 上限。
2. [Windows 适配器](../src/windows-credential.ts)通过固定的系统 PowerShell 脚本调用 [ProtectedData](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.protecteddata.protect?view=netframework-4.8.1)。认证类型和凭证一起用当前账户保护，规范化服务地址含路径作为附加数据。子进程通过管道接收数据，命令行不包含凭证。加密失败时保留原文件。
3. [终端入口](../src/terminal.ts)在加载项目指令和连接 MCP 前读取一次配置。显式环境凭证优先，自定义服务须同时指定环境地址，避免让文件决定环境凭证的去向。使用已保存的凭证时，只接受原地址。地址检查和解密均通过后，[会话](../src/ask.ts)把配置交给模型客户端与上下文预算模块。普通日志只取所需字段。
4. 对话过程中更改配置不会改变当前连接。下一次启动重新选择模型和窗口，恢复会话仍会验证模型和服务地址。

运行 `node --test tests/model-config.test.ts tests/windows-credential.test.ts tests/mcp-store.test.ts` 检查用户和项目隔离、环境覆盖、加密凭证、回环认证、错误路径及共享读写保护。测试使用临时用户目录和合成凭证。

## 第 39 步 · 交互式模型配置

`codelite config setup` 只在输入和输出均为交互终端时工作，不启动 Agent、不请求模型、不读取项目配置。环境变量继续影响后续的 ask 和 chat，向导只从用户文件和程序默认值取初值。

1. [配置入口](../src/model-config.ts)读取一次原文件以供保存时比对。[向导](../src/model-setup.ts)逐项询问并复用[字段校验](../src/model-settings.ts)。原来使用自定义服务时要求重新输入完整地址，规范化后的地址和路径相同才可以保留旧密文。
2. [终端输入](../src/setup-input.ts)开启原始模式，让程序控制回显。每个问题使用独立的 readline 编辑器并关闭历史记录。密钥提示单独输出，编辑器的输出写入丢弃内容的流。Ctrl+C、输入结束或关闭会取消输入，退出时恢复终端模式。
3. 最后一次确认前，待写入的非敏感设置与新凭证分开保存于内存。确认后，向导和环境变量导入共用加密及文件写入流程。取消不落盘，确认期间其他进程改动了文件则拒绝覆盖。

运行 `node --test tests/model-setup.test.ts tests/setup-input.test.ts tests/model-config.test.ts` 检查模拟终端、输入校验、取消、凭证切换和管道拒绝。交互验收另用独立临时用户目录，在 Windows 终端输入合成凭证，验证无回显、重新启动和清除。

## 第 40 步 · 单次模型连接检测

[配置命令](../src/cli.ts)独立分派 `config test`。它复用 [modelConfig](../src/model-config.ts) 解析本次生效的模型、服务和凭证。配置有误时直接返回。终端只显示服务来源地址和模型 ID，提示请求内容与计费风险，用户确认前不连接。

1. [连接检测](../src/model-connection.ts)只发送一条固定的用户消息，输出上限 8 Token。不加载项目指令、技能、MCP、工具或会话，不进入 Agent 循环。15 秒超时从确认后开始，Ctrl+C 可中止等待。
2. [共享客户端](../src/anthropic-client.ts)由检测、[正常对话和摘要](../src/anthropic.ts)共用。保留 SDK 日志关闭、禁用自动重试、禁止自动重定向和流完整性校验。锁定的 SDK 1.21.0 在回环测试中通过 Bearer 头传递 API Key，升级依赖时需核对该行为。
3. 仅接受含非空文本、没有工具请求且以 end_turn 或 max_tokens 结束的完整助手消息。检测不依赖回复措辞。终端显示请求总耗时和可用的用量数据，省略回复正文与原始服务错误。正常成功或主动拒绝返回 0，检测失败返回 1，中断返回 130。

运行 `node --test tests/config-test.test.ts tests/model-connection.test.ts` 检查固定请求、确认、错误脱敏、无重试、流截断、超时和中止。测试使用临时目录、合成凭证和回环服务，不要求真实 API。

## 第 41 步 · 统一模型供应商接口

[模型协议选择](../src/model-provider.ts)把供应商的标识、名称、检测输出上限、连接检测和会话创建放在同一接口里。[配置模块](../src/model-config.ts)在启动时选择一次，不根据模型名或服务域名猜测协议。默认使用 Anthropic Messages，未知协议在网络请求前报错。供应商对象仅在内存中使用，原有设置文件无需迁移。

1. [连接检测](../src/model-connection.ts)统一处理用户确认、超时、中止和耗时，适配器负责发送固定消息及验证回复。命令提示和实际请求使用同一个协议和输出上限。
2. [会话入口](../src/ask.ts)把工具注册表投影成名称、描述和参数结构，结合[系统提示词](../src/system-prompt.ts)创建会话。工具执行函数、审批回调和临时文件留在应用层。[Anthropic 适配器](../src/anthropic.ts)将 inputSchema 转成 input_schema，保留原有系统提示、历史编码和摘要算法。
3. 每轮通过 startTurn 获取模型。模型提出工具请求后，[Agent 循环](../src/core/agent.ts)执行审批和调度，回传结果，再次请求模型。只有完成或停在追问的回合才调用 remember。失败或取消时不提交本轮消息。
4. [会话存储](../src/session-store.ts)为 Anthropic 保留原指纹规则，兼容 v1 日志。其他协议将协议标识纳入匹配，即使模型名和地址相同也不能继续旧协议的会话。

可用 `node --test tests/model-provider.test.ts tests/session-store.test.ts tests/config-test.test.ts` 验证替换适配器、审批、历史提交、未知协议和会话隔离。

## 第 42 步 · OpenAI 流式文本

[OpenAI 适配器](../src/openai.ts)通过官方 Node SDK 调用 Responses API。协议和事件格式参考[快速入门](https://developers.openai.com/api/docs/quickstart)与[流式响应指南](https://developers.openai.com/api/docs/guides/streaming-responses)。使用 `CODELITE_PROVIDER=openai` 选择协议。默认仍用 Anthropic。两个适配器按需加载。

- [模型配置](../src/model-config.ts)按协议选择独立文件和变量前缀。Windows 新密文绑定 OpenAI 协议和完整地址，旧 Anthropic 密文继续使用原来的作用域。检测只发送固定短消息，关闭重试和自动重定向。
- [共享会话](../src/model-session.ts)负责上下文预算、裁剪、摘要、检查点和回合提交。沿用原有存档结构和内容块类型。OpenAI 只接收 user、assistant 角色和字符串，拒绝工具块，系统指令单独放入 instructions。每轮发送本地历史并指定 `store: false`，无需服务端会话 ID。
- 例如用户先问「什么是闭包」，再问「举例」。第二次请求的 input 包含第一问、第一答和第二问。文本增量直接交给终端，结束时核对完整正文并读取用量，Agent 成功结束回合后才提交历史。取消、断流或输出不一致都会丢弃本轮试算。摘要沿用相同的传输逻辑，但不会向终端展示片段。
- `node --test tests/openai.test.ts tests/model-connection.test.ts tests/model-config.test.ts tests/model-setup.test.ts` 通过回环服务和临时用户目录验证协议、错误处理、恢复及凭证隔离。完整检查见 `npm run check`。

## 第 43 步 · OpenAI 工具调用

[OpenAI 适配器](../src/openai.ts)按照[函数调用指南](https://developers.openai.com/api/docs/guides/function-calling)接入原有 [Agent 循环](../src/core/agent.ts)。检测和摘要仍只请求文本。

1. [历史转换](../src/openai-history.ts)将注册表中的工具描述映射为 function。显式使用 `strict: false` 保留可选参数，工具实现继续校验业务字段。较长的 MCP 名称使用稳定的短名，执行前查表还原，禁止名称冲突。
2. [流式校验](../src/openai-stream.ts)按 output_index 和条目 id 收集参数，核对参数结束事件、输出条目和最终响应。仅接受已声明工具及 JSON 对象参数，整批确认完成才产生工具请求。重复的 call_id 在本回合内无效。
3. 例如模型申请读取 README.md。终端先展示文件路径，用户批准后执行 read_file。下一次请求带上该批完整的模型输出和同一 call_id 的 function_call_output。拒绝或失败时返回带标记的说明。模型可以继续申请工具或给出最终答案。
4. 遵循[推理项续传说明](https://developers.openai.com/api/docs/guides/reasoning)，本轮继续请求时保留模型返回的原生项和加密推理内容。[共享会话](../src/model-session.ts)只归档可见文本、工具调用和结果。恢复时重建配对，旧调用不会重新执行，权限也不会延续。

运行 `node --test tests/openai-history.test.ts tests/openai.test.ts` 可离线验证请求、审批、连续执行、异常中断和跨进程恢复。真实服务联调需在本机另行配置有效凭证。

## 第 44 步 · 异常退出时保留工具状态

保存型会话采用预写日志。每个进入执行路径的工具先追加 `tool-start` 并同步落盘，收到确定结果后再写 `tool-end`。即使用户最后没有批准，程序也能记录拒绝。开始时只记调用 ID 与工具名，结束时只记 ID 和状态，避免失败回合留下请求正文、工具入参和输出。任一次写入失败都停止继续执行。

例如在一次回合中写文件 A，再读取 B。若等待第二次审批时进程意外退出，[转录](../src/transcript.ts)按 ID 展示写入成功和读取结果未知。[会话存储](../src/session-store.ts)只把完整回合、摘要和清空记录当作可恢复的上下文。正常提交后只展示一份回合记录，旧日志继续可读。使用 `node --test --test-name-pattern=已写入文件 tests/ask.test.ts` 可在临时工作区实际终止子进程并检查恢复结果。

## 第 45 步 · 隔离工具联调

[连接检测入口](../src/model-connection.ts)在用户确认前说明目标服务、请求次数和输出额度。`config test --tools` 调用[工具检测器](../src/tool-probe.ts)，通过真实的模型适配器创建一次临时会话。它不会进入常规工作区装配流程，只声明 `probe_value` 一个空参数工具。

模型首先申请一次调用。CodeLite 检查工具名和空参数，再生成一个随机短值。第二次请求按原调用编号回传该值，只有模型原样返回才算通过。两步使用同一个计时器，不启用摘要、重试或会话保存。使用 `node --test tests/tool-probe.test.ts tests/tool-probe-cli.test.ts` 可以在不访问真实服务的情况下验证。

## 第 46 步 · 分开限制 Agent 步数和模型重试

一次 Agent 步骤对应一个模型决策。每步在工具调度之前完成，模型端短暂限流时只重发同一份 HTTP 请求，不能让循环重新执行用户已批准的命令。[运行上限](../src/model-settings.ts)从当前进程读取，`CODELITE_MAX_STEPS` 默认 12，`CODELITE_MAX_RETRIES` 默认 0。连接和工具检测不接收重试策略。

[传输封装](../src/model-retry.ts)只在 SDK 的 POST 文本请求得到明确的可重试状态码时工作。HTTP 429、500、502、503、504、529 可以重试，优先使用 Retry-After 秒数或日期，超过 10 秒会返回原错误。没有有效提示时从 500 毫秒开始指数退避，并加入少量随机延迟。等待服从同一个中止信号，认证失败、网络异常或已经开始的流不会自动重试。两种 SDK 自带的重试保持关闭。

例如一次读取已经完成，模型接收结果时返回 429。下一次尝试使用相同的输入和调用编号，首次成功响应的用量只汇报一次。见[传输测试](../tests/model-retry.test.ts)、[OpenAI 测试](../tests/openai.test.ts)和[Anthropic 测试](../tests/ask.test.ts)。
