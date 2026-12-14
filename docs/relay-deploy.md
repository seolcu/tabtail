# Relay Deployment Plan (`oci-edge`)

> **Status: not deployed.** This document is the deployment plan for `packages/relay/` (`tabtail-relay`). No changes have been made on `oci-edge`, DNS, or firewalls.

## Architecture & network boundaries

```
claude.ai / ChatGPT / Gemini ──HTTPS (public)──▶ Caddy on oci-edge ──▶ tabtail-relay (127.0.0.1:8787)
                                                                              ▲
workstation tabtail daemon ────────── outbound WSS (Tailscale only) ──────────┘
```

- **Public endpoints** (via Caddy TLS on a dedicated subdomain, e.g. `tabtail.<domain>`):
  - `GET /.well-known/oauth-protected-resource`
  - `GET /.well-known/oauth-authorization-server`
  - `POST /oauth/register`
  - `GET /oauth/authorize` & `POST /oauth/approve`
  - `POST /oauth/token`
  - `POST /mcp` & `DELETE /mcp`
- **Tailnet-only endpoints** (never exposed on the public Caddy vhost; reachable only over Tailscale):
  - `GET /ws/daemon` (outbound WebSocket tunnel from workstation `tabtail daemon`, authenticated with `TABTAIL_RELAY_DAEMON_SECRET`)
  - `GET /healthz` (Uptime Kuma health probe)

## Secrets (store in Proton Pass, never in git)

- `TABTAIL_RELAY_DAEMON_SECRET`: 32+ byte random secret shared between `oci-edge` (`tabtail-relay`) and each workstation (`tabtail daemon`).
- `TABTAIL_RELAY_ADMIN_SECRET`: passphrase required on `POST /oauth/approve` before issuing any OAuth authorization code to a new web-chat connector.

Store on `oci-edge` in `/etc/tabtail-relay/env` (`chmod 0600`, owned by `tabtail-relay`):

```env
TABTAIL_RELAY_HOST=127.0.0.1
TABTAIL_RELAY_PORT=8787
TABTAIL_RELAY_PUBLIC_URL=https://tabtail.<domain>
TABTAIL_RELAY_DAEMON_SECRET=<from-proton-pass>
TABTAIL_RELAY_ADMIN_SECRET=<from-proton-pass>
```

## Systemd unit (`/etc/systemd/system/tabtail-relay.service`)

```ini
[Unit]
Description=tabtail remote MCP relay
After=network-online.target tailscaled.service

[Service]
Type=simple
User=tabtail-relay
EnvironmentFile=/etc/tabtail-relay/env
ExecStart=/usr/bin/node /opt/tabtail/packages/relay/dist/cli.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true

[Install]
WantedBy=multi-user.target
```

## Caddy vhost sketch

```caddyfile
tabtail.<domain> {
    @blocked path /ws/daemon /healthz
    respond @blocked 404
    reverse_proxy 127.0.0.1:8787
}
```

Workstations connect to `ws://<oci-edge-tailscale-ip>:8787/ws/daemon` (or over Tailscale HTTPS if `tailscale serve` is used for the tailnet listener).

## Monitoring & updates (`server` lab checklist)

- Add `tabtail-relay` to `inventory.yaml` on `oci-edge`.
- Add an Uptime Kuma HTTP monitor checking `http://127.0.0.1:8787/healthz` (expects `200` and `"ok":true`).
- Wire `tabtail-relay` into the existing unattended update / restart workflow.

## Spike S4 verification checklist (after owner approves deploy)

1. Connect a workstation daemon to `oci-edge` with Firefox web chat toggle **off** -> confirm `POST /mcp` returns `503`.
2. Toggle web chat **on** in Firefox -> add the connector to:
   - `claude.ai` (Settings -> Connectors -> Add custom connector)
   - `chatgpt.com` (Developer mode MCP connector; verify whether write tools are allowed on the current plan)
   - `gemini.google.com` (Settings -> Connected apps, if available in Korea)
3. Verify OAuth approval flow, round-trip latency, and per-site permission prompt in Firefox (`ask` mode).
