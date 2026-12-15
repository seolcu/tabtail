# tabtail

A Firefox agent browser written from scratch in TypeScript, bringing Claude in Chrome's 20 MCP browser tools to everyday Firefox across coding agents (Claude Code, OpenCode, Antigravity) and web chats (claude.ai, ChatGPT, Gemini).

> **Discontinued 2026-12-15, archived.** The owner moved agent browsing to Orca's built-in browser. Last state: `0.9.0` (AMO-signed unlisted), milestones 2 & 3 implemented and tested locally; the relay deployment was rolled back.
> The archived v1 Python/JS prototype ("Firefox Agent Bridge") lives at commit [`c24851e`](https://github.com/seolcu/tabtail/tree/c24851e) (v0.7.6; tags `v0.7.0`–`v0.7.5` remain on GitHub).

## Architecture

- **`packages/daemon`** (`tabtail`): per-user daemon multiplexing the Firefox extension and single localhost WebDriver BiDi session, the thin `tabtail mcp` stdio shim (one per conversation -> its own Firefox tab group), `tabtail native-host`, and the outbound relay tunnel client.
- **`packages/extension`**: Firefox MV3 WebExtension (`tabtail@seolcu.github.io`) managing per-session `tabGroups`, content-script DOM accessibility trees (`read_page`/`find`), form inputs, per-site permission prompts, and the Web Chat Access switch (off by default, auto-off after 30 min idle).
- **`packages/relay`** (`tabtail-relay`): remote Streamable HTTP MCP + OAuth 2.1 (PKCE + DCR) relay with an outbound WebSocket daemon tunnel (returns `503` whenever web chat access is turned off in Firefox).
- **`packages/shared`**: shared IPC protocol types and all 20 clean-room MCP tool schemas.
- **`autoconfig/`**: minimal Firefox autoconfig starting Mozilla's `RemoteControlServers` on demand (`navigator.webdriver === false`) and keeping `tabtail:*` background tabs live at 60 fps (`docShellIsActive = true`).

See [docs/design.md](docs/design.md) for the full design, parity table, security model, spike results, and benchmark numbers, and [docs/relay-deploy.md](docs/relay-deploy.md) for the `oci-edge` relay deployment plan.

## Build & Test

Requires Node.js 22+ and Firefox release (tested on Fedora 45 / Firefox 162.0):

```bash
npm install
npm run typecheck
npm run build
npm test
```

Run the full Firefox 162 end-to-end test & S5 benchmark (uses a throwaway Firefox profile inside nested `kwin_wayland --virtual`; never touches your real Firefox profile):

```bash
node test/e2e-firefox.mjs
```

## Local Setup (Development / Testing)

1. **Build**: `npm run build` produces:
   - `packages/daemon/dist/cli.js` (`tabtail`)
   - `packages/extension/dist/` (loadable as a temporary add-on in `about:debugging`, or packed for AMO unlisted signing)
   - `packages/relay/dist/cli.js` (`tabtail-relay`)
2. **Firefox autoconfig** (Fedora `/usr/lib64/firefox`):
   - Copy `autoconfig/tabtail-autoconfig.js` to `/usr/lib64/firefox/defaults/pref/`
   - Copy `autoconfig/tabtail.cfg` to `/usr/lib64/firefox/`
3. **Native messaging manifest** (`~/.mozilla/native-messaging-hosts/io.github.seolcu.tabtail.json`):
   ```json
   {
     "name": "io.github.seolcu.tabtail",
     "description": "tabtail native messaging host",
     "path": "/path/to/tabtail-native-host.sh",
     "type": "stdio",
     "allowed_extensions": ["tabtail@seolcu.github.io"]
   }
   ```
   where `tabtail-native-host.sh` runs `exec node /path/to/tabtail/packages/daemon/dist/cli.js native-host`.
4. **Register with coding agents**:
   - **Claude Code**: `claude --mcp-config mcp.json` with `{"mcpServers":{"tabtail":{"command":"node","args":["/path/to/packages/daemon/dist/cli.js","mcp"]}}}`
   - **OpenCode**: `opencode mcp add tabtail -- node /path/to/packages/daemon/dist/cli.js mcp`
   - **Antigravity (`agy`)**: `agy mcp add tabtail node /path/to/packages/daemon/dist/cli.js mcp`
5. **Local relay (optional)**:
   ```bash
   TABTAIL_RELAY_DAEMON_SECRET=... TABTAIL_RELAY_ADMIN_SECRET=... \
     node packages/relay/dist/cli.js
   ```
   and start the daemon with `TABTAIL_RELAY_URL=ws://127.0.0.1:8787/ws/daemon TABTAIL_RELAY_DAEMON_SECRET=...`.

## License

[MIT](LICENSE)
