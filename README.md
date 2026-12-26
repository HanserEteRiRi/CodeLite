# CodeLite

CodeLite 是一款在终端里使用的 AI 编程助手。你可以让它查找代码、解释项目结构、修改文件并运行测试。修改前可以查看差异，运行命令前可以核对程序、参数和工作目录。每项操作都由你决定是否批准。

## 先试一次，无需 API 密钥

准备好 Git、Node.js 24 或更高版本和 npm。推荐 Node.js 26。以下命令以 PowerShell 7 为例。

```powershell
git clone https://github.com/HanserEteRiRi/CodeLite.git
cd CodeLite
npm ci
$package = npm pack --silent
if ($LASTEXITCODE -ne 0) { throw "CodeLite 打包失败" }
npm install --global --offline --ignore-scripts "./$package"
codelite --version
codelite demo
```

演示会在临时目录里创建一个示例项目。第一次输入 `y`，同意把问候语改成中文。第二次输入 `y`，允许运行示例脚本。看到「你好，CodeLite！」就说明修改和验证都完成了。

演示使用预设回复和真实文件操作，结束时会清理临时目录。你也可以直接回车拒绝操作，看看助手如何处理。

安装完成后，可以在任意目录运行 `codelite`。如果已经拿到可信的安装包，在装有 Node.js 和 npm 的机器上直接执行 `npm install --global --offline --ignore-scripts ./code-lite-0.1.0.tgz` 即可。请按实际版本替换文件名。首次从源码构建时，`npm ci` 可能需要联网。

如果 PowerShell 限制运行脚本，可使用 `npm.cmd` 和 `codelite.cmd`。若找不到命令，请检查 npm 的全局命令目录是否在 PATH 里。Windows 上用 `npm prefix -g` 查看该目录。

更新时，在更新后的源码目录重新执行上面从 `npm ci` 到安装的命令。卸载用 `npm uninstall --global code-lite`，已保存的会话和配置会保留。只想在源码目录试用时，运行 `npm ci` 后直接用 `node src/main.ts demo`。

## 在自己的项目里使用

默认使用 **Anthropic Messages**，也可切换到 **OpenAI Responses**。两种协议都能在 `ask` 和 `chat` 中使用文件、搜索和命令工具，支持项目指令、按需启用技能与 MCP、对话摘要和会话恢复。

### 使用 OpenAI

在 PowerShell 中选择协议，然后运行向导。填写有权使用且支持 Responses API 的模型 ID。使用官方服务时保留默认地址 `https://api.openai.com`。Windows 下选 API Key，看到「隐藏输入」后再输入密钥。向导和配置查看都不会联网。

```powershell
$env:CODELITE_PROVIDER = "openai"
codelite config setup
codelite config show
codelite config test
codelite ask "请读取 README.md，总结安装步骤"
codelite chat
```

`config test` 需要确认，测试和问答都可能产生费用。新开终端后请重新执行第一行来选择 OpenAI。切回 Anthropic 可运行 `$env:CODELITE_PROVIDER = "anthropic"`。

在含有 `README.md` 的项目目录运行上面的提问。如果模型申请读取文件，终端会显示工具名和路径。输入 `y` 后才读取并将结果发给模型，直接回车会返回拒绝信息。修改文件会先显示差异，运行命令会单独询问。一次提问可能包含多次模型请求和审批。

请选择支持 Responses API 流式函数调用的模型和服务。可运行 `codelite config test --tools` 验证工具调用和结果回传。若工具参数传输中断或前后不一致，CodeLite 会停止这一批调用。已经执行的早期操作仍然生效。

如果未保存凭证，请用 `$env:OPENAI_API_KEY = Read-Host "API Key" -MaskInput` 在当前终端提供。也可以跳过向导，同时设置 `OPENAI_MODEL`。自定义服务需支持流式 Responses API，并设置 `OPENAI_BASE_URL`，可带末尾的 `/v1`，无需填写 `/responses`。对话历史由 CodeLite 管理，每轮都会发送当前上下文。选择 `--save` 会在本机明文保存。

### 使用 Anthropic

首次使用时，在交互终端运行模型配置向导。配置过程不会向模型发送请求。

```powershell
codelite config setup
```

1. 填写你有权使用的模型 ID。使用 Anthropic 官方服务时，服务地址直接回车。使用兼容服务时，请输入可信的完整地址。已有自定义地址需要重新输入，包含原来的路径。
2. 根据模型能力填写上下文窗口，选择是否自动摘要。直接回车使用方括号内的值。
3. Windows 上选择 API Key 或 Bearer 令牌。看到「隐藏输入」后再粘贴凭证，屏幕不会显示字符，按回车继续。服务地址和路径未变时，可以保留已保存的加密凭证。选择「不保存凭证」会在确认后移除旧凭证。
4. 核对摘要，输入 `y` 保存。直接回车取消，也可以在填写过程中按 Ctrl+C 退出。用 `codelite config show` 检查下次启动将生效的设置。

如果使用其他系统，或选择不保存凭证，请在当前终端通过环境变量提供密钥。自定义服务还要同时设置 `ANTHROPIC_BASE_URL`。也可以跳过向导，仅在当前终端设置模型和密钥。

```powershell
$env:ANTHROPIC_MODEL = Read-Host "模型 ID"
$env:ANTHROPIC_API_KEY = Read-Host "API Key" -MaskInput
```

可以先用 `codelite config test` 检查连接。确认后会向当前模型服务发送一次可能计费的请求。

在同一个终端中切换到要处理的项目目录。把下面的路径换成你的项目路径。

```powershell
Set-Location "C:\path\to\your-project"
codelite chat
```

**启动时的当前目录就是工作区。** 确认终端显示的目录和模型服务地址后，每次输入一条任务。可以从这三句话开始。

1. 「列出项目根目录，帮我找到程序入口。」
2. 「读一下刚才找到的文件，解释启动流程。」
3. 「给入口函数补一段中文注释，先让我看差异。」

只想问一次，可以直接运行 `codelite ask "这个项目怎么运行测试？"`。`ask` 完成一轮后退出，想连续追问或回答助手的问题，请用 `chat`。

全文搜索需要 [ripgrep](https://github.com/BurntSushi/ripgrep)。在 Windows 中可运行 `winget install --exact --id BurntSushi.ripgrep.MSVC --scope user`，然后在新终端用 `rg --version` 检查安装结果。

## 让下次启动记住模型

运行 `codelite config show`，检查模型协议、模型、服务、上下文窗口、自动摘要和凭证的来源。查看配置不会联网、解密或显示密钥。服务只显示协议、主机和端口。

`config` 命令只管理 `CODELITE_PROVIDER` 选中的协议。两套配置分开保存。连接检测和对话启动时都会显示实际使用的模型协议。

| 命令 | 确认后的效果 |
|---|---|
| `codelite config setup` | 在交互终端逐项填写。默认值来自已保存的设置或程序默认值，向导不会导入环境变量 |
| `codelite config save` | 用当前环境和默认值替换用户配置，只保存模型、服务地址、窗口和自动摘要开关。已有的加密凭证也会移除 |
| `codelite config save --with-credential` | Windows 下同时加密保存当前凭证。下次选中同一协议后即可运行 `codelite chat` |
| `codelite config clear` | 删除用户模型配置和其中的凭证，保留当前环境变量、会话、技能和 MCP 配置 |

使用 `config save` 从环境变量导入时，按协议设置 `ANTHROPIC_MODEL` 或 `OPENAI_MODEL`。自定义服务还需设置对应的 `ANTHROPIC_BASE_URL` 或 `OPENAI_BASE_URL`。完整地址会明文写入 `~/.code-lite/model.json`（Anthropic）或 `~/.code-lite/openai.json`（OpenAI），不要把密钥放在路径中。项目里的同名文件不会生效。

**启动时按字段优先使用环境变量，其次是用户配置，最后是默认值。** 保存后新开的 `ask` 和 `chat` 会读取配置。只保存模型设置时，新终端仍需提供凭证。用环境变量提供凭证访问自定义服务时，还须在同一环境中设置服务地址。更换地址或路径后，已保存的凭证不能沿用。

Windows 使用 [DPAPI 的当前用户保护](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.dataprotectionscope?view=netframework-4.8.1)。同一账户下运行的其他程序也可能解密凭证，请只批准可信命令。其他系统请通过环境变量提供凭证。请勿把真实密钥写入命令参数或项目文件。

## 检查模型连接

运行 `codelite config test`，先核对模型 ID 和服务地址。直接回车取消。输入 `y` 后，CodeLite 发送一条固定消息 `Reply with OK.`。Anthropic 的输出上限为 8 个 Token，OpenAI 为 64 个 Token。推理模型可能在返回正文前就用完检测额度。不会发送项目文件、对话历史或工具列表，也不会保存会话。

成功时终端显示接收完整流式回复的耗时，以及服务提供的 Token 用量。连接成功只说明这次短消息获得了有效文本回复，工具调用和长对话仍需另行验证。程序不会打印回复正文、密钥或服务返回的错误原文。

| 检测结果 | 建议检查 |
|---|---|
| HTTP 401 或 403 | 凭证是否有效，当前账户是否有模型访问权限。OpenAI 使用 Bearer，Anthropic 请核对所选凭证方式 |
| HTTP 404 或重定向 | 服务地址、模型 ID 和对应的 `/v1/messages` 或 `/v1/responses` 路径。程序不会跟随重定向 |
| HTTP 429 或 5xx | 请求频率、可用额度或网关状态。程序不会自动重试 |
| 回复不完整或格式无效 | 服务是否支持所选协议的流式响应，连接是否中途断开 |

请求超时为 15 秒。发送后可按 Ctrl+C 中止等待，服务仍可能计费。只想离线核对配置时，用 `codelite config show`。

### 检查模型能否使用工具

如果短文本测试成功，但模型不会读文件，可以运行 `codelite config test --tools`。选择 OpenAI 或 Anthropic 均可。核对模型和服务后输入 `y`，直接回车取消。

模型先申请一个临时工具，再尝试原样返回该工具生成的随机值。检测最多发送 **2 次可能计费的请求**，每次最多 512 个输出 Token，总时限 45 秒。不提供文件或命令工具，不启动 MCP，不读取项目指令，不保存会话，也不打印模型正文和随机值。

检测失败时先查看提示，核对模型是否支持流式函数调用。模型自行回答、请求了多次工具、给随机值加了解释或耗尽输出额度，都可能导致检测失败。

## 让助手了解项目约定

在启动 CodeLite 的目录中放一份 `AGENTS.md`，写下项目结构、代码风格和验证方法。例如下面这段可以帮助助手选择合适的测试命令。

```markdown
项目使用 TypeScript 和 npm。源码放在 src，测试放在 tests。
修改代码后，先运行 npm run check，再用中文汇报结果。
```

在交互终端启动 `ask` 或 `chat` 时，如果发现有效文件，输入 `v` 可以先预览，输入 `y` 同意把正文随本次对话发送给模型，直接回车跳过。**请先检查文件内容，尤其是从其他人仓库下载的文件。** 项目约定不会替你批准读写文件或运行命令。

管道输入默认跳过项目指令。已确认文件内容时，可在 `ask` 或 `chat` 后紧跟 `--instructions` 直接启用，不再询问。

```powershell
codelite ask --instructions "这个项目如何验证修改？"
codelite chat --instructions --save
```

只读取当前目录的 `AGENTS.md`，不向父目录或子目录查找。文件须为非空的 UTF-8 普通文件，最多 32 KiB，不能使用链接。显式启用时，如果文件缺失或无效，程序会在请求模型前停止。

启用后，项目指令占用上下文预算。`/clear` 会保留本次启动时的规则。文件修改后需重启并重新启用，恢复旧会话时也要重新选择。

## 让助手按需使用技能

技能是一份可复用的工作流程。例如，在项目的 `.code-lite/skills/check-entry/SKILL.md` 中写入以下内容。

```markdown
---
name: check-entry
description: 检查命令行入口和参数处理
---
先找出命令行入口，再检查缺少参数和未知命令时的行为。
汇报涉及的文件和需要补充的测试。
```

运行前两条命令可在本机核对技能，不需要 API 密钥。第三条命令让模型根据任务选择技能。

```powershell
codelite skills list
codelite skills show check-entry
codelite ask --skills "请使用 check-entry 检查入口"
```

也可以运行 `codelite chat --skills`，或用 `chat --instructions --skills --save` 同时启用项目约定和会话保存。当前项目和用户主目录下的 `.code-lite/skills/` 都可放置技能，同名时优先使用有效的项目版本。目录名限 1 至 64 个小写英文字母、数字、连字符或下划线，首字符须为字母或数字。

**加上 `--skills` 就表示同意将可用技能的名称和简介发给模型。** 模型请求 `load_skill` 时，核对来源后输入 `y` 才会发送该技能正文，直接回车拒绝。技能无法代替你批准其他工具操作。修改技能后请重新启动会话。

如果技能有配套资料，在正文中写明路径，例如“按 `references/guide.md` 中的清单逐项检查”。本轮加载技能后，模型可以通过 `read_skill_reference` 单独申请这份资料。每次都会显示来源和文件名。正文及可读取的参考资料须为非空 UTF-8 普通文本文件，单份最多 32 KiB。已批准的正文、资料或预览会进入对话历史，开启保存时也会写入本机日志。恢复对话时，即使未启用技能，旧内容仍可能随历史发送。

### 在对话中查看技能状态

用 `codelite chat --skills` 启动对话，输入 `/skills` 查看本次可用的技能和最近一轮的加载结果。例如，批准读取项目里的 `check-entry` 后，可能看到以下内容。

```text
可用技能 2 项 · 最近一轮已加载 1 项
  项目技能  check-entry · 已加载
  用户技能  review · 未加载
```

「已加载」表示这一轮成功读取过技能正文。若你拒绝了请求，或文件发生变化导致读取失败，会显示「已拒绝」或「加载失败」。同一轮成功加载过的技能仍显示「已加载」。参考资料需要逐份批准。

输入新问题或执行 `/clear` 后，加载状态会重置。恢复会话时也从未加载开始，旧消息中仍可能有之前批准的内容。`/skills` 只查看本次对话的记录，不调用模型，也不读取正文或重新扫描磁盘。要查看磁盘上的最新目录，可以在终端运行 `codelite skills list`。

### 安装和卸载本地技能包

假设下载的 `check-entry` 文件夹里有 `SKILL.md` 和 `references/guide.md`。在目标项目中依次运行以下命令，可以安装项目版、离线核对资料，最后按需卸载。

```powershell
codelite skills add .\Downloads\check-entry --project
codelite skills show check-entry references/guide.md
codelite skills remove check-entry --project
```

省略 `--project` 会操作用户主目录，供多个项目共用。安装名默认取文件夹名，可用 `--name check-entry` 指定，须与正文中声明的 `name` 一致。同一位置已有同名目录时会停止。卸载只删除所选位置的包，**包括安装后自行添加的文件**。删除项目版后，同名用户版仍可用。

安装和卸载均可离线运行。确认前请检查目标和清单，按回车取消。**即使传入的是 `SKILL.md`，也会复制所在目录的全部内容，包括隐藏文件。** 请只选专用的技能目录。每包最多 16 MiB、256 个文件和目录合计、12 层，不支持链接。安装保留 `scripts/`、`assets/` 等附件，不保留原文件权限，也不会自动执行脚本。

## 管理和调用 MCP 服务

MCP 让助手使用外部服务提供的工具、资料和提示词模板。登记、列出和删除服务配置都可以离线完成。用 `mcp tools` 和 `mcp call` 查看和调用工具，用 `mcp resources` 和 `mcp read` 查阅资料，用 `mcp prompts` 和 `mcp get` 查看和获取模板。这些命令都不需要模型密钥。也可以在 `ask` 和 `chat` 中指定服务。

下面把一个本地程序登记到当前项目，再查看配置和工具列表。把 `server.js` 换成你信任的 MCP 服务入口。`--` 之后的内容全部作为程序名和参数保存。

```powershell
codelite mcp add docs --project -- node ./server.js
codelite mcp list --project
codelite mcp tools docs --project
```

`mcp list` 只看配置。`mcp tools` 会显示程序的实际路径、完整参数、工作目录和额外环境变量映射。检查无误后输入 `y` 启动一次，直接回车取消。**即使只看工具名称，服务程序也会以你的系统权限运行。** 请先检查脚本内容，尤其是从其他项目取得的配置。相对脚本路径以当前工作目录为准。

连接成功后，终端显示协商的协议版本、工具数量和名称，随后关闭连接。握手和读取列表合计限时 10 秒。服务入口可用 PATH 中的程序名或可执行文件绝对路径。Windows 可直接用 `node` 加脚本路径。要移除这条配置，运行 `codelite mcp remove docs --project`。

省略 `--project` 可管理用户主目录中的配置。下面用 HTTPS 登记一个用户级服务。将示例地址换成你信任的 Streamable HTTP 端点，提前在当前环境中设置 `DOCS_TOKEN`，再执行以下命令。

```powershell
codelite mcp add docs --url https://example.com/mcp --header 'Authorization=Bearer ${DOCS_TOKEN}'
codelite mcp list
codelite mcp tools docs
```

连接前检查终端显示的完整地址、请求头和变量名。**输入 `y` 后，目标服务将收到所列变量的实际值。** 若服务提供 `find` 工具，可用 `codelite mcp call docs find '{"query":"会话恢复"}'` 手动查询，或用 `codelite ask --mcp docs "查一下如何恢复会话"` 交给模型选择。调用前还会单独显示参数并请你确认。

- 增删前核对范围、名称和传输方式。输入 `y` 确认，回车取消。每次只查看或修改所选目录下的 `.code-lite/mcp.json`，同一文件内不覆盖同名项。
- 本地程序使用 `stdio`，可加 `--env 'API_KEY=${DOCS_TOKEN}'`。地址使用 `http` 传输，远程地址要求 HTTPS，仅本机回环地址可用明文 HTTP。地址不能包含账号、密码、查询参数或片段。
- 请保留示例中的单引号。配置只保存变量引用。本地程序获准启动后会获得基本运行环境和显式映射的变量值。缺少所需变量时不会启动程序或连接远端。**程序参数和地址会以明文写入配置，请勿在其中填写密钥。**
- HTTP 支持 JSON 和 SSE 事件流响应，不跟随重定向。支持用请求头传入已有令牌，暂不支持 OAuth 登录、旧版独立 SSE 端点和断线续传。

### 手动调用一次工具

假设项目里的 `docs` 服务提供了 `docs.find`，接受字符串参数 `query`。用 PowerShell 7 运行以下命令。

```powershell
codelite mcp call docs docs.find '{"query":"会话恢复"}' --project
```

1. 核对本地程序和目录，或远程地址和请求头。输入 `y` 让 CodeLite 连接服务并获取工具定义。
2. CodeLite 在本地校验参数，再显示服务名、工具名和本次参数。再次输入 `y` 才会调用。直接回车取消，连接会关闭。
3. 终端显示文本和结构化结果，省略图片、音频和资源内容。过长结果会截断。结果不会自动发送给模型。

省略参数时使用空对象 `{}`，传入的 JSON 对象最多 32 KiB。请勿把密钥写进命令行，参数会显示在终端，也可能留在 shell 历史中。校验支持常见的类型、必填字段、数组和取值范围。遇到不支持的规则会在调用前停止。

调用限时 30 秒，等待你确认的时间另计。**报错、超时或取消时，工具可能已经修改了外部数据。** CodeLite 不会自动重试，请先核对执行结果。

### 查看资源目录和正文

假设项目服务 `docs` 提供入门手册。先列出目录，再把第二条命令中的 URI 换成目录里显示的资源标识。用户级服务省略 `--project`。

```powershell
codelite mcp resources docs --project
codelite mcp read docs 'docs://guide/start' --project
```

第一条命令只列出资源名称和 URI。第二条命令重新连接并核对目录，显示服务、资源名称和 URI。再次输入 `y` 后，CodeLite 才会向该服务请求正文。手动读取只在终端显示文本，过长会截断，二进制内容只显示省略数量。即使 URI 以 `file:` 开头，CodeLite 也只将它交给服务处理。请勿将带有密钥的 URI 粘贴到命令行。

### 获取提示词模板

提示词模板能让你复用一套提问方式。假设项目服务 `docs` 提供代码审查模板 `review`，它接受一个名为 `file` 的参数。先查目录，再按照目录中列出的模板名称和参数填写第二条命令。

```powershell
codelite mcp prompts docs --project
codelite mcp get docs review '{"file":"src/main.ts"}' --project
```

第一条命令会显示模板说明和必填、可选参数。第二条命令会重新核对目录，显示即将发给服务的参数。确认后，服务根据参数生成提示词。**手动获取只在终端显示模板，不会启动代码审查，也不会把模板发给模型。** 示例中的 `src/main.ts` 是发给服务的字符串，CodeLite 不会因此上传文件内容。

参数值必须是字符串，整个 JSON 对象最多 32 KiB。无参数模板可以省略 JSON。请勿把密钥写进参数，命令可能保存在终端历史中。只显示模板里的文本，图片、音频、嵌入资源和资源链接会跳过。

### 在对话中使用 MCP

如果已在当前项目登记了 `docs`，可以直接用自然语言提问。

```powershell
codelite ask --project-mcp docs "查一下文档里如何恢复会话，并总结操作步骤"
codelite chat --project-mcp docs
```

选择用户主目录下的服务时用 `--mcp 名称`。两种选项都紧跟在 `ask` 或 `chat` 后，可以组合选择多个不同名的服务。**不加选项就不会连接 MCP 服务。**

1. 逐个核对程序、参数和工作目录，或远程地址和请求头映射。输入 `y` 允许本次连接并向模型提供工具定义、资源目录和提示词目录。目录可能含有名称、URI、简介和参数定义，只批准你信任的服务。拒绝连接或连接失败时，其他工具仍可用。
2. 模型提出调用时，终端显示服务来源、工具原名和具体参数。再次输入 `y` 才会执行这一次并把结果发回模型。直接回车拒绝。模型可能根据任务连续申请多次。
3. 如果服务提供资料，可以问「根据入门手册，总结第一次使用的步骤」。模型可以查询已批准的目录。**每次读取正文前都要单独确认。** 核对服务和 URI 后输入 `y`，允许读取并将文本发给模型。直接回车拒绝。
4. 要使用模板，可以问「用 docs 的 review 模板，为 src/main.ts 整理一份检查清单」。每次获取前请核对服务、模板和参数。输入 `y` 允许发送这些参数，并将生成的模板文本交给模型参考。模板中的角色标签不会创建新的对话消息，后续操作仍需按原有规则审批。
5. `chat` 在多轮提问间复用连接，退出时关闭。各类目录在启动时确定，更新服务或更改配置后请重启对话。使用 `--save` 时，调用参数、目录和正文等结果或预览会随会话明文保存，恢复后可能再次发给模型。若要继续使用服务，恢复时需重新指定并批准。

参数规则不受支持、定义中包含映射变量值或会话标识、名称冲突或超过目录大小限制的工具会跳过。

### 查看本次对话的 MCP 状态

在 `chat` 中输入 `/mcp`，可以查看本次启动时选了哪些服务、每个服务的连接状态和可用数量。例如，启动时选了两个服务，只批准其中一个，可能看到下面的结果。

```text
MCP 服务 · 已连接 1/2 · 本次对话记录，未探测远端
  项目 docs · http · 已连接 · 工具 2 · 资源 3 · 模板 1
  用户 notes · stdio · 已拒绝
```

数量按本次连接时实际注册的工具和过滤后的目录统计。已断开的服务保留原来的数量，方便排查。某个目录获取失败时会单独标明。HTTP 状态依据最近的通信记录，不能保证服务此刻仍在线。

`/mcp` 只查本次对话的内存记录，不调用模型、不重新连接，也不探测远端。`/clear` 后仍可查看。要检查已经登记的配置，请在终端运行 `codelite mcp list`，项目配置加 `--project`。

## 对话命令

| 输入 | 作用 |
|---|---|
| `/help` | 显示会话命令 |
| `/context` | 在本地查看预计输入用量和剩余空间 |
| `/mcp` | 查看本次对话的 MCP 服务状态、工具和资料数量及异常 |
| `/skills` | 查看可用技能、项目或用户来源，以及最近一轮的加载状态 |
| `/compact` | 请求模型将较早的对话整理成摘要，可能产生额外费用 |
| `/rename 新标题` | 给当前已开启保存的会话改名，最多 60 个字符 |
| `/clear` | 清空当前上下文和暂存结果，保留工作区文件及本机日志 |
| `/exit` | 退出会话 |
| Ctrl+C | 中断当前操作并退出 |

运行 `codelite --help` 可查看全部启动命令。

### 退出后接着聊

普通 `chat` 退出后无法恢复。想分几次完成任务，可以运行 `codelite chat --save`，对话中输入 `/rename 入口重构`。下次回到同一个项目目录，用相同的模型协议、模型和服务地址继续。已有的 Anthropic 会话无需转换。

```powershell
codelite sessions
codelite chat --resume-title "入口重构"
```

列表按最近一次日志更新时间排序，显示当前目录下各个模型的会话。默认标题取自当前上下文的首条提问，最多显示 60 个字符。分享终端画面前请留意标题中的私人信息。如果有多个同名会话，从列表复制完整 ID 再恢复。

```powershell
$sessionId = Read-Host "上次的会话 ID"
codelite chat --resume $sessionId
```

恢复会保留原会话，并生成一个新 ID。新分支使用默认标题，可以用 `/rename` 单独命名。程序只恢复已完成的对话或助手正在等待你回答的问题，旧操作不会自动重试，审批和临时文件不会继承。

**如果程序在执行工具时退出**，先运行 `codelite sessions show <原会话 ID>`。启用保存后，每次工具操作前后都会记录调用编号和状态。即使最后一轮没能完成，也可以查到已确认的结果。“结果未知”表示操作可能已发生，请核对文件或进程状态后再决定是否重试。

### 管理本机会话

查看、改名和删除都不需要 API 密钥。运行 `codelite sessions` 查找完整 ID，退出要管理的会话后，按需选择下面的命令。

| 命令 | 用途 |
|---|---|
| `codelite sessions show <ID>` | 离线查看已保存的对话、工具调用和结果 |
| `codelite sessions rename <ID> "新标题"` | 修改标题，不改动对话内容 |
| `codelite sessions delete <ID>` | 核对标题和 ID，输入 `y` 确认永久删除该日志和标题，直接回车取消 |

想确认上次改过什么，可以先查看记录，再决定是否继续对话。

```powershell
codelite sessions
$sessionId = Read-Host "要查看的完整会话 ID"
codelite sessions show $sessionId
```

`sessions show` 只读取本机日志，不创建新会话、不调用模型、不重新运行工具。它能显示这份日志中摘要、裁剪和 `/clear` 之前保存的内容。分支只继承创建时保留的上下文。大结果可能只有预览，失败或取消的回合只显示已记录的状态和原因。旧日志中的“未成功”无法区分失败、拒绝和取消。看到“结果未知”时，先核对实际文件。

**保存前请确认内容适合留在本机。** 会话以明文保存在 `~/.code-lite/sessions/<工作区散列>/<会话 ID>.jsonl`，可能包含代码、工具参数和输出。自定义标题保存在旁边的 `.title` 文件中。分享终端画面前请检查转录中的敏感内容。继续提问时，恢复的上下文会随请求发送给模型。`/clear` 会让下次恢复从空上下文开始，旧记录和自定义标题仍在本机。删除一个会话不会删除其他分支中的副本，也不会撤销工作区改动。

### 长对话如何继续

先用 `/context` 查看剩余空间。想保留任务进度时可输入 `/compact`。CodeLite 会保留最初的问题和最近至少 6 条消息，将更早的完整回合交给当前模型整理。没有可整理的旧回合时不会发出请求。

摘要可能遗漏细节，重要要求请再确认一次。开启会话保存后，已采用的摘要也可以恢复。自动摘要默认关闭。

## 审批与数据

- **读取和搜索**　批准前请核对路径。问题、获准回传的结果和对话历史会发给配置的模型服务，可能产生 API 费用。
- **修改和运行**　输入 `y` 或 `yes` 批准本次操作，回车拒绝。命令拥有当前用户的系统权限，可能访问工作区外的资源。只批准你信任的命令。取消或清空对话不会撤销已执行的操作。
- **临时文件**　大型工具结果会以明文暂存到本机临时目录，模型先收到预览，申请分段读取时需再次审批。正常退出或 `/clear` 会清理暂存文件，异常终止可能留下副本。
- **长对话**　输入预算紧张时，程序可能省略旧工具结果或裁剪早期对话，并在终端提示。模型无法自动找回被裁掉的细节，重要要求请在当前任务中重申。用 `/context` 查看剩余空间，或用 `/clear` 开始新任务。清空本地会话无法撤回已发送的内容。
- **管道输入**　程序按行读取任务和审批回答，请勿直接传入不可信文本。

## 可选配置

| 环境变量 | 用途 |
|---|---|
| `CODELITE_PROVIDER` | 默认 `anthropic`，也可选 `openai`。填写未知值时，程序会在请求前停止 |
| `OPENAI_MODEL`、`OPENAI_API_KEY`、`OPENAI_BASE_URL` | OpenAI 模型、密钥和服务根地址。官方服务默认 `https://api.openai.com` |
| `ANTHROPIC_MODEL`、`ANTHROPIC_API_KEY` | Anthropic 模型和 API 密钥 |
| `CODELITE_MAX_STEPS` | 一轮任务的模型决策步数上限，1 到 50，默认 12。一次决策可申请多个工具 |
| `CODELITE_MAX_RETRIES` | 每次对话或摘要请求遇到限流或部分服务错误时允许重试的次数，0 到 3，默认 0。重试可能产生额外费用 |
| `ANTHROPIC_AUTH_TOKEN` | 使用 Bearer 令牌认证。与 API 密钥同时设置时优先使用令牌 |
| `ANTHROPIC_BASE_URL` | 默认使用 `https://api.anthropic.com`。自定义地址需可信并支持 Messages 流式协议，仅本机回环地址允许 HTTP |
| `CODELITE_CONTEXT_WINDOW` | 默认按 128000 个 Token 估算窗口，预留 8192 个用于输出。请按模型能力设置大于 8192 的整数 |
| `CODELITE_AUTO_COMPACT` | 设为 `1` 启用自动摘要，`0` 关闭。可用输入预算至少为 20000 个 Token 且新回合开始时占用达到 85% 才会尝试。每次可额外调用一次模型，连续失败 3 次后暂停 |

步数和重试上限只对当前进程生效，用 `codelite config show` 查看。若希望服务临时不可用时多试一次，可以设置 `$env:CODELITE_MAX_RETRIES = "1"`。服务要求等待超过 10 秒时会停止重试。认证失败、网络异常、已经开始的流、连接检测、工具检测及工具执行都不会自动重试。

## 许可证

CodeLite 采用 [MIT 许可证](LICENSE)。分发副本或代码的重要部分时，请保留版权和许可声明。

[开发指南](docs/development.md) · [变更日志](docs/changes/)
