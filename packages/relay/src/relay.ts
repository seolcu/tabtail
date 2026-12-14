import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  MCP_TOOL_DEFINITIONS,
  VERSION,
  type ConnectedBrowserInfo,
  type DaemonRequest,
  type DaemonResponse,
  type McpToolName,
} from "@tabtail/shared";
import { upgradeWebSocket, type WsConnection } from "./ws-server.js";

export interface RelayOptions {
  host?: string;
  port?: number;
  publicBaseUrl?: string;
  /** Shared secret required for workstation daemons connecting to /ws/daemon. */
  daemonSecret: string;
  /** Admin approval token required on POST /oauth/approve (prevents open OAuth approvals). */
  adminSecret: string;
}

interface OAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

interface AuthCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  expiresAt: number;
}

interface TokenRecord {
  accessToken: string;
  clientId: string;
  expiresAt: number;
}

interface DaemonTunnel {
  id: string;
  ws: WsConnection;
  browsers: ConnectedBrowserInfo[];
  pending: Map<
    string,
    {
      resolve: (res: DaemonResponse) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Remote MCP relay for web chats (claude.ai, ChatGPT, Gemini):
 * - OAuth 2.1 + PKCE (S256) + Dynamic Client Registration
 * - Streamable HTTP MCP endpoint (/mcp)
 * - Outbound WebSocket tunnel (/ws/daemon) from workstation `tabtail daemon`
 * - Security invariant: returns 503 whenever web chat access is turned off in Firefox
 */
export class TabtailRelay {
  private readonly host: string;
  private readonly port: number;
  private publicBaseUrl: string;
  private readonly daemonSecret: string;
  private readonly adminSecret: string;

  private server: Server | null = null;
  private readonly daemons = new Map<string, DaemonTunnel>();
  private readonly clients = new Map<string, OAuthClient>();
  private readonly authCodes = new Map<string, AuthCodeRecord>();
  private readonly tokens = new Map<string, TokenRecord>();

  constructor(opts: RelayOptions) {
    this.host = opts.host ?? "127.0.0.1";
    this.port = opts.port ?? 8787;
    this.publicBaseUrl = opts.publicBaseUrl ?? `http://${this.host}:${this.port}`;
    this.daemonSecret = opts.daemonSecret;
    this.adminSecret = opts.adminSecret;
  }

  get addressUrl(): string {
    return this.publicBaseUrl;
  }

  async start(): Promise<{ port: number; url: string }> {
    const server = createServer((req, res) => {
      void this.handleHttp(req, res).catch((err) => {
        sendJson(res, 500, { error: String(err) });
      });
    });

    server.on("upgrade", (req, socket, head) => {
      const url = new URL(req.url ?? "/", this.publicBaseUrl);
      if (url.pathname !== "/ws/daemon") {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      const auth = String(req.headers.authorization ?? "");
      const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
      if (!token || !safeEqual(token, this.daemonSecret)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      const ws = upgradeWebSocket(req, socket, head);
      if (ws) this.attachDaemon(ws);
    });

    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(this.port, this.host, () => resolveListen());
    });

    this.server = server;
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : this.port;
    if (this.port === 0) {
      this.publicBaseUrl = `http://${this.host}:${actualPort}`;
    }
    return { port: actualPort, url: this.publicBaseUrl };
  }

  stop(): void {
    for (const d of this.daemons.values()) {
      d.ws.close();
    }
    this.daemons.clear();
    this.server?.close();
    this.server = null;
  }

  private attachDaemon(ws: WsConnection): void {
    const id = randomUUID();
    const tunnel: DaemonTunnel = {
      id,
      ws,
      browsers: [],
      pending: new Map(),
    };
    this.daemons.set(id, tunnel);

    ws.onMessage((raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        return;
      }
      if (msg.type === "register" || msg.type === "browsersUpdated") {
        tunnel.browsers = Array.isArray(msg.browsers)
          ? (msg.browsers as ConnectedBrowserInfo[])
          : [];
        return;
      }
      if (msg.type === "response" && typeof msg.id === "string") {
        const p = tunnel.pending.get(msg.id);
        if (!p) return;
        tunnel.pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve(msg.response as DaemonResponse);
      }
    });

    ws.onClose(() => {
      this.daemons.delete(id);
      for (const p of tunnel.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error("Workstation daemon disconnected"));
      }
      tunnel.pending.clear();
    });
  }

  private pickOnlineWebChatTunnel(deviceId?: string): DaemonTunnel | null {
    for (const d of this.daemons.values()) {
      const matching = deviceId
        ? d.browsers.find((b) => b.deviceId === deviceId && b.webChatEnabled)
        : d.browsers.find((b) => b.webChatEnabled);
      if (matching) return d;
    }
    return null;
  }

  private forwardToDaemon(tunnel: DaemonTunnel, req: DaemonRequest): Promise<DaemonResponse> {
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        tunnel.pending.delete(req.id);
        rejectCall(new Error("Timed out waiting for workstation daemon"));
      }, 30_000);
      tunnel.pending.set(req.id, { resolve: resolveCall, reject: rejectCall, timer });
      tunnel.ws.send(JSON.stringify({ type: "request", id: req.id, request: req }));
    });
  }

  private verifyBearer(req: IncomingMessage): TokenRecord | null {
    const auth = String(req.headers.authorization ?? "");
    if (!auth.startsWith("Bearer ")) return null;
    const tok = auth.slice(7);
    const rec = this.tokens.get(tok);
    if (!rec || rec.expiresAt < Date.now()) return null;
    return rec;
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", this.publicBaseUrl);
    const path = url.pathname;

    // Health check (for Uptime Kuma)
    if (req.method === "GET" && path === "/healthz") {
      const webChatEnabled = this.pickOnlineWebChatTunnel() !== null;
      sendJson(res, 200, {
        ok: true,
        version: VERSION,
        daemons: this.daemons.size,
        webChatEnabled,
      });
      return;
    }

    // OAuth 2.1 Protected Resource Metadata (RFC 9728)
    if (req.method === "GET" && path === "/.well-known/oauth-protected-resource") {
      sendJson(res, 200, {
        resource: `${this.publicBaseUrl}/mcp`,
        authorization_servers: [this.publicBaseUrl],
        bearer_methods_supported: ["header"],
      });
      return;
    }

    // OAuth 2.1 Authorization Server Metadata (RFC 8414)
    if (req.method === "GET" && path === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer: this.publicBaseUrl,
        authorization_endpoint: `${this.publicBaseUrl}/oauth/authorize`,
        token_endpoint: `${this.publicBaseUrl}/oauth/token`,
        registration_endpoint: `${this.publicBaseUrl}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
      return;
    }

    // Dynamic Client Registration (RFC 7591)
    if (req.method === "POST" && path === "/oauth/register") {
      const body = JSON.parse((await readBody(req)) || "{}") as {
        client_name?: string;
        redirect_uris?: string[];
      };
      const clientId = `tt_client_${randomBytes(8).toString("hex")}`;
      const client: OAuthClient = {
        clientId,
        clientName: String(body.client_name ?? "Web Chat Client"),
        redirectUris: Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [],
      };
      this.clients.set(clientId, client);
      sendJson(res, 201, {
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uris: client.redirectUris,
        token_endpoint_auth_method: "none",
      });
      return;
    }

    // Authorization endpoint (renders approval form requiring adminSecret)
    if (req.method === "GET" && path === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const state = url.searchParams.get("state") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const client = this.clients.get(clientId);
      if (!client) {
        sendJson(res, 400, { error: "invalid_client" });
        return;
      }
      const html = `<!doctype html><html><body>
        <h1>Approve tabtail connector</h1>
        <p>Client: <strong>${client.clientName}</strong> (${clientId})</p>
        <form method="POST" action="/oauth/approve">
          <input type="hidden" name="client_id" value="${clientId}" />
          <input type="hidden" name="redirect_uri" value="${redirectUri}" />
          <input type="hidden" name="state" value="${state}" />
          <input type="hidden" name="code_challenge" value="${codeChallenge}" />
          <label>Relay approval passphrase: <input type="password" name="admin_secret" required /></label>
          <button type="submit">Approve</button>
        </form>
      </body></html>`;
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // Approval submission -> issues authorization code
    if (req.method === "POST" && path === "/oauth/approve") {
      const raw = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      const params = isJson
        ? (JSON.parse(raw) as Record<string, string>)
        : Object.fromEntries(new URLSearchParams(raw).entries());

      if (!params.admin_secret || !safeEqual(params.admin_secret, this.adminSecret)) {
        sendJson(res, 403, { error: "access_denied" });
        return;
      }
      const client = this.clients.get(params.client_id ?? "");
      if (!client || !params.code_challenge) {
        sendJson(res, 400, { error: "invalid_request" });
        return;
      }
      const code = randomBytes(24).toString("base64url");
      this.authCodes.set(code, {
        code,
        clientId: client.clientId,
        redirectUri: params.redirect_uri ?? "",
        codeChallenge: params.code_challenge,
        expiresAt: Date.now() + 5 * 60 * 1000,
      });

      if (isJson) {
        sendJson(res, 200, { code, state: params.state ?? "" });
        return;
      }
      const redir = new URL(params.redirect_uri ?? "");
      redir.searchParams.set("code", code);
      if (params.state) redir.searchParams.set("state", params.state);
      res.writeHead(302, { location: redir.toString() });
      res.end();
      return;
    }

    // Token endpoint (verifies PKCE S256)
    if (req.method === "POST" && path === "/oauth/token") {
      const raw = await readBody(req);
      const isJson = (req.headers["content-type"] ?? "").includes("application/json");
      const params = isJson
        ? (JSON.parse(raw) as Record<string, string>)
        : Object.fromEntries(new URLSearchParams(raw).entries());

      const rec = this.authCodes.get(params.code ?? "");
      if (!rec || rec.expiresAt < Date.now()) {
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      this.authCodes.delete(rec.code);

      const expectedChallenge = createHash("sha256")
        .update(params.code_verifier ?? "")
        .digest("base64url");
      if (!safeEqual(expectedChallenge, rec.codeChallenge)) {
        sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
        return;
      }

      const accessToken = randomBytes(32).toString("base64url");
      this.tokens.set(accessToken, {
        accessToken,
        clientId: rec.clientId,
        expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      });
      sendJson(res, 200, {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: 86400,
      });
      return;
    }

    // Streamable HTTP MCP endpoint
    if (path === "/mcp") {
      const token = this.verifyBearer(req);
      if (!token) {
        sendJson(
          res,
          401,
          { error: "unauthorized" },
          {
            "www-authenticate": `Bearer resource_metadata="${this.publicBaseUrl}/.well-known/oauth-protected-resource"`,
          },
        );
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (req.method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      const rpc = JSON.parse((await readBody(req)) || "{}") as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };

      const sessionId =
        String(req.headers["mcp-session-id"] ?? "") || `web-${token.clientId.slice(-8)}`;
      const deviceId =
        typeof req.headers["x-tabtail-device-id"] === "string"
          ? req.headers["x-tabtail-device-id"]
          : undefined;

      if (rpc.id === undefined || rpc.id === null) {
        res.writeHead(202);
        res.end();
        return;
      }

      if (rpc.method === "initialize") {
        const proto =
          typeof rpc.params?.protocolVersion === "string"
            ? rpc.params.protocolVersion
            : "2024-11-05";
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: proto,
              capabilities: { tools: {} },
              serverInfo: { name: "tabtail-relay", version: VERSION },
            },
          },
          { "mcp-session-id": sessionId },
        );
        return;
      }

      if (rpc.method === "ping") {
        sendJson(res, 200, { jsonrpc: "2.0", id: rpc.id, result: {} });
        return;
      }

      if (rpc.method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { tools: MCP_TOOL_DEFINITIONS },
        });
        return;
      }

      if (rpc.method === "tools/call") {
        // Security invariant (B1): while web chat access is off, relay answers 503.
        const tunnel = this.pickOnlineWebChatTunnel(deviceId);
        if (!tunnel) {
          sendJson(res, 503, {
            error: "web_chat_disabled",
            message:
              "Web chat browser access is currently off (or no workstation Firefox is online). Turn it on from the tabtail toolbar popup in Firefox.",
          });
          return;
        }

        const dReq: DaemonRequest = {
          id: randomUUID(),
          sessionId,
          clientKind: "web",
          permissionMode: "ask",
          tool: String(rpc.params?.name ?? "") as McpToolName,
          args: (rpc.params?.arguments as Record<string, unknown>) ?? {},
          ...(deviceId ? { deviceId } : {}),
        };
        const dRes = await this.forwardToDaemon(tunnel, dReq);
        if (!dRes.ok) {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              content: [{ type: "text", text: dRes.error ?? "Daemon error" }],
              isError: true,
            },
          });
          return;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: dRes.result ?? { content: [{ type: "text", text: "OK" }] },
        });
        return;
      }

      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpc.id,
        error: { code: -32601, message: `Method not found: ${String(rpc.method)}` },
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }
}
