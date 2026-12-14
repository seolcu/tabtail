import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import {
  MCP_TOOL_DEFINITIONS,
  VERSION,
  type DaemonRequest,
  type DaemonResponse,
  type McpToolName,
  type PermissionMode,
} from "@tabtail/shared";
import { defaultSocketPath } from "./daemon.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

function writeJsonRpc(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

class DaemonClient {
  private socket: Socket | null = null;
  private buf = "";
  private pending = new Map<string, (res: DaemonResponse) => void>();
  private readonly sockPath: string;

  constructor(sockPath: string) {
    this.sockPath = sockPath;
  }

  private async ensureConnected(): Promise<Socket> {
    if (this.socket && !this.socket.destroyed) return this.socket;

    const tryConnect = (): Promise<Socket> =>
      new Promise((resolve, reject) => {
        const s = createConnection(this.sockPath);
        s.once("connect", () => resolve(s));
        s.once("error", reject);
      });

    let sock: Socket | null = null;
    try {
      sock = await tryConnect();
    } catch {
      const cliEntry = process.argv[1];
      if (cliEntry) {
        const child = spawn(process.execPath, [cliEntry, "daemon"], {
          detached: true,
          stdio: "ignore",
          env: process.env,
        });
        child.unref();
      }
      for (let i = 0; i < 30; i++) {
        await delay(100);
        try {
          sock = await tryConnect();
          break;
        } catch {
          // retry
        }
      }
    }
    if (!sock) {
      throw new Error(`Unable to connect to tabtail daemon at ${this.sockPath}`);
    }

    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        try {
          const res = JSON.parse(line) as DaemonResponse;
          const cb = this.pending.get(res.id);
          if (cb) {
            this.pending.delete(res.id);
            cb(res);
          }
        } catch {
          // ignore malformed line
        }
      }
    });
    sock.on("close", () => {
      this.socket = null;
      for (const [id, cb] of this.pending.entries()) {
        cb({ id, ok: false, error: "Daemon connection closed" });
        this.pending.delete(id);
      }
    });

    this.socket = sock;
    return sock;
  }

  async call(req: DaemonRequest): Promise<DaemonResponse> {
    const sock = await this.ensureConnected();
    return new Promise((resolve) => {
      this.pending.set(req.id, resolve);
      sock.write(JSON.stringify(req) + "\n");
    });
  }
}

/**
 * Thin stdio MCP shim (`tabtail mcp`).
 * Each coding-agent conversation spawns one shim with a unique sessionId so
 * the daemon gives every conversation its own Firefox tab group.
 */
export async function runMcpShim(_args: string[]): Promise<void> {
  const sessionId = process.env.TABTAIL_SESSION_ID ?? randomUUID().slice(0, 8);
  const sockPath = process.env.TABTAIL_SOCKET ?? defaultSocketPath();
  const permissionMode = process.env.TABTAIL_PERMISSION_MODE as PermissionMode | undefined;
  const deviceId = process.env.TABTAIL_DEVICE_ID;
  const client = new DaemonClient(sockPath);

  let stdinBuf = "";
  process.stdin.setEncoding("utf8");

  const handleRequest = async (req: JsonRpcRequest): Promise<void> => {
    const id = req.id;
    // Notifications have no id and expect no reply.
    if (id === undefined || id === null) return;

    if (req.method === "initialize") {
      const requestedVersion =
        typeof req.params?.protocolVersion === "string"
          ? req.params.protocolVersion
          : "2024-11-05";
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "tabtail", version: VERSION },
        },
      });
      return;
    }

    if (req.method === "ping") {
      writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (req.method === "tools/list") {
      writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: { tools: MCP_TOOL_DEFINITIONS },
      });
      return;
    }

    if (req.method === "tools/call") {
      const name = String(req.params?.name ?? "") as McpToolName;
      const args = (req.params?.arguments as Record<string, unknown>) ?? {};
      const dReq: DaemonRequest = {
        id: randomUUID(),
        sessionId,
        clientKind: "coding",
        tool: name,
        args,
      };
      if (permissionMode) dReq.permissionMode = permissionMode;
      if (deviceId) dReq.deviceId = deviceId;

      try {
        const res = await client.call(dReq);
        if (!res.ok) {
          writeJsonRpc({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: res.error ?? "Unknown daemon error" }],
              isError: true,
            },
          });
          return;
        }
        writeJsonRpc({
          jsonrpc: "2.0",
          id,
          result: res.result ?? { content: [{ type: "text", text: "OK" }] },
        });
      } catch (err) {
        writeJsonRpc({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: String(err) }],
            isError: true,
          },
        });
      }
      return;
    }

    writeJsonRpc({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    });
  };

  process.stdin.on("data", (chunk: string) => {
    stdinBuf += chunk;
    let nl: number;
    while ((nl = stdinBuf.indexOf("\n")) !== -1) {
      const line = stdinBuf.slice(0, nl).trim();
      stdinBuf = stdinBuf.slice(nl + 1);
      if (!line) continue;
      try {
        const req = JSON.parse(line) as JsonRpcRequest;
        void handleRequest(req);
      } catch {
        // ignore invalid JSON line
      }
    }
  });

  await new Promise<void>((resolve) => {
    process.stdin.once("end", () => resolve());
  });
}
