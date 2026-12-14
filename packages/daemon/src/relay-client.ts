import type { ConnectedBrowserInfo, DaemonRequest, DaemonResponse } from "@tabtail/shared";

export interface RelayClientHooks {
  getBrowsers: () => ConnectedBrowserInfo[];
  dispatch: (req: DaemonRequest) => Promise<DaemonResponse>;
}

/**
 * Outbound WebSocket tunnel client running inside `tabtail daemon`.
 * Connects out to `tabtail-relay` (over Tailscale / HTTPS WSS) so the
 * workstation never accepts inbound traffic.
 */
export class RelayClient {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectMs = 1000;
  private readonly url: string;
  private readonly secret: string;
  private readonly hooks: RelayClientHooks;

  constructor(url: string, secret: string, hooks: RelayClientHooks) {
    this.url = url;
    this.secret = secret;
    this.hooks = hooks;
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
    this.ws = null;
  }

  notifyBrowsersUpdated(): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(
        JSON.stringify({
          type: "browsersUpdated",
          browsers: this.hooks.getBrowsers(),
        }),
      );
    }
  }

  private connect(): void {
    if (this.stopped) return;
    // Node 22 WebSocket supports custom headers via the undici init option.
    const ws = new (WebSocket as unknown as new (
      url: string,
      opts?: { headers?: Record<string, string> },
    ) => WebSocket)(this.url, {
      headers: { Authorization: `Bearer ${this.secret}` },
    });

    ws.addEventListener("open", () => {
      this.ws = ws;
      this.reconnectMs = 1000;
      ws.send(
        JSON.stringify({
          type: "register",
          browsers: this.hooks.getBrowsers(),
        }),
      );
    });

    ws.addEventListener("message", (ev) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "request" && typeof msg.id === "string" && msg.request) {
        const id = msg.id;
        const req = {
          ...(msg.request as DaemonRequest),
          // Always enforce web client kind for relayed requests.
          clientKind: "web" as const,
        };
        void this.hooks.dispatch(req).then((response) => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "response", id, response }));
          }
        });
      }
    });

    const scheduleReconnect = (): void => {
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      const wait = this.reconnectMs;
      this.reconnectMs = Math.min(15_000, this.reconnectMs * 2);
      setTimeout(() => this.connect(), wait);
    };

    ws.addEventListener("close", scheduleReconnect);
    ws.addEventListener("error", () => {
      try {
        ws.close();
      } catch {}
    });
  }
}
