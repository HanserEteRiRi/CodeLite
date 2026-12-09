# CodeLite

CodeLite is a terminal coding assistant for exploring a repository, editing files, and running development commands. Ask it a question in plain language and follow its replies and tool activity in a full-screen terminal interface.

## Quick start

You’ll need Git, Node.js (24 recommended), and npm. For model-powered assistance, you’ll also need access to an endpoint that supports the Anthropic Messages API. You can try the interface with the built-in mock model without an API key.

```sh
git clone https://github.com/HanserEteRiRi/CodeLite.git
cd CodeLite
npm ci
```

Create `.code-lite/settings.json` in your home directory and replace the model ID and API key with your own values. On macOS or Linux, the file is `~/.code-lite/settings.json`. On Windows, it’s `%USERPROFILE%\.code-lite\settings.json`.

```json
{
  "model": "your-model-id",
  "env": {
    "ANTHROPIC_BASE_URL": "https://api.anthropic.com",
    "ANTHROPIC_API_KEY": "your-api-key"
  }
}
```

Use your provider’s base URL if it differs from the example. For an endpoint that uses bearer authentication, set `ANTHROPIC_AUTH_TOKEN` in place of `ANTHROPIC_API_KEY`.

```sh
npm run dev
```

Try asking “Which file starts the app, and how does it handle a user request?” Use `/help` to see the available commands and `/exit` to quit.

### Try it without an API key

On macOS or Linux, start the mock model with the following command.

```sh
CODE_LITE_MODEL_MODE=mock npm run dev
```

In PowerShell, unset the variable after exiting to return to your normal configuration.

```powershell
$env:CODE_LITE_MODEL_MODE = 'mock'
npm run dev
Remove-Item Env:CODE_LITE_MODEL_MODE
```

In mock mode, `/ls` lists files and `/read README.md` shows this file. The built-in model returns scripted responses.

## Working in a session

| Command | What it does |
| --- | --- |
| `/help` | Show available commands. |
| `/status` | Check the current model and configuration. |
| `/resume` | Choose a saved session to continue. |
| `/fork` | Copy the current session so you can try another approach. |
| `/compact` | Summarize earlier conversation to free up model context. |
| `/mcp` and `/skills` | Show MCP connections and discovered workflows. |

CodeLite can ask for approval before edits, shell commands, or access outside the workspace. Conversations are saved locally by working directory under `~/.code-lite/projects/`.

## Extensions

- **MCP tools** can connect over stdio or Streamable HTTP. Run `npm run dev -- mcp list` to inspect the configuration or `npm run dev -- --help` for management commands.
- **Skills** are reusable workflows defined in `SKILL.md` files. Put them in `.code-lite/skills/<name>/` inside your working directory or in `~/.code-lite/skills/<name>/` for use across projects. The project-local skills directory is ignored by Git in this repository.

## Development

```sh
npm run check
npm run lint
npm test
```

Start with the [CLI entry point](src/index.ts) or the [agent loop](src/agent-loop.ts) to see how the interface, model, and tools fit together.

## License

[MIT](LICENSE)
