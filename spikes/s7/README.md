# Spike S7: Privileged channel vs zero-channel autoconfig

Compares the two options from [docs/design.md](../../docs/design.md) for bridging the gap between the unprivileged WebExtension and Firefox chrome-privileged operations (`docShellIsActive = true`, `RemoteControlServers.start()`):

- **Option A**: Autoconfig opens a user-only Unix domain socket (`nsIServerSocket.initWithFilename`, mode `0600`) that the `tabtail` daemon talks to over JSON-RPC.
- **Option B**: Zero IPC channel — autoconfig watches `gBrowser` tab-group and `TabSelect` events and keeps every tab inside a `tabtail:*` tab group active (`docShellIsActive = true`).

## Running

Uses a throwaway Firefox profile and a lightweight overlay of `/usr/lib64/firefox` (copying only the 521 KB `firefox` launcher and symlinking everything else) inside a nested `kwin_wayland --virtual` session. Never touches system files or the user's real Firefox profile.

```bash
node spikes/s7/run-spike.mjs
```
