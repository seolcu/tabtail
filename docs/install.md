# Install & Host Changes Log (`t16g1` & `oci-edge`)

Every file added or modified outside this repository, plus any system packages installed, so the setup can be cleanly undone or scripted for the Fedora 45 clean reinstall.

## `t16g1` (workstation, Fedora 45)

### System packages installed
- None (Node.js 22 and Firefox 162 were already present).

### Files added
| Path | Mode | Purpose |
|---|---|---|
| `~/.local/bin/tabtail` | `0755` | Wrapper invoking `node /home/seolcu/프로젝트/tabtail/packages/daemon/dist/cli.js "$@"` |
| `~/.local/bin/tabtail-native-host` | `0755` | Wrapper invoking `node /home/seolcu/프로젝트/tabtail/packages/daemon/dist/cli.js native-host` |
| `~/.mozilla/native-messaging-hosts/io.github.seolcu.tabtail.json` | `0644` | Firefox native messaging host manifest for `tabtail@seolcu.github.io` |
| `/usr/lib64/firefox/defaults/pref/tabtail-autoconfig.js` | `0644` | Loads `tabtail.cfg` (`general.config.filename`) |
| `/usr/lib64/firefox/tabtail.cfg` | `0644` | On-demand `RemoteControlServers` (`defaultPref` only) + S7 `tabtail:*` tab-group liveness |
| `/usr/local/share/tabtail/tabtail@seolcu.github.io.xpi` | `0644` | AMO unlisted-signed WebExtension (`0.9.0`, signed via `web-ext sign`) |
| `/usr/lib64/firefox/distribution/policies.json` | `0644` | Firefox `ExtensionSettings` policy (`normal_installed`) pointing at the local signed `.xpi` |

### Existing files modified (additive only; Brave & Claude in Chrome untouched)
| Path | Change |
|---|---|
| `~/.claude.json` | Added `tabtail` stdio MCP server (`claude mcp add --scope user tabtail -- /home/seolcu/.local/bin/tabtail mcp`) |
| `~/.config/opencode/opencode.json` | Added `mcp.servers.tabtail` (`opencode mcp add --global tabtail -- /home/seolcu/.local/bin/tabtail mcp`) |
| `~/.gemini/antigravity-cli/mcp.json` (via `agy mcp add`) | Added `tabtail` stdio MCP server (`agy mcp add tabtail /home/seolcu/.local/bin/tabtail mcp`) |

### Firefox extension
- Signed as unlisted on AMO (`0.9.0`, `tabtail@seolcu.github.io`) via `web-ext sign` using credentials stored in Proton Pass (`Personal` / `tabtail AMO API key`), and installed via `/usr/lib64/firefox/distribution/policies.json`.

### Rollback (`t16g1`)
```bash
claude mcp remove --scope user tabtail
opencode mcp remove --global tabtail
agy mcp remove tabtail
rm -f ~/.local/bin/tabtail ~/.local/bin/tabtail-native-host ~/.mozilla/native-messaging-hosts/io.github.seolcu.tabtail.json
sudo rm -f /usr/lib64/firefox/defaults/pref/tabtail-autoconfig.js /usr/lib64/firefox/tabtail.cfg /usr/lib64/firefox/distribution/policies.json /usr/local/share/tabtail/tabtail@seolcu.github.io.xpi
```

---

## `oci-edge` (relay host, Ubuntu 24.04 arm64)

### System packages installed
- `nodejs` (`18.19.1+dfsg-6ubuntu5`, Ubuntu `noble/universe`, receives automatic `unattended-upgrades`)

### Files & units added
| Path | Mode / Owner | Purpose |
|---|---|---|
| `/opt/tabtail-relay/cli.js` | `0755 root:root` | Bundled `tabtail-relay` (`0.9.0-dev`) |
| `/opt/tabtail-relay/package.json` | `0644 root:root` | `{"type":"module"}` |
| `/etc/tabtail-relay/env` | `0640 root:tabtail-relay` | Relay host/port/URL + `TABTAIL_RELAY_DAEMON_SECRET` + `TABTAIL_RELAY_ADMIN_SECRET` (reference copy in Proton Pass `Personal` / `tabtail relay secrets`) |
| `/etc/systemd/system/tabtail-relay.service` | `0644 root:root` | Hardened systemd service running as `tabtail-relay` user |

### Firewall, proxy & monitoring
- `ufw`: allowed `8787/tcp` on `tailscale0` ONLY (`sudo ufw allow in on tailscale0 to any port 8787 proto tcp`). Port 8787 is not exposed publicly.
- `/etc/caddy/Caddyfile`: added `tabtail.seolcu.com` vhost (blocking `/ws/daemon` and `/healthz` with `404`, proxying to `127.0.0.1:8787`, no compression); validated with `caddy validate` and verified all existing `oci-edge` sites still return `200`.
- Uptime Kuma (`oci-ops`): added `Tabtail Relay Tailnet` (id 55) and `Tabtail Relay HTTPS` (id 56), both with `Discord Alerts` attached.
- `/home/seolcu/프로젝트/server`: updated `docs/inventory.yaml`, `docs/topology.md`, and `docs/services/tabtail-relay.md`.
