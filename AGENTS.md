# tabtail — Agent Operating Guide

`tabtail` is a TypeScript Firefox agent browser targeting Firefox release (Fedora 45 ships Firefox 162). [docs/design.md](docs/design.md) is the canonical design document; keep it updated as spikes, decisions, and behaviour are verified.

## Repository layout

| Path | Role |
|---|---|
| `docs/design.md` | Canonical design, parity table, security model, spike results, milestones |
| `packages/shared/` | Shared IPC protocol types, constants, and the 20 MCP tool names |
| `packages/daemon/` | `tabtail` CLI: `tabtail daemon` (per-user multiplexer + BiDi client), `tabtail mcp` (thin stdio MCP shim), `tabtail native-host` (Firefox native messaging bridge) |
| `packages/extension/` | Firefox MV3 WebExtension (`tabtail@seolcu.github.io`): tabs, tab groups, content scripts, permission UI |
| `autoconfig/` | Minimal Firefox autoconfig for on-demand `RemoteControlServers` and background-tab liveness |
| `spikes/` | Self-contained technical spikes (e.g. `spikes/s7/`) |

## Hard rules

- **Clean room.** Mirror Claude in Chrome's *public* MCP tool names and parameters (see the appendix in `docs/design.md`). Never extract, read, or copy code from the Chrome extension. Write all descriptions and implementations from scratch.
- **Never touch the owner's real Firefox or Brave profiles.** Always test in throwaway profiles (e.g. under a scratch directory) inside a nested `kwin_wayland --virtual` session when testing rendering or Wayland behaviour.
- **Never kill or restart the user's Firefox.** When cleaning up test processes, track and kill by exact PID (`cmd & echo $! > pidfile; kill "$(cat pidfile)"`), never `pkill -f` with a pattern that could match your own shell or the user's browser.
- **Security invariants.**
  - `file_upload` must refuse credential/config paths (`~/.ssh`, `~/.gnupg`, `~/.aws`, etc.) and enforce the 10 MB per-call cap.
  - Dialogs (`alert`/`confirm`/`prompt`) are reported, never auto-answered.
  - WebDriver BiDi binds localhost only, runs only while in use, keeps `navigator.webdriver === false`, and never hides Firefox's remote-control cue.
  - Autoconfig uses `defaultPref` only (never `pref`), so nothing is persisted into `prefs.js`.
  - Never force-push or rewrite `main` history; keep all v1 tags and releases intact.
- **No system package installs without asking.** Keep dependencies minimal and TypeScript strict.

## Commands

```bash
npm run typecheck   # tsc --noEmit across all workspaces
npm run build       # esbuild bundles for daemon CLI + extension
npm test            # node --test unit tests
```

## Versioning

- Current dev version: `0.8.0-dev` in `package.json` (`0.8.0pre0` in `packages/extension/manifest.json` to satisfy Firefox's manifest version syntax).
- Do not create git tags or GitHub releases unless explicitly asked.
