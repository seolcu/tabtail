import {
  NATIVE_HOST_NAME,
  VERSION,
  type ExtensionMessage,
  type PermissionDecision,
  type TabSummary,
} from "@tabtail/shared";

// Firefox 139+ tabGroups API (not yet in @types/firefox-webext-browser 143)
interface FirefoxTabGroup {
  id: number;
  title?: string;
  color?: string;
  windowId: number;
}

interface FirefoxTabGroupsApi {
  query(queryInfo: { title?: string; windowId?: number }): Promise<FirefoxTabGroup[]>;
  update(
    groupId: number,
    updateProperties: { title?: string; color?: string; collapsed?: boolean },
  ): Promise<FirefoxTabGroup>;
}

interface FirefoxTabsWithGroup {
  group(options: { tabIds: number[]; groupId?: number }): Promise<number>;
}

const tabGroupsApi = (browser as unknown as { tabGroups?: FirefoxTabGroupsApi }).tabGroups;
const tabsGroupApi = browser.tabs as unknown as FirefoxTabsWithGroup;

const GROUP_COLORS = ["blue", "purple", "cyan", "green", "orange", "pink", "yellow", "red"];
const WEB_CHAT_IDLE_MS = 30 * 60 * 1000;

let port: browser.runtime.Port | null = null;
let reconnectDelayMs = 500;
let deviceId = "";
let webChatEnabled = false;
let webChatIdleTimer: ReturnType<typeof setTimeout> | null = null;

interface PendingPermission {
  id: string;
  sessionId: string;
  clientKind: string;
  tool: string;
  domain: string;
  summary: string;
  resolve: (decision: PermissionDecision) => void;
}

const pendingPermissions = new Map<string, PendingPermission>();
let pendingSwitchPrompt = false;

function colorForSession(sessionId: string): string {
  let h = 0;
  for (let i = 0; i < sessionId.length; i++) {
    h = (h * 31 + sessionId.charCodeAt(i)) >>> 0;
  }
  return GROUP_COLORS[h % GROUP_COLORS.length]!;
}

async function loadDeviceId(): Promise<string> {
  const stored = await browser.storage.local.get("deviceId");
  if (typeof stored.deviceId === "string" && stored.deviceId) {
    return stored.deviceId;
  }
  const fresh = `ff-${crypto.randomUUID().slice(0, 8)}`;
  await browser.storage.local.set({ deviceId: fresh });
  return fresh;
}

function updateBadge(): void {
  const actionApi = browser.action ?? (browser as unknown as { browserAction?: typeof browser.action }).browserAction;
  if (!actionApi) return;
  if (pendingPermissions.size > 0) {
    void actionApi.setBadgeText({ text: String(pendingPermissions.size) });
    void actionApi.setBadgeBackgroundColor({ color: "#d97706" });
  } else if (pendingSwitchPrompt) {
    void actionApi.setBadgeText({ text: "?" });
    void actionApi.setBadgeBackgroundColor({ color: "#2563eb" });
  } else if (webChatEnabled) {
    void actionApi.setBadgeText({ text: "ON" });
    void actionApi.setBadgeBackgroundColor({ color: "#16a34a" });
  } else {
    void actionApi.setBadgeText({ text: "" });
  }
}

function setWebChatEnabled(enabled: boolean): void {
  webChatEnabled = enabled;
  if (webChatIdleTimer) {
    clearTimeout(webChatIdleTimer);
    webChatIdleTimer = null;
  }
  if (enabled) {
    webChatIdleTimer = setTimeout(() => {
      setWebChatEnabled(false);
    }, WEB_CHAT_IDLE_MS);
  }
  updateBadge();
  sendToDaemon({
    id: crypto.randomUUID(),
    type: "event",
    action: "webChatToggled",
    payload: { enabled },
  });
}

function sendToDaemon(msg: ExtensionMessage): void {
  try {
    port?.postMessage(msg);
  } catch {
    // Port disconnected; reconnect loop will restore it.
  }
}

function toTabSummary(tab: browser.tabs.Tab, groupTitle?: string): TabSummary {
  const summary: TabSummary = {
    tabId: tab.id ?? -1,
    title: tab.title ?? "",
    url: tab.url ?? "",
    active: Boolean(tab.active),
  };
  const gid = (tab as unknown as { groupId?: number }).groupId;
  if (typeof gid === "number" && gid >= 0) summary.groupId = gid;
  if (groupTitle) summary.groupTitle = groupTitle;
  return summary;
}

async function findGroupByTitle(groupTitle: string): Promise<FirefoxTabGroup | undefined> {
  if (!tabGroupsApi) return undefined;
  const groups = await tabGroupsApi.query({ title: groupTitle });
  return groups[0];
}

async function listGroupTabs(groupTitle: string): Promise<TabSummary[]> {
  const group = await findGroupByTitle(groupTitle);
  if (!group) return [];
  const allTabs = await browser.tabs.query({ windowId: group.windowId });
  return allTabs
    .filter((t) => (t as unknown as { groupId?: number }).groupId === group.id)
    .map((t) => toTabSummary(t, groupTitle));
}

async function createTabInGroup(
  sessionId: string,
  groupTitle: string,
): Promise<{ tab: TabSummary; tabs: TabSummary[] }> {
  const existingGroup = await findGroupByTitle(groupTitle);
  const win = existingGroup
    ? { id: existingGroup.windowId }
    : await browser.windows.getLastFocused();

  // Create inactive tab in the owner's window (Claude Code placement);
  // autoconfig's S7 watcher keeps it live at 60 fps via docShellIsActive = true.
  const tab = await browser.tabs.create({
    url: "about:blank",
    active: false,
    ...(win.id !== undefined ? { windowId: win.id } : {}),
  });

  if (tab.id !== undefined && tabsGroupApi && tabGroupsApi) {
    if (existingGroup) {
      await tabsGroupApi.group({ tabIds: [tab.id], groupId: existingGroup.id });
    } else {
      const groupId = await tabsGroupApi.group({ tabIds: [tab.id] });
      await tabGroupsApi.update(groupId, {
        title: groupTitle,
        color: colorForSession(sessionId),
      });
    }
  }

  const tabs = await listGroupTabs(groupTitle);
  return { tab: toTabSummary(tab, groupTitle), tabs };
}

async function waitForTabComplete(tabId: number, timeoutMs = 15000): Promise<browser.tabs.Tab> {
  const initial = await browser.tabs.get(tabId);
  if (initial.status === "complete") return initial;

  return new Promise((resolveWait) => {
    const timer = setTimeout(async () => {
      browser.tabs.onUpdated.removeListener(onUpdated);
      resolveWait(await browser.tabs.get(tabId));
    }, timeoutMs);

    const onUpdated = (updatedId: number, info: browser.tabs._OnUpdatedChangeInfo, tab: browser.tabs.Tab) => {
      if (updatedId === tabId && info.status === "complete") {
        clearTimeout(timer);
        browser.tabs.onUpdated.removeListener(onUpdated);
        resolveWait(tab);
      }
    };
    browser.tabs.onUpdated.addListener(onUpdated);
  });
}

async function rasterizeGifFrames(
  frames: Array<{
    data: string;
    mimeType: string;
    ts: number;
    label?: string;
    click?: [number, number];
    drag?: [number, number, number, number];
  }>,
  options: Record<string, unknown>,
): Promise<Array<{ width: number; height: number; rgbaBase64: string; delayCs: number }>> {
  const showClicks = options.showClickIndicators !== false;
  const showDrags = options.showDragPaths !== false;
  const showLabels = options.showActionLabels !== false;
  const showProgress = options.showProgressBar !== false;

  const out: Array<{ width: number; height: number; rgbaBase64: string; delayCs: number }> = [];
  const targetWidth = 640;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    const resp = await fetch(`data:${f.mimeType};base64,${f.data}`);
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);

    const scale = Math.min(1, targetWidth / bitmap.width);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();

    if (showClicks && f.click) {
      ctx.strokeStyle = "#ef4444";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(f.click[0] * scale, f.click[1] * scale, 12, 0, Math.PI * 2);
      ctx.stroke();
    }

    if (showDrags && f.drag) {
      ctx.strokeStyle = "#3b82f6";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(f.drag[0] * scale, f.drag[1] * scale);
      ctx.lineTo(f.drag[2] * scale, f.drag[3] * scale);
      ctx.stroke();
    }

    if (showLabels && f.label) {
      ctx.fillStyle = "rgba(0,0,0,0.65)";
      ctx.fillRect(8, height - 30, Math.min(width - 16, f.label.length * 8 + 16), 22);
      ctx.fillStyle = "#ffffff";
      ctx.font = "12px sans-serif";
      ctx.fillText(f.label.slice(0, 60), 14, height - 15);
    }

    if (showProgress && frames.length > 1) {
      ctx.fillStyle = "#2563eb";
      ctx.fillRect(0, height - 4, Math.round((width * (i + 1)) / frames.length), 4);
    }

    const imgData = ctx.getImageData(0, 0, width, height);
    let bin = "";
    const chunk = 0x8000;
    for (let o = 0; o < imgData.data.length; o += chunk) {
      bin += String.fromCharCode(...imgData.data.subarray(o, o + chunk));
    }
    const nextTs = frames[i + 1]?.ts ?? f.ts + 500;
    const delayCs = Math.max(10, Math.min(300, Math.round((nextTs - f.ts) / 10)));
    out.push({ width, height, rgbaBase64: btoa(bin), delayCs });
  }
  return out;
}

async function handleDaemonRequest(msg: ExtensionMessage): Promise<void> {
  const payload = (msg.payload as Record<string, unknown>) ?? {};
  try {
    let result: unknown;
    switch (msg.action) {
      case "tabsContext": {
        const sessionId = String(payload.sessionId ?? "");
        const groupTitle = String(payload.groupTitle ?? `tabtail:${sessionId}`);
        let tabs = await listGroupTabs(groupTitle);
        if (tabs.length === 0 && payload.createIfEmpty) {
          const created = await createTabInGroup(sessionId, groupTitle);
          tabs = created.tabs;
        }
        result = { tabs };
        break;
      }

      case "tabsCreate": {
        const sessionId = String(payload.sessionId ?? "");
        const groupTitle = String(payload.groupTitle ?? `tabtail:${sessionId}`);
        result = await createTabInGroup(sessionId, groupTitle);
        break;
      }

      case "tabsClose": {
        const tabId = Number(payload.tabId);
        const groupTitle = String(payload.groupTitle ?? "");
        await browser.tabs.remove(tabId);
        result = { tabs: groupTitle ? await listGroupTabs(groupTitle) : [] };
        break;
      }

      case "getTab": {
        const tabId = Number(payload.tabId);
        const groupTitle = String(payload.groupTitle ?? "");
        const tab = await browser.tabs.get(tabId);
        const tabs = groupTitle ? await listGroupTabs(groupTitle) : [toTabSummary(tab)];
        result = { tab: toTabSummary(tab, groupTitle), tabs };
        break;
      }

      case "navigate": {
        const tabId = Number(payload.tabId);
        const url = String(payload.url ?? "");
        const groupTitle = String(payload.groupTitle ?? "");
        if (payload.force) {
          await browser.scripting
            .executeScript({
              target: { tabId },
              func: () => {
                window.onbeforeunload = null;
              },
            })
            .catch(() => {});
        }
        if (url === "back") {
          await browser.tabs.goBack(tabId);
        } else if (url === "forward") {
          await browser.tabs.goForward(tabId);
        } else {
          await browser.tabs.update(tabId, { url });
        }
        const loaded = await waitForTabComplete(tabId);
        const tabs = groupTitle ? await listGroupTabs(groupTitle) : [toTabSummary(loaded)];
        result = { tab: toTabSummary(loaded, groupTitle), tabs };
        break;
      }

      case "resizeWindow": {
        const tabId = Number(payload.tabId);
        const tab = await browser.tabs.get(tabId);
        if (tab.windowId !== undefined) {
          await browser.windows.update(tab.windowId, {
            width: Number(payload.width),
            height: Number(payload.height),
          });
        }
        result = { ok: true };
        break;
      }

      case "stampTabNonce": {
        const tabId = Number(payload.tabId);
        const nonce = String(payload.nonce ?? "");
        await browser.scripting.executeScript({
          target: { tabId },
          func: (n: string) => {
            document.documentElement.dataset.tabtailNonce = n;
          },
          args: [nonce],
        });
        result = { ok: true };
        break;
      }

      case "contentAction": {
        const tabId = Number(payload.tabId);
        const method = String(payload.method ?? "");
        const params = (payload.params as Record<string, unknown>) ?? {};
        try {
          result = await browser.tabs.sendMessage(tabId, { method, params });
        } catch {
          // Content script not injected yet (e.g. tab opened before extension load); inject now.
          await browser.scripting.executeScript({
            target: { tabId },
            files: ["content.js"],
          });
          result = await browser.tabs.sendMessage(tabId, { method, params });
        }
        break;
      }

      case "rasterizeGifFrames": {
        const frames = await rasterizeGifFrames(
          (payload.frames as Array<{
            data: string;
            mimeType: string;
            ts: number;
            label?: string;
            click?: [number, number];
            drag?: [number, number, number, number];
          }>) ?? [],
          (payload.options as Record<string, unknown>) ?? {},
        );
        result = { frames };
        break;
      }

      case "requestPermission": {
        const permId = crypto.randomUUID();
        const decision = await new Promise<PermissionDecision>((resolveDecision) => {
          pendingPermissions.set(permId, {
            id: permId,
            sessionId: String(payload.sessionId ?? ""),
            clientKind: String(payload.clientKind ?? "web"),
            tool: String(payload.tool ?? ""),
            domain: String(payload.domain ?? ""),
            summary: String(payload.summary ?? ""),
            resolve: resolveDecision,
          });
          updateBadge();
        });
        pendingPermissions.delete(permId);
        updateBadge();
        result = { decision };
        break;
      }

      case "promptSwitchBrowser": {
        pendingSwitchPrompt = true;
        updateBadge();
        result = { ok: true };
        break;
      }

      default:
        throw new Error(`Unknown daemon action: ${msg.action}`);
    }

    sendToDaemon({ id: msg.id, type: "response", ok: true, payload: result });
  } catch (err) {
    sendToDaemon({
      id: msg.id,
      type: "response",
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

// Popup <-> background messaging
browser.runtime.onMessage.addListener((message: unknown) => {
  if (typeof message !== "object" || message === null) return undefined;
  const req = message as { popupAction?: string; [k: string]: unknown };
  if (!req.popupAction) return undefined;

  if (req.popupAction === "getState") {
    return Promise.resolve({
      connected: port !== null,
      deviceId,
      version: VERSION,
      webChatEnabled,
      pendingSwitchPrompt,
      pendingPermissions: Array.from(pendingPermissions.values()).map((p) => ({
        id: p.id,
        clientKind: p.clientKind,
        tool: p.tool,
        domain: p.domain,
        summary: p.summary,
      })),
    });
  }

  if (req.popupAction === "setWebChat") {
    setWebChatEnabled(Boolean(req.enabled));
    return Promise.resolve({ webChatEnabled });
  }

  if (req.popupAction === "resolvePermission") {
    const p = pendingPermissions.get(String(req.id ?? ""));
    if (p) {
      p.resolve(req.decision as PermissionDecision);
    }
    return Promise.resolve({ ok: true });
  }

  if (req.popupAction === "acceptSwitchBrowser") {
    pendingSwitchPrompt = false;
    updateBadge();
    sendToDaemon({
      id: crypto.randomUUID(),
      type: "event",
      action: "switchBrowserAccepted",
      payload: { deviceId },
    });
    return Promise.resolve({ ok: true });
  }

  return undefined;
});

async function connectNative(): Promise<void> {
  if (!deviceId) {
    deviceId = await loadDeviceId();
  }
  try {
    const p = browser.runtime.connectNative(NATIVE_HOST_NAME);
    port = p;
    reconnectDelayMs = 500;

    p.onMessage.addListener((raw: unknown) => {
      const msg = raw as ExtensionMessage;
      if (msg && msg.type === "request") {
        void handleDaemonRequest(msg);
      }
    });

    p.onDisconnect.addListener(() => {
      port = null;
      const delayMs = reconnectDelayMs;
      reconnectDelayMs = Math.min(5000, reconnectDelayMs * 2);
      setTimeout(() => void connectNative(), delayMs);
    });

    p.postMessage({
      id: "hello",
      type: "hello",
      payload: {
        deviceId,
        version: VERSION,
        webChatEnabled,
      },
    });
  } catch {
    port = null;
    setTimeout(() => void connectNative(), reconnectDelayMs);
  }
}

void connectNative();
