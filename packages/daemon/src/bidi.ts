import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redactHeaders } from "./security.js";

export interface ConsoleEntry {
  ts: number;
  level: string;
  text: string;
  source?: string;
}

export interface NetworkEntry {
  ts: number;
  requestId: string;
  method: string;
  url: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
}

export interface OpenDialogInfo {
  context: string;
  type: string;
  message: string;
  defaultValue?: string;
  openedAt: number;
}

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const KEY_CODEPOINTS: Record<string, string> = {
  enter: "\uE007",
  return: "\uE006",
  tab: "\uE004",
  escape: "\uE00C",
  esc: "\uE00C",
  backspace: "\uE003",
  delete: "\uE017",
  space: " ",
  arrowup: "\uE013",
  up: "\uE013",
  arrowdown: "\uE015",
  down: "\uE015",
  arrowleft: "\uE012",
  left: "\uE012",
  arrowright: "\uE014",
  right: "\uE014",
  home: "\uE011",
  end: "\uE010",
  pageup: "\uE00E",
  pagedown: "\uE00F",
  control: "\uE009",
  ctrl: "\uE009",
  shift: "\uE008",
  alt: "\uE00A",
  meta: "\uE03D",
  cmd: "\uE03D",
  super: "\uE03D",
  f1: "\uE031",
  f2: "\uE032",
  f3: "\uE033",
  f4: "\uE034",
  f5: "\uE035",
  f6: "\uE036",
  f7: "\uE037",
  f8: "\uE038",
  f9: "\uE039",
  f10: "\uE03A",
  f11: "\uE03B",
  f12: "\uE03C",
};

function mapKeyName(name: string): string {
  const lower = name.trim().toLowerCase();
  if (lower in KEY_CODEPOINTS) {
    return KEY_CODEPOINTS[lower]!;
  }
  return name.length === 1 ? name : name.slice(0, 1);
}

function parseModifiers(modifiers?: string): string[] {
  if (!modifiers) return [];
  return modifiers
    .split(/[+,\s]+/)
    .map((m) => m.trim().toLowerCase())
    .filter(Boolean)
    .map((m) => KEY_CODEPOINTS[m] ?? "")
    .filter(Boolean);
}

function extractOriginHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function headersArrayToMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as { name?: unknown; value?: { value?: unknown } };
    if (typeof rec.name === "string") {
      const val =
        typeof rec.value?.value === "string"
          ? rec.value.value
          : String(rec.value ?? "");
      out[rec.name] = val;
    }
  }
  return redactHeaders(out);
}

/**
 * WebDriver BiDi client for Firefox 162+.
 * Connects to localhost BiDi started on demand by autoconfig/tabtail.cfg
 * without setting navigator.webdriver.
 */
export class BidiClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private connected = false;
  private connecting: Promise<void> | null = null;

  private readonly consoleByContext = new Map<string, ConsoleEntry[]>();
  private readonly networkByContext = new Map<string, NetworkEntry[]>();
  private readonly hostByContext = new Map<string, string>();
  private readonly openDialogs = new Map<string, OpenDialogInfo>();
  private readonly wsUrl: string;
  private readonly activeDir: string;

  constructor(wsUrl?: string, activeDir?: string) {
    this.wsUrl = wsUrl ?? process.env.TABTAIL_BIDI_URL ?? "ws://127.0.0.1:9222/session";
    const runtime =
      process.env.XDG_RUNTIME_DIR ?? `/tmp/tabtail-${process.getuid?.() ?? 0}`;
    this.activeDir = activeDir ?? join(runtime, "tabtail", "active");
  }

  get isConnected(): boolean {
    return this.connected && this.ws?.readyState === WebSocket.OPEN;
  }

  touchActiveMarker(): void {
    try {
      mkdirSync(this.activeDir, { recursive: true, mode: 0o700 });
      const marker = join(this.activeDir, String(process.pid));
      writeFileSync(marker, String(Date.now()), { mode: 0o600 });
      const now = new Date();
      utimesSync(marker, now, now);
    } catch {
      // Best-effort marker touch.
    }
  }

  async ensureConnected(timeoutMs = 8000): Promise<void> {
    this.touchActiveMarker();
    if (this.isConnected) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      const deadline = Date.now() + timeoutMs;
      let lastErr: unknown = null;
      while (Date.now() < deadline) {
        try {
          await this.connectOnce();
          return;
        } catch (err) {
          lastErr = err;
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      throw new Error(
        `Unable to connect to Firefox WebDriver BiDi at ${this.wsUrl}: ${String(lastErr)}`,
      );
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }
  }

  private async connectOnce(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("BiDi WebSocket open timeout"));
      }, 2000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        this.ws = ws;
        this.connected = true;
        resolve();
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("BiDi WebSocket connection failed"));
      });
      ws.addEventListener("close", () => {
        this.connected = false;
        this.ws = null;
        for (const [id, p] of this.pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error("BiDi WebSocket closed"));
          this.pending.delete(id);
        }
      });
      ws.addEventListener("message", (ev) => {
        this.handleMessage(String(ev.data));
      });
    });

    await this.send("session.new", { capabilities: {} });
    await this.send("session.subscribe", {
      events: [
        "log.entryAdded",
        "network.beforeRequestSent",
        "network.responseCompleted",
        "browsingContext.userPromptOpened",
        "browsingContext.userPromptClosed",
        "browsingContext.domContentLoaded",
      ],
    });
  }

  private handleMessage(raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.type === "error") {
        p.reject(
          new Error(
            `BiDi error (${String(msg.error ?? "unknown")}): ${String(msg.message ?? "")}`,
          ),
        );
      } else {
        p.resolve((msg.result as Record<string, unknown>) ?? {});
      }
      return;
    }

    if (msg.type === "event" && typeof msg.method === "string") {
      this.handleEvent(msg.method, (msg.params as Record<string, unknown>) ?? {});
    }
  }

  private handleEvent(method: string, params: Record<string, unknown>): void {
    if (method === "log.entryAdded") {
      const source = params.source as { context?: string } | undefined;
      const ctx = source?.context;
      if (!ctx) return;
      const list = this.consoleByContext.get(ctx) ?? [];
      list.push({
        ts: typeof params.timestamp === "number" ? params.timestamp : Date.now(),
        level: String(params.level ?? "info"),
        text: String(params.text ?? ""),
        source: typeof params.type === "string" ? params.type : "console",
      });
      if (list.length > 500) list.splice(0, list.length - 500);
      this.consoleByContext.set(ctx, list);
      return;
    }

    if (method === "browsingContext.domContentLoaded") {
      const ctx = typeof params.context === "string" ? params.context : "";
      const url = typeof params.url === "string" ? params.url : "";
      if (ctx && url) {
        const nextHost = extractOriginHost(url);
        const prevHost = this.hostByContext.get(ctx);
        if (prevHost && nextHost && prevHost !== nextHost) {
          this.networkByContext.set(ctx, []);
        }
        if (nextHost) this.hostByContext.set(ctx, nextHost);
      }
      return;
    }

    if (method === "network.beforeRequestSent") {
      const ctx = typeof params.context === "string" ? params.context : "";
      const req = params.request as Record<string, unknown> | undefined;
      if (!ctx || !req) return;
      const list = this.networkByContext.get(ctx) ?? [];
      list.push({
        ts: Date.now(),
        requestId: String(req.request ?? ""),
        method: String(req.method ?? "GET"),
        url: String(req.url ?? ""),
        requestHeaders: headersArrayToMap(req.headers),
      });
      if (list.length > 500) list.splice(0, list.length - 500);
      this.networkByContext.set(ctx, list);
      return;
    }

    if (method === "network.responseCompleted") {
      const ctx = typeof params.context === "string" ? params.context : "";
      const req = params.request as Record<string, unknown> | undefined;
      const resp = params.response as Record<string, unknown> | undefined;
      if (!ctx || !req || !resp) return;
      const reqId = String(req.request ?? "");
      const list = this.networkByContext.get(ctx) ?? [];
      const existing = list.find((e) => e.requestId === reqId);
      if (existing) {
        if (typeof resp.status === "number") existing.status = resp.status;
        if (typeof resp.statusText === "string") existing.statusText = resp.statusText;
        if (typeof resp.mimeType === "string") existing.mimeType = resp.mimeType;
        existing.responseHeaders = headersArrayToMap(resp.headers);
      } else {
        const entry: NetworkEntry = {
          ts: Date.now(),
          requestId: reqId,
          method: String(req.method ?? "GET"),
          url: String(req.url ?? ""),
          responseHeaders: headersArrayToMap(resp.headers),
        };
        if (typeof resp.status === "number") entry.status = resp.status;
        if (typeof resp.statusText === "string") entry.statusText = resp.statusText;
        if (typeof resp.mimeType === "string") entry.mimeType = resp.mimeType;
        list.push(entry);
        if (list.length > 500) list.splice(0, list.length - 500);
        this.networkByContext.set(ctx, list);
      }
      return;
    }

    if (method === "browsingContext.userPromptOpened") {
      const ctx = typeof params.context === "string" ? params.context : "";
      if (!ctx) return;
      const info: OpenDialogInfo = {
        context: ctx,
        type: String(params.type ?? "alert"),
        message: String(params.message ?? ""),
        openedAt: Date.now(),
      };
      if (typeof params.defaultValue === "string") {
        info.defaultValue = params.defaultValue;
      }
      this.openDialogs.set(ctx, info);
      return;
    }

    if (method === "browsingContext.userPromptClosed") {
      const ctx = typeof params.context === "string" ? params.context : "";
      if (ctx) this.openDialogs.delete(ctx);
    }
  }

  async send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 15000,
  ): Promise<Record<string, unknown>> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("BiDi WebSocket is not open");
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`BiDi RPC timeout for ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  getOpenDialog(context: string): OpenDialogInfo | undefined {
    return this.openDialogs.get(context);
  }

  getConsoleMessages(
    context: string,
    opts: { pattern?: string; onlyErrors?: boolean; clear?: boolean; limit?: number } = {},
  ): ConsoleEntry[] {
    const raw = this.consoleByContext.get(context) ?? [];
    let filtered = raw;
    if (opts.onlyErrors) {
      filtered = filtered.filter((e) => e.level === "error");
    }
    if (opts.pattern) {
      const re = new RegExp(opts.pattern);
      filtered = filtered.filter((e) => re.test(e.text));
    }
    const limit = opts.limit ?? 100;
    const result = filtered.slice(-limit);
    if (opts.clear) {
      this.consoleByContext.set(context, []);
    }
    return result;
  }

  getNetworkRequests(
    context: string,
    opts: { urlPattern?: string; clear?: boolean; limit?: number } = {},
  ): NetworkEntry[] {
    const raw = this.networkByContext.get(context) ?? [];
    let filtered = raw;
    if (opts.urlPattern) {
      let matcher: (u: string) => boolean;
      try {
        const re = new RegExp(opts.urlPattern);
        matcher = (u) => re.test(u);
      } catch {
        const sub = opts.urlPattern;
        matcher = (u) => u.includes(sub);
      }
      filtered = filtered.filter((e) => matcher(e.url));
    }
    const limit = opts.limit ?? 100;
    const result = filtered.slice(-limit);
    if (opts.clear) {
      this.networkByContext.set(context, []);
    }
    return result;
  }

  async getContexts(): Promise<Array<{ context: string; url: string }>> {
    await this.ensureConnected();
    const res = await this.send("browsingContext.getTree", { maxDepth: 0 });
    const contexts = (res.contexts as Array<{ context: string; url: string }>) ?? [];
    return contexts.map((c) => ({ context: c.context, url: c.url }));
  }

  async captureScreenshot(
    context: string,
    opts: {
      format?: "jpeg" | "png";
      quality?: number;
      clip?: { x: number; y: number; width: number; height: number };
    } = {},
  ): Promise<{ data: string; mimeType: string }> {
    await this.ensureConnected();
    const fmt = opts.format ?? "jpeg";
    const params: Record<string, unknown> = {
      context,
      origin: "viewport",
      format:
        fmt === "jpeg"
          ? { type: "image/jpeg", quality: opts.quality ?? 0.75 }
          : { type: "image/png" },
    };
    if (opts.clip) {
      params.clip = { type: "box", ...opts.clip };
    }
    const res = await this.send("browsingContext.captureScreenshot", params);
    return {
      data: String(res.data ?? ""),
      mimeType: fmt === "jpeg" ? "image/jpeg" : "image/png",
    };
  }

  async performClick(
    context: string,
    x: number,
    y: number,
    opts: { button?: number; clicks?: number; modifiers?: string } = {},
  ): Promise<void> {
    await this.ensureConnected();
    const button = opts.button ?? 0;
    const clicks = opts.clicks ?? 1;
    const mods = parseModifiers(opts.modifiers);

    const pointerActions: Array<Record<string, unknown>> = [
      { type: "pointerMove", x: Math.round(x), y: Math.round(y), duration: 0 },
    ];
    for (let i = 0; i < clicks; i++) {
      pointerActions.push({ type: "pointerDown", button });
      pointerActions.push({ type: "pointerUp", button });
      if (i + 1 < clicks) {
        pointerActions.push({ type: "pause", duration: 30 });
      }
    }

    const actions: Array<Record<string, unknown>> = [];
    if (mods.length > 0) {
      const keyActions: Array<Record<string, unknown>> = [];
      for (const m of mods) keyActions.push({ type: "keyDown", value: m });
      for (let i = 0; i < pointerActions.length; i++) {
        keyActions.push({ type: "pause", duration: 0 });
      }
      for (const m of [...mods].reverse()) keyActions.push({ type: "keyUp", value: m });
      actions.push({ type: "key", id: "kbd", actions: keyActions });
    }
    actions.push({
      type: "pointer",
      id: "mouse",
      parameters: { pointerType: "mouse" },
      actions: pointerActions,
    });

    await this.send("input.performActions", { context, actions });
  }

  async performHover(context: string, x: number, y: number): Promise<void> {
    await this.ensureConnected();
    await this.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x: Math.round(x), y: Math.round(y), duration: 20 },
          ],
        },
      ],
    });
  }

  async performDrag(
    context: string,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): Promise<void> {
    await this.ensureConnected();
    await this.send("input.performActions", {
      context,
      actions: [
        {
          type: "pointer",
          id: "mouse",
          parameters: { pointerType: "mouse" },
          actions: [
            { type: "pointerMove", x: Math.round(x0), y: Math.round(y0), duration: 0 },
            { type: "pointerDown", button: 0 },
            { type: "pause", duration: 40 },
            { type: "pointerMove", x: Math.round(x1), y: Math.round(y1), duration: 150 },
            { type: "pointerUp", button: 0 },
          ],
        },
      ],
    });
  }

  async performScroll(
    context: string,
    x: number,
    y: number,
    deltaX: number,
    deltaY: number,
  ): Promise<void> {
    await this.ensureConnected();
    await this.send("input.performActions", {
      context,
      actions: [
        {
          type: "wheel",
          id: "wheel",
          actions: [
            {
              type: "scroll",
              x: Math.round(x),
              y: Math.round(y),
              deltaX: Math.round(deltaX),
              deltaY: Math.round(deltaY),
              duration: 50,
            },
          ],
        },
      ],
    });
  }

  async performType(context: string, text: string): Promise<void> {
    await this.ensureConnected();
    const keyActions: Array<Record<string, unknown>> = [];
    for (const ch of Array.from(text)) {
      keyActions.push({ type: "keyDown", value: ch });
      keyActions.push({ type: "keyUp", value: ch });
    }
    if (keyActions.length === 0) return;
    await this.send("input.performActions", {
      context,
      actions: [{ type: "key", id: "kbd", actions: keyActions }],
    });
  }

  async performKey(
    context: string,
    keySpec: string,
    repeat = 1,
    modifiers?: string,
  ): Promise<void> {
    await this.ensureConnected();
    const count = Math.max(1, Math.min(100, repeat));
    const parts = keySpec.split("+").map((p) => p.trim()).filter(Boolean);
    const chordMods = parts.slice(0, -1).map(mapKeyName);
    const mainKey = mapKeyName(parts[parts.length - 1] ?? keySpec);
    const extraMods = parseModifiers(modifiers);
    const allMods = [...new Set([...extraMods, ...chordMods])];

    const keyActions: Array<Record<string, unknown>> = [];
    for (let i = 0; i < count; i++) {
      for (const m of allMods) keyActions.push({ type: "keyDown", value: m });
      keyActions.push({ type: "keyDown", value: mainKey });
      keyActions.push({ type: "keyUp", value: mainKey });
      for (const m of [...allMods].reverse()) keyActions.push({ type: "keyUp", value: m });
    }
    await this.send("input.performActions", {
      context,
      actions: [{ type: "key", id: "kbd", actions: keyActions }],
    });
  }

  async evaluate(
    context: string,
    expression: string,
  ): Promise<{ ok: boolean; value: unknown; error?: string }> {
    await this.ensureConnected();
    const res = await this.send("script.evaluate", {
      expression,
      target: { context },
      awaitPromise: true,
      resultOwnership: "none",
    });
    if (res.type === "exception") {
      const details = res.exceptionDetails as { text?: string } | undefined;
      return { ok: false, value: null, error: details?.text ?? "Script exception" };
    }
    const remote = res.result as { type?: string; value?: unknown } | undefined;
    return { ok: true, value: decodeRemoteValue(remote) };
  }

  async setFilesByCss(
    context: string,
    cssSelector: string,
    files: readonly string[],
  ): Promise<void> {
    await this.ensureConnected();
    const loc = await this.send("browsingContext.locateNodes", {
      context,
      locator: { type: "css", value: cssSelector },
      maxNodeCount: 1,
    });
    const nodes = loc.nodes as Array<{ sharedId?: string }> | undefined;
    const sharedId = nodes?.[0]?.sharedId;
    if (!sharedId) {
      throw new Error(`Could not locate file input matching ${cssSelector}`);
    }
    await this.send("input.setFiles", {
      context,
      element: { sharedId },
      files: [...files],
    });
  }

  close(): void {
    this.ws?.close();
    this.ws = null;
    this.connected = false;
  }
}

function decodeRemoteValue(remote: { type?: string; value?: unknown } | undefined): unknown {
  if (!remote) return undefined;
  switch (remote.type) {
    case "undefined":
      return undefined;
    case "null":
      return null;
    case "string":
    case "number":
    case "boolean":
      return remote.value;
    case "array":
      if (Array.isArray(remote.value)) {
        return remote.value.map((item) =>
          decodeRemoteValue(item as { type?: string; value?: unknown }),
        );
      }
      return [];
    case "object":
      if (Array.isArray(remote.value)) {
        const obj: Record<string, unknown> = {};
        for (const pair of remote.value) {
          if (Array.isArray(pair) && pair.length === 2) {
            const key =
              typeof pair[0] === "string"
                ? pair[0]
                : String(decodeRemoteValue(pair[0] as { type?: string; value?: unknown }));
            obj[key] = decodeRemoteValue(pair[1] as { type?: string; value?: unknown });
          }
        }
        return obj;
      }
      return {};
    default:
      return remote.value ?? `[${remote.type ?? "unknown"}]`;
  }
}
