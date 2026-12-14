import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  VERSION,
  type ClientKind,
  type ConnectedBrowserInfo,
  type DaemonRequest,
  type DaemonResponse,
  type ExtensionMessage,
  type McpContentBlock,
  type McpToolName,
  type McpToolResult,
  type PermissionDecision,
  type PermissionMode,
  type TabSummary,
} from "@tabtail/shared";
import { BidiClient } from "./bidi.js";
import { encodeGif, type GifFrame } from "./gif.js";
import { RelayClient } from "./relay-client.js";
import { AuditLogger, PermissionManager, validateUploadPaths } from "./security.js";

export function defaultRuntimeDir(): string {
  const base = process.env.XDG_RUNTIME_DIR ?? `/tmp/tabtail-${process.getuid?.() ?? 0}`;
  return join(base, "tabtail");
}

export function defaultSocketPath(): string {
  return join(defaultRuntimeDir(), "daemon.sock");
}

export function defaultNativeSocketPath(): string {
  return join(defaultRuntimeDir(), "native.sock");
}

interface ExtensionConnection {
  info: ConnectedBrowserInfo;
  socket: Socket;
  pending: Map<
    string,
    {
      resolve: (payload: unknown) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >;
}

interface StoredScreenshot {
  id: string;
  data: string;
  mimeType: string;
  createdAt: number;
}

interface RecordedGifEvent {
  data: string;
  mimeType: string;
  ts: number;
  label?: string;
  click?: [number, number];
  drag?: [number, number, number, number];
}

interface SessionState {
  sessionId: string;
  selectedDeviceId?: string;
  groupTitle: string;
}

function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function formatTabContext(tabs: readonly TabSummary[], activeTabId?: number): string {
  if (tabs.length === 0) {
    return "\n\nTab Context:\n(no tabs in this session's group)";
  }
  const lines = tabs.map((t) => {
    const marker = t.tabId === activeTabId ? " [current]" : "";
    return `- tabId ${t.tabId}${marker}: ${t.title || "(untitled)"} (${t.url || "about:blank"})`;
  });
  return `\n\nTab Context:\n${lines.join("\n")}`;
}

export class TabtailDaemon {
  private readonly socketPath: string;
  private readonly nativeSocketPath: string;
  private readonly bidi: BidiClient;
  private readonly permissions = new PermissionManager();
  private readonly audit = new AuditLogger();

  private readonly browsers = new Map<string, ExtensionConnection>();
  private readonly sessions = new Map<string, SessionState>();
  private readonly tabToBidiContext = new Map<number, string>();
  private readonly screenshots = new Map<string, StoredScreenshot>();
  private readonly gifRecordings = new Map<
    string,
    { active: boolean; frames: RecordedGifEvent[] }
  >();
  private nextScreenshotId = 1;

  private clientServer: Server | null = null;
  private nativeServer: Server | null = null;
  private relayClient: RelayClient | null = null;
  private switchWaiters: Array<(deviceId: string) => void> = [];

  constructor(opts?: {
    socketPath?: string;
    nativeSocketPath?: string;
    bidiUrl?: string;
    activeDir?: string;
    relayUrl?: string;
    relaySecret?: string;
  }) {
    this.socketPath = opts?.socketPath ?? process.env.TABTAIL_SOCKET ?? defaultSocketPath();
    this.nativeSocketPath =
      opts?.nativeSocketPath ?? process.env.TABTAIL_NATIVE_SOCKET ?? defaultNativeSocketPath();
    this.bidi = new BidiClient(opts?.bidiUrl, opts?.activeDir);

    const relayUrl = opts?.relayUrl ?? process.env.TABTAIL_RELAY_URL;
    const relaySecret = opts?.relaySecret ?? process.env.TABTAIL_RELAY_DAEMON_SECRET;
    if (relayUrl && relaySecret) {
      this.relayClient = new RelayClient(relayUrl, relaySecret, {
        getBrowsers: () => this.getConnectedBrowsers(),
        dispatch: (req) => this.dispatchRequest(req),
      });
    }
  }

  async start(): Promise<void> {
    mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(this.nativeSocketPath), { recursive: true, mode: 0o700 });
    rmSync(this.socketPath, { force: true });
    rmSync(this.nativeSocketPath, { force: true });

    this.nativeServer = createServer((socket) => this.handleNativeSocket(socket));
    this.clientServer = createServer((socket) => this.handleClientSocket(socket));

    await Promise.all([
      new Promise<void>((resolveListen, rejectListen) => {
        this.nativeServer!.once("error", rejectListen);
        this.nativeServer!.listen(this.nativeSocketPath, () => {
          try {
            chmodSync(this.nativeSocketPath, 0o600);
          } catch {}
          resolveListen();
        });
      }),
      new Promise<void>((resolveListen, rejectListen) => {
        this.clientServer!.once("error", rejectListen);
        this.clientServer!.listen(this.socketPath, () => {
          try {
            chmodSync(this.socketPath, 0o600);
          } catch {}
          resolveListen();
        });
      }),
    ]);

    this.relayClient?.start();
    process.stderr.write(
      `tabtail daemon ${VERSION} listening on ${this.socketPath} (native: ${this.nativeSocketPath})\n`,
    );
  }

  stop(): void {
    this.relayClient?.stop();
    this.bidi.close();
    this.clientServer?.close();
    this.nativeServer?.close();
    rmSync(this.socketPath, { force: true });
    rmSync(this.nativeSocketPath, { force: true });
  }

  getConnectedBrowsers(): ConnectedBrowserInfo[] {
    return Array.from(this.browsers.values()).map((b) => ({ ...b.info }));
  }

  isWebChatEnabled(deviceId?: string): boolean {
    if (deviceId) {
      return this.browsers.get(deviceId)?.info.webChatEnabled ?? false;
    }
    for (const b of this.browsers.values()) {
      if (b.info.webChatEnabled) return true;
    }
    return false;
  }

  private handleNativeSocket(socket: Socket): void {
    let conn: ExtensionConnection | null = null;
    let buf = "";
    socket.setEncoding("utf8");

    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: ExtensionMessage;
        try {
          msg = JSON.parse(line) as ExtensionMessage;
        } catch {
          continue;
        }

        if (msg.type === "hello") {
          const payload = (msg.payload as Record<string, unknown>) ?? {};
          const deviceId =
            typeof payload.deviceId === "string" && payload.deviceId
              ? payload.deviceId
              : `ff-${hostname()}-${randomUUID().slice(0, 6)}`;
          conn = {
            info: {
              deviceId,
              name:
                typeof payload.name === "string"
                  ? payload.name
                  : `Firefox on ${hostname()}`,
              extensionVersion:
                typeof payload.version === "string" ? payload.version : "unknown",
              connectedAt: Date.now(),
              webChatEnabled: Boolean(payload.webChatEnabled),
            },
            socket,
            pending: new Map(),
          };
          this.browsers.set(deviceId, conn);
          this.relayClient?.notifyBrowsersUpdated();
          // Warm BiDi in the background so log/network/dialog events are captured from the first navigate.
          void this.bidi.ensureConnected(4000).catch(() => {});
          this.sendToExtension(conn, {
            id: msg.id,
            type: "response",
            ok: true,
            payload: { deviceId, daemonVersion: VERSION },
          });
          continue;
        }

        if (msg.type === "event" && conn) {
          const payload = (msg.payload as Record<string, unknown>) ?? {};
          if (msg.action === "webChatToggled") {
            conn.info.webChatEnabled = Boolean(payload.enabled);
            this.relayClient?.notifyBrowsersUpdated();
          } else if (msg.action === "switchBrowserAccepted") {
            const devId = conn.info.deviceId;
            const waiters = this.switchWaiters.splice(0);
            for (const w of waiters) w(devId);
          }
          continue;
        }

        if (msg.type === "response" && conn) {
          const p = conn.pending.get(msg.id);
          if (!p) continue;
          conn.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) {
            p.resolve(msg.payload);
          } else {
            p.reject(new Error(msg.error ?? "Extension command failed"));
          }
        }
      }
    });

    const cleanup = (): void => {
      if (conn) {
        this.browsers.delete(conn.info.deviceId);
        this.relayClient?.notifyBrowsersUpdated();
        for (const p of conn.pending.values()) {
          clearTimeout(p.timer);
          p.reject(new Error("Firefox extension disconnected"));
        }
        conn.pending.clear();
      }
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private sendToExtension(conn: ExtensionConnection, msg: ExtensionMessage): void {
    if (!conn.socket.destroyed) {
      conn.socket.write(JSON.stringify(msg) + "\n");
    }
  }

  private callExtension<T = Record<string, unknown>>(
    conn: ExtensionConnection,
    action: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<T> {
    const id = randomUUID();
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id);
        rejectCall(new Error(`Extension timeout for action "${action}"`));
      }, timeoutMs);
      conn.pending.set(id, {
        resolve: (val) => resolveCall(val as T),
        reject: rejectCall,
        timer,
      });
      this.sendToExtension(conn, { id, type: "request", action, payload });
    });
  }

  private handleClientSocket(socket: Socket): void {
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        void this.processClientLine(socket, line);
      }
    });
    socket.on("error", () => {});
  }

  private async processClientLine(socket: Socket, line: string): Promise<void> {
    let req: DaemonRequest;
    try {
      req = JSON.parse(line) as DaemonRequest;
    } catch {
      return;
    }

    const res = await this.dispatchRequest(req);
    if (!socket.destroyed) {
      socket.write(JSON.stringify(res) + "\n");
    }
  }

  private getOrCreateSession(sessionId: string): SessionState {
    let s = this.sessions.get(sessionId);
    if (!s) {
      s = {
        sessionId,
        groupTitle: `tabtail:${sessionId.slice(0, 8)}`,
      };
      this.sessions.set(sessionId, s);
    }
    return s;
  }

  private pickBrowser(session: SessionState, requestedDeviceId?: string): ExtensionConnection {
    const targetId = requestedDeviceId ?? session.selectedDeviceId;
    if (targetId) {
      const hit = this.browsers.get(targetId);
      if (hit) return hit;
      throw new Error(`Browser device "${targetId}" is not connected.`);
    }
    const first = this.browsers.values().next().value as ExtensionConnection | undefined;
    if (!first) {
      throw new Error(
        "No Firefox browser with the tabtail extension is connected. Open Firefox with tabtail installed.",
      );
    }
    return first;
  }

  private async resolveBidiContext(
    conn: ExtensionConnection,
    tabId: number,
  ): Promise<string> {
    await this.bidi.ensureConnected();
    const contexts = await this.bidi.getContexts();
    const cached = this.tabToBidiContext.get(tabId);
    if (cached && contexts.some((c) => c.context === cached)) {
      return cached;
    }

    const tabInfo = await this.callExtension<{ tab: TabSummary }>(conn, "getTab", { tabId });
    const exactMatches = contexts.filter((c) => c.url === tabInfo.tab.url);
    if (exactMatches.length === 1) {
      const ctx = exactMatches[0]!.context;
      this.tabToBidiContext.set(tabId, ctx);
      return ctx;
    }

    // Disambiguate when multiple tabs share the same URL by stamping a nonce via content script.
    const nonce = `tt_${randomUUID().slice(0, 8)}`;
    try {
      await this.callExtension(conn, "stampTabNonce", { tabId, nonce });
      for (const c of contexts) {
        const evalRes = await this.bidi.evaluate(
          c.context,
          "document.documentElement?.dataset?.tabtailNonce ?? ''",
        );
        if (evalRes.ok && evalRes.value === nonce) {
          this.tabToBidiContext.set(tabId, c.context);
          return c.context;
        }
      }
    } catch {
      // Fall back to first matching URL or first context if restricted URL (e.g. about:blank).
    }

    const fallback = exactMatches[0]?.context ?? contexts[0]?.context;
    if (!fallback) {
      throw new Error(`No BiDi browsing context found for tab ${tabId}`);
    }
    this.tabToBidiContext.set(tabId, fallback);
    return fallback;
  }

  private async enforcePermission(
    conn: ExtensionConnection,
    sessionId: string,
    clientKind: ClientKind,
    mode: PermissionMode,
    tool: McpToolName,
    domain: string,
    summary?: string,
  ): Promise<void> {
    if (this.permissions.isAllowed(sessionId, mode, domain)) return;
    if (mode === "allowlist") {
      throw new Error(`Domain "${domain}" is not in the tabtail allowlist.`);
    }
    // Ask mode: request user approval in Firefox extension popup.
    const res = await this.callExtension<{ decision: PermissionDecision }>(
      conn,
      "requestPermission",
      {
        sessionId,
        clientKind,
        tool,
        domain,
        summary: summary ?? `${tool} on ${domain}`,
      },
      120_000,
    );
    const allowed = this.permissions.recordDecision(sessionId, domain, res.decision);
    if (!allowed) {
      throw new Error(`Permission denied by user for ${tool} on ${domain}.`);
    }
  }

  private storeScreenshot(data: string, mimeType: string): string {
    const id = `ss_${this.nextScreenshotId++}`;
    this.screenshots.set(id, { id, data, mimeType, createdAt: Date.now() });
    if (this.screenshots.size > 50) {
      const oldest = this.screenshots.keys().next().value;
      if (oldest) this.screenshots.delete(oldest);
    }
    return id;
  }

  private async maybeRecordGifFrame(
    groupKey: string,
    context: string,
    meta: { label?: string; click?: [number, number]; drag?: [number, number, number, number] },
  ): Promise<void> {
    const rec = this.gifRecordings.get(groupKey);
    if (!rec?.active) return;
    try {
      const shot = await this.bidi.captureScreenshot(context, { format: "jpeg", quality: 0.7 });
      const ev: RecordedGifEvent = {
        data: shot.data,
        mimeType: shot.mimeType,
        ts: Date.now(),
      };
      if (meta.label !== undefined) ev.label = meta.label;
      if (meta.click !== undefined) ev.click = meta.click;
      if (meta.drag !== undefined) ev.drag = meta.drag;
      rec.frames.push(ev);
    } catch {
      // Best-effort frame capture.
    }
  }

  async dispatchRequest(req: DaemonRequest): Promise<DaemonResponse> {
    const t0 = Date.now();
    const clientKind: ClientKind = req.clientKind ?? "coding";
    const mode: PermissionMode =
      req.permissionMode ?? this.permissions.defaultModeFor(clientKind);
    const session = this.getOrCreateSession(req.sessionId);

    const tabId = typeof req.args?.tabId === "number" ? req.args.tabId : undefined;
    let domain: string | undefined;

    try {
      const result = await this.executeTool(
        session,
        clientKind,
        mode,
        req.tool,
        req.args ?? {},
        req.deviceId,
        (d) => {
          domain = d;
        },
      );
      const entry = {
        ts: new Date().toISOString(),
        sessionId: req.sessionId,
        clientKind,
        tool: req.tool,
        ok: !result.isError,
        durationMs: Date.now() - t0,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(domain !== undefined ? { domain } : {}),
      };
      this.audit.log(entry);
      return { id: req.id, ok: true, result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.audit.log({
        ts: new Date().toISOString(),
        sessionId: req.sessionId,
        clientKind,
        tool: req.tool,
        ok: false,
        durationMs: Date.now() - t0,
        error: message,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(domain !== undefined ? { domain } : {}),
      });
      return { id: req.id, ok: false, error: message };
    }
  }

  private async executeTool(
    session: SessionState,
    clientKind: ClientKind,
    mode: PermissionMode,
    tool: McpToolName,
    args: Record<string, unknown>,
    deviceId: string | undefined,
    setDomain: (d: string) => void,
    inBatch = false,
  ): Promise<McpToolResult> {
    // Multi-browser tools do not require an already-selected browser.
    if (tool === "list_connected_browsers") {
      const list = this.getConnectedBrowsers();
      return {
        content: [
          {
            type: "text",
            text:
              list.length === 0
                ? "No Firefox browsers currently connected."
                : JSON.stringify(list, null, 2),
          },
        ],
      };
    }

    if (tool === "select_browser") {
      const target = String(args.deviceId ?? "");
      if (!this.browsers.has(target)) {
        return {
          content: [{ type: "text", text: `Browser device "${target}" is not connected.` }],
          isError: true,
        };
      }
      session.selectedDeviceId = target;
      return {
        content: [{ type: "text", text: `Session pinned to browser device "${target}".` }],
      };
    }

    if (tool === "switch_browser") {
      if (this.browsers.size === 0) {
        return {
          content: [{ type: "text", text: "No Firefox browsers currently connected." }],
          isError: true,
        };
      }
      if (this.browsers.size === 1) {
        const only = this.browsers.keys().next().value as string;
        session.selectedDeviceId = only;
        return {
          content: [{ type: "text", text: `Switched to the only connected browser: ${only}` }],
        };
      }
      for (const conn of this.browsers.values()) {
        this.sendToExtension(conn, {
          id: randomUUID(),
          type: "request",
          action: "promptSwitchBrowser",
          payload: { sessionId: session.sessionId },
        });
      }
      const chosen = await Promise.race([
        new Promise<string>((resolveWait) => {
          this.switchWaiters.push(resolveWait);
        }),
        delay(120_000).then(() => null),
      ]);
      if (!chosen) {
        return {
          content: [{ type: "text", text: "Timed out waiting for browser selection (2 min)." }],
          isError: true,
        };
      }
      session.selectedDeviceId = chosen;
      return {
        content: [{ type: "text", text: `Switched session to browser device "${chosen}".` }],
      };
    }

    // Batch tool (sequential, stops at first error, not nestable).
    if (tool === "browser_batch") {
      if (inBatch) {
        return {
          content: [{ type: "text", text: "browser_batch cannot be nested." }],
          isError: true,
        };
      }
      const actions = Array.isArray(args.actions)
        ? (args.actions as Array<{ name: McpToolName; input?: Record<string, unknown> }>)
        : [];
      const combined: McpContentBlock[] = [];
      for (let i = 0; i < actions.length; i++) {
        const step = actions[i]!;
        if (step.name === "browser_batch") {
          return {
            content: [{ type: "text", text: `Step ${i + 1}: browser_batch cannot be nested.` }],
            isError: true,
          };
        }
        const stepRes = await this.executeTool(
          session,
          clientKind,
          mode,
          step.name,
          step.input ?? {},
          deviceId,
          setDomain,
          true,
        );
        combined.push({ type: "text", text: `--- Step ${i + 1}: ${step.name} ---` });
        combined.push(...stepRes.content);
        if (stepRes.isError) {
          return { content: combined, isError: true };
        }
      }
      return { content: combined };
    }

    const conn = this.pickBrowser(session, deviceId);
    if (clientKind === "web" && !conn.info.webChatEnabled) {
      return {
        content: [
          {
            type: "text",
            text: "Web chat access is turned off in Firefox. Enable it in the tabtail toolbar popup.",
          },
        ],
        isError: true,
      };
    }

    // Helper to fetch current session tab context.
    const getGroupTabs = async (createIfEmpty = false): Promise<TabSummary[]> => {
      const r = await this.callExtension<{ tabs: TabSummary[] }>(conn, "tabsContext", {
        sessionId: session.sessionId,
        groupTitle: session.groupTitle,
        createIfEmpty,
      });
      return r.tabs ?? [];
    };

    if (tool === "tabs_context_mcp") {
      const tabs = await getGroupTabs(Boolean(args.createIfEmpty));
      return {
        content: [
          {
            type: "text",
            text: `Session tab group "${session.groupTitle}" ready.${formatTabContext(tabs)}`,
          },
        ],
      };
    }

    if (tool === "tabs_create_mcp") {
      const created = await this.callExtension<{ tab: TabSummary; tabs: TabSummary[] }>(
        conn,
        "tabsCreate",
        { sessionId: session.sessionId, groupTitle: session.groupTitle },
      );
      return {
        content: [
          {
            type: "text",
            text: `Created tab ${created.tab.tabId}.${formatTabContext(created.tabs, created.tab.tabId)}`,
          },
        ],
      };
    }

    if (tool === "tabs_close_mcp") {
      const tabId = Number(args.tabId);
      this.tabToBidiContext.delete(tabId);
      const res = await this.callExtension<{ tabs: TabSummary[] }>(conn, "tabsClose", {
        sessionId: session.sessionId,
        groupTitle: session.groupTitle,
        tabId,
      });
      return {
        content: [
          {
            type: "text",
            text: `Closed tab ${tabId}.${formatTabContext(res.tabs)}`,
          },
        ],
      };
    }

    if (tool === "navigate") {
      const url = String(args.url ?? "");
      let tabId = typeof args.tabId === "number" ? args.tabId : undefined;
      if (url !== "back" && url !== "forward") {
        const d = extractDomain(url);
        if (d) {
          setDomain(d);
          await this.enforcePermission(conn, session.sessionId, clientKind, mode, tool, d);
        }
      }
      if (tabId === undefined) {
        const created = await this.callExtension<{ tab: TabSummary }>(conn, "tabsCreate", {
          sessionId: session.sessionId,
          groupTitle: session.groupTitle,
        });
        tabId = created.tab.tabId;
      }
      const nav = await this.callExtension<{ tab: TabSummary; tabs: TabSummary[] }>(
        conn,
        "navigate",
        {
          sessionId: session.sessionId,
          groupTitle: session.groupTitle,
          tabId,
          url,
          force: Boolean(args.force),
        },
      );
      return {
        content: [
          {
            type: "text",
            text: `Navigated tab ${tabId} to ${nav.tab.url}.${formatTabContext(nav.tabs, tabId)}`,
          },
        ],
      };
    }

    // All remaining tools operate on a specific tabId.
    const tabId = Number(args.tabId);
    const tabInfo = await this.callExtension<{ tab: TabSummary; tabs: TabSummary[] }>(
      conn,
      "getTab",
      { sessionId: session.sessionId, groupTitle: session.groupTitle, tabId },
    );
    const currentDomain = extractDomain(tabInfo.tab.url);
    if (currentDomain) setDomain(currentDomain);

    // Check site permission for mutating / page-reading tools.
    if (currentDomain) {
      await this.enforcePermission(
        conn,
        session.sessionId,
        clientKind,
        mode,
        tool,
        currentDomain,
        typeof args.action_summary === "string" ? args.action_summary : undefined,
      );
    }

    const withContext = (text: string): string => {
      const ctxId = this.tabToBidiContext.get(tabId);
      const dialog = ctxId ? this.bidi.getOpenDialog(ctxId) : undefined;
      const dialogNote = dialog
        ? `\n\n[Open browser dialog (${dialog.type}): "${dialog.message}" — not auto-answered; ask the user to dismiss it.]`
        : "";
      return `${text}${dialogNote}${formatTabContext(tabInfo.tabs, tabId)}`;
    };

    if (tool === "read_page") {
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "read_page",
        params: {
          filter: args.filter ?? "all",
          depth: typeof args.depth === "number" ? args.depth : 15,
          ref_id: args.ref_id,
          max_chars: typeof args.max_chars === "number" ? args.max_chars : 50000,
        },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    if (tool === "find") {
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "find",
        params: { query: String(args.query ?? "") },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    if (tool === "get_page_text") {
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "get_page_text",
        params: { max_chars: typeof args.max_chars === "number" ? args.max_chars : 50000 },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    if (tool === "form_input") {
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "form_input",
        params: { ref: String(args.ref ?? ""), value: args.value },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    if (tool === "resize_window") {
      await this.callExtension(conn, "resizeWindow", {
        tabId,
        width: Number(args.width),
        height: Number(args.height),
      });
      return {
        content: [
          { type: "text", text: withContext(`Resized window to ${args.width}x${args.height}.`) },
        ],
      };
    }

    if (tool === "javascript_tool") {
      const code = String(args.text ?? "");
      const ctx = await this.resolveBidiContext(conn, tabId);
      // Wrap in async IIFE to support top-level await; try expression return first.
      const wrapped = `(async () => { ${code.includes("return") || code.includes(";") ? code : `return (${code});`} })()`;
      const evalRes = await this.bidi.evaluate(ctx, wrapped);
      if (!evalRes.ok) {
        return {
          content: [{ type: "text", text: withContext(`JavaScript error: ${evalRes.error}`) }],
          isError: true,
        };
      }
      const formatted =
        typeof evalRes.value === "string"
          ? evalRes.value
          : JSON.stringify(evalRes.value, null, 2) ?? "undefined";
      return { content: [{ type: "text", text: withContext(formatted) }] };
    }

    if (tool === "read_console_messages") {
      const ctx = await this.resolveBidiContext(conn, tabId);
      const msgs = this.bidi.getConsoleMessages(ctx, {
        ...(typeof args.pattern === "string" ? { pattern: args.pattern } : {}),
        onlyErrors: Boolean(args.onlyErrors),
        clear: Boolean(args.clear),
        limit: typeof args.limit === "number" ? args.limit : 100,
      });
      const text =
        msgs.length === 0
          ? "No console messages."
          : msgs.map((m) => `[${m.level}] ${m.text}`).join("\n");
      return { content: [{ type: "text", text: withContext(text) }] };
    }

    if (tool === "read_network_requests") {
      const ctx = await this.resolveBidiContext(conn, tabId);
      const reqs = this.bidi.getNetworkRequests(ctx, {
        ...(typeof args.urlPattern === "string" ? { urlPattern: args.urlPattern } : {}),
        clear: Boolean(args.clear),
        limit: typeof args.limit === "number" ? args.limit : 100,
      });
      const text =
        reqs.length === 0
          ? "No network requests recorded."
          : JSON.stringify(reqs, null, 2);
      return { content: [{ type: "text", text: withContext(text) }] };
    }

    if (tool === "file_upload") {
      const paths = Array.isArray(args.paths) ? (args.paths as string[]) : [];
      const ref = String(args.ref ?? "");
      const check = validateUploadPaths(paths);
      if (!check.ok) {
        return { content: [{ type: "text", text: withContext(check.error) }], isError: true };
      }
      const marker = `tt-up-${randomUUID().slice(0, 8)}`;
      await this.callExtension(conn, "contentAction", {
        tabId,
        method: "markRef",
        params: { ref, attr: "data-tabtail-upload", value: marker },
      });
      const ctx = await this.resolveBidiContext(conn, tabId);
      try {
        await this.bidi.setFilesByCss(
          ctx,
          `[data-tabtail-upload="${marker}"]`,
          check.resolvedPaths,
        );
      } catch {
        // Firefox release with isBrowserAutomation=false + content sandbox can
        // reject BiDi input.setFiles with InvalidStateError; fall back to
        // DataTransfer File injection using the already-validated <=10MB files.
        const files = check.resolvedPaths.map((p) => ({
          name: basename(p),
          data: readFileSync(p).toString("base64"),
          mimeType: "application/octet-stream",
        }));
        await this.callExtension(conn, "contentAction", {
          tabId,
          method: "setInputFiles",
          params: { ref, files },
        });
      }
      return {
        content: [
          {
            type: "text",
            text: withContext(
              `Uploaded ${check.resolvedPaths.length} file(s) (${check.totalBytes} bytes) to ${ref}.`,
            ),
          },
        ],
      };
    }

    if (tool === "upload_image") {
      const imageId = String(args.imageId ?? "");
      const shot = this.screenshots.get(imageId);
      if (!shot) {
        return {
          content: [{ type: "text", text: withContext(`Unknown screenshot imageId "${imageId}".`) }],
          isError: true,
        };
      }
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "upload_image",
        params: {
          data: shot.data,
          mimeType: shot.mimeType,
          ref: args.ref,
          coordinate: args.coordinate,
          filename: typeof args.filename === "string" ? args.filename : `${imageId}.jpg`,
        },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    if (tool === "gif_creator") {
      const action = String(args.action ?? "");
      const key = session.groupTitle;
      if (action === "start_recording") {
        this.gifRecordings.set(key, { active: true, frames: [] });
        return { content: [{ type: "text", text: withContext("GIF recording started.") }] };
      }
      if (action === "stop_recording") {
        const rec = this.gifRecordings.get(key);
        if (rec) rec.active = false;
        return {
          content: [
            {
              type: "text",
              text: withContext(`GIF recording stopped (${rec?.frames.length ?? 0} frames).`),
            },
          ],
        };
      }
      if (action === "clear") {
        this.gifRecordings.delete(key);
        return { content: [{ type: "text", text: withContext("GIF recording cleared.") }] };
      }
      if (action === "export") {
        const rec = this.gifRecordings.get(key);
        if (!rec || rec.frames.length === 0) {
          return {
            content: [{ type: "text", text: withContext("No recorded frames to export.") }],
            isError: true,
          };
        }
        const rasterized = await this.callExtension<{
          frames: Array<{ width: number; height: number; rgbaBase64: string; delayCs: number }>;
        }>(conn, "rasterizeGifFrames", {
          frames: rec.frames,
          options: args.options ?? {},
        });
        const gifFrames: GifFrame[] = rasterized.frames.map((f) => ({
          width: f.width,
          height: f.height,
          rgba: new Uint8Array(Buffer.from(f.rgbaBase64, "base64")),
          delayCs: f.delayCs,
        }));
        const bytes = encodeGif(gifFrames);
        const filename =
          typeof args.filename === "string" && args.filename
            ? args.filename
            : `tabtail-${Date.now()}.gif`;
        if (args.download) {
          const outPath = resolve(filename);
          writeFileSync(outPath, bytes);
          return {
            content: [
              {
                type: "text",
                text: withContext(`Exported ${gifFrames.length}-frame GIF (${bytes.length} bytes) to ${outPath}.`),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: withContext(`Exported ${gifFrames.length}-frame GIF (${bytes.length} bytes).`),
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text: withContext(`Unknown gif_creator action "${action}".`) }],
        isError: true,
      };
    }

    if (tool === "computer") {
      return this.executeComputerTool(conn, session, tabId, args, withContext);
    }

    return {
      content: [{ type: "text", text: `Unsupported tool: ${tool}` }],
      isError: true,
    };
  }

  private async executeComputerTool(
    conn: ExtensionConnection,
    session: SessionState,
    tabId: number,
    args: Record<string, unknown>,
    withContext: (t: string) => string,
  ): Promise<McpToolResult> {
    const action = String(args.action ?? "");
    const summary = typeof args.action_summary === "string" ? args.action_summary : undefined;

    if (action === "wait") {
      const secs = Math.max(0, Math.min(10, Number(args.duration ?? 1)));
      await delay(secs * 1000);
      return { content: [{ type: "text", text: withContext(`Waited ${secs}s.`) }] };
    }

    if (action === "scroll_to") {
      const ref = String(args.ref ?? "");
      const res = await this.callExtension<{ text: string }>(conn, "contentAction", {
        tabId,
        method: "scroll_to",
        params: { ref },
      });
      return { content: [{ type: "text", text: withContext(res.text) }] };
    }

    const ctx = await this.resolveBidiContext(conn, tabId);

    const resolveCoord = async (): Promise<[number, number]> => {
      if (Array.isArray(args.coordinate) && args.coordinate.length === 2) {
        return [Number(args.coordinate[0]), Number(args.coordinate[1])];
      }
      if (typeof args.ref === "string" && args.ref) {
        const box = await this.callExtension<{ x: number; y: number }>(conn, "contentAction", {
          tabId,
          method: "getRefCenter",
          params: { ref: args.ref },
        });
        return [box.x, box.y];
      }
      throw new Error(`computer.${action} requires either coordinate [x, y] or ref.`);
    };

    if (action === "screenshot" || action === "zoom") {
      let clip: { x: number; y: number; width: number; height: number } | undefined;
      if (action === "zoom" && Array.isArray(args.region) && args.region.length === 4) {
        const [x0, y0, x1, y1] = args.region.map(Number) as [number, number, number, number];
        clip = { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
      }
      const shot = await this.bidi.captureScreenshot(ctx, {
        format: "jpeg",
        quality: 0.75,
        ...(clip ? { clip } : {}),
      });
      const id = this.storeScreenshot(shot.data, shot.mimeType);
      if (typeof args.save_to_disk === "string" && args.save_to_disk) {
        writeFileSync(resolve(args.save_to_disk), Buffer.from(shot.data, "base64"));
      }
      const rec = this.gifRecordings.get(session.groupTitle);
      if (rec?.active) {
        rec.frames.push({
          data: shot.data,
          mimeType: shot.mimeType,
          ts: Date.now(),
          ...(summary ? { label: summary } : {}),
        });
      }
      return {
        content: [
          { type: "image", data: shot.data, mimeType: shot.mimeType },
          {
            type: "text",
            text: withContext(`Captured screenshot (id: ${id}, ${Math.round((shot.data.length * 3) / 4)} bytes).`),
          },
        ],
      };
    }

    if (
      action === "left_click" ||
      action === "right_click" ||
      action === "double_click" ||
      action === "triple_click"
    ) {
      const [x, y] = await resolveCoord();
      const button = action === "right_click" ? 2 : 0;
      const clicks = action === "double_click" ? 2 : action === "triple_click" ? 3 : 1;
      await this.bidi.performClick(ctx, x, y, {
        button,
        clicks,
        ...(typeof args.modifiers === "string" ? { modifiers: args.modifiers } : {}),
      });
      await this.maybeRecordGifFrame(session.groupTitle, ctx, {
        click: [x, y],
        ...(summary ? { label: summary } : {}),
      });
      return {
        content: [{ type: "text", text: withContext(`Executed ${action} at (${x}, ${y}).`) }],
      };
    }

    if (action === "hover") {
      const [x, y] = await resolveCoord();
      await this.bidi.performHover(ctx, x, y);
      return { content: [{ type: "text", text: withContext(`Hovered at (${x}, ${y}).`) }] };
    }

    if (action === "left_click_drag") {
      if (
        !Array.isArray(args.start_coordinate) ||
        args.start_coordinate.length !== 2 ||
        !Array.isArray(args.coordinate) ||
        args.coordinate.length !== 2
      ) {
        throw new Error("left_click_drag requires start_coordinate and coordinate.");
      }
      const [x0, y0] = args.start_coordinate.map(Number) as [number, number];
      const [x1, y1] = args.coordinate.map(Number) as [number, number];
      await this.bidi.performDrag(ctx, x0, y0, x1, y1);
      await this.maybeRecordGifFrame(session.groupTitle, ctx, {
        drag: [x0, y0, x1, y1],
        ...(summary ? { label: summary } : {}),
      });
      return {
        content: [
          { type: "text", text: withContext(`Dragged from (${x0}, ${y0}) to (${x1}, ${y1}).`) },
        ],
      };
    }

    if (action === "scroll") {
      const [x, y] = Array.isArray(args.coordinate) && args.coordinate.length === 2
        ? [Number(args.coordinate[0]), Number(args.coordinate[1])]
        : [400, 300];
      const dir = String(args.scroll_direction ?? "down");
      const amount = Math.max(1, Math.min(10, Number(args.scroll_amount ?? 3))) * 120;
      const deltaX = dir === "left" ? -amount : dir === "right" ? amount : 0;
      const deltaY = dir === "up" ? -amount : dir === "down" ? amount : 0;
      await this.bidi.performScroll(ctx, x, y, deltaX, deltaY);
      return {
        content: [
          { type: "text", text: withContext(`Scrolled ${dir} by ${amount}px at (${x}, ${y}).`) },
        ],
      };
    }

    if (action === "type") {
      const text = String(args.text ?? "");
      await this.bidi.performType(ctx, text);
      return {
        content: [{ type: "text", text: withContext(`Typed ${text.length} character(s).`) }],
      };
    }

    if (action === "key") {
      const key = String(args.text ?? "");
      const repeat = typeof args.repeat === "number" ? args.repeat : 1;
      await this.bidi.performKey(
        ctx,
        key,
        repeat,
        typeof args.modifiers === "string" ? args.modifiers : undefined,
      );
      return {
        content: [
          { type: "text", text: withContext(`Pressed key "${key}" (repeat=${repeat}).`) },
        ],
      };
    }

    throw new Error(`Unsupported computer action: ${action}`);
  }
}

export async function runDaemon(_args: string[]): Promise<void> {
  const daemon = new TabtailDaemon();
  await daemon.start();

  const shutdown = (): void => {
    daemon.stop();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
