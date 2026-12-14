# tabtail

A Firefox agent browser written from scratch in TypeScript, bringing Claude in Chrome's browser automation tools to everyday Firefox across coding agents (Claude Code, OpenCode, Antigravity) and web chats (claude.ai, ChatGPT, Gemini).

> **Status: rewrite in progress (`0.8.0-dev`).**
> The v1 Python/JS prototype ("Firefox Agent Bridge") lives at commit [`c24851e`](https://github.com/seolcu/tabtail/tree/c24851e) (v0.7.6; tags `v0.7.0`–`v0.7.5` remain available on GitHub).

## Architecture

- **`packages/daemon`** (`tabtail`): per-user daemon holding the Firefox WebDriver BiDi session and extension connection, the thin `tabtail mcp` stdio shim (one per agent session, giving each conversation its own tab group), and `tabtail native-host` for Firefox native messaging.
- **`packages/extension`**: Firefox MV3 WebExtension (`tabtail@seolcu.github.io`) managing tabs, tab groups, content scripts, and per-site permission prompts.
- **`packages/shared`**: shared IPC protocol types and the 20 MCP tool definitions.
- **`autoconfig/`**: minimal Firefox autoconfig starting Mozilla's built-in `RemoteControlServers` on demand without setting `navigator.webdriver`.

See [docs/design.md](docs/design.md) for the full design, parity table, speed targets, security model, spike results, and milestones.

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

[MIT](LICENSE)
