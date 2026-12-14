#!/usr/bin/env node
/**
 * Spike S7 harness: tests Option A (autoconfig Unix socket) and Option B
 * (autoconfig tab-group watcher) in a throwaway Firefox 162 profile inside a
 * nested `kwin_wayland --virtual` session.
 */
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createConnection } from "node:net";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const FIREFOX_SYS = "/usr/lib64/firefox";
const SCRATCH =
  process.env.TABTAIL_S7_SCRATCH ??
  join(process.env.XDG_RUNTIME_DIR ?? "/tmp", `tabtail-s7-${process.pid}`);

function makeFirefoxOverlay(appDir) {
  mkdirSync(appDir, { recursive: true });
  for (const entry of readdirSync(FIREFOX_SYS)) {
    const src = join(FIREFOX_SYS, entry);
    const dst = join(appDir, entry);
    if (entry === "firefox") {
      // Copy only the 521 KB launcher so /proc/self/exe resolves inside appDir.
      copyFileSync(src, dst);
      chmodSync(dst, 0o755);
    } else if (entry === "defaults") {
      mkdirSync(join(dst, "pref"), { recursive: true });
      for (const p of readdirSync(join(src, "pref"))) {
        symlinkSync(join(src, "pref", p), join(dst, "pref", p));
      }
      copyFileSync(join(here, "s7-autoconfig.js"), join(dst, "pref", "s7-autoconfig.js"));
    } else {
      symlinkSync(src, dst);
    }
  }
  copyFileSync(join(here, "s7-spike.cfg"), join(appDir, "s7-spike.cfg"));
}

function makeTestPageHtml() {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>S7 Probe</title></head>
<body>
<h1 id="status">running</h1>
<script>
const params = new URLSearchParams(location.search);
const tag = params.get("tag") || "default";
const windowMs = Number(params.get("ms") || "2000");

function runWindow() {
  let rafCount = 0;
  let timerCount = 0;
  let running = true;

  function onRaf() {
    if (!running) return;
    rafCount++;
    requestAnimationFrame(onRaf);
  }
  requestAnimationFrame(onRaf);

  const iv = setInterval(() => {
    if (!running) return;
    timerCount++;
  }, 100);

  setTimeout(() => {
    running = false;
    clearInterval(iv);
    const payload = {
      tag,
      visibility: document.visibilityState,
      hidden: document.hidden,
      rafCount,
      timerCount,
      ts: Date.now(),
    };
    document.getElementById("status").textContent = JSON.stringify(payload);
    fetch("/report", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }).catch(() => {});
    // Keep reporting every window so we can observe transitions after tab switches.
    setTimeout(runWindow, 200);
  }, windowMs);
}
runWindow();
</script>
</body>
</html>`;
}

class SocketRpcClient {
  constructor(sockPath) {
    this.sockPath = sockPath;
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.conn = null;
  }

  async connect() {
    await new Promise((resolveConn, rejectConn) => {
      const conn = createConnection(this.sockPath);
      conn.once("connect", () => {
        this.conn = conn;
        resolveConn();
      });
      conn.once("error", rejectConn);
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        this.buf += chunk;
        let nl;
        while ((nl = this.buf.indexOf("\n")) !== -1) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            entry.resolve(msg);
          }
        }
      });
    });
  }

  call(cmd, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectCall(new Error(`RPC timeout for ${cmd}`));
      }, 5000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolveCall(msg);
        },
      });
      this.conn.write(JSON.stringify({ id, cmd, ...params }) + "\n");
    });
  }

  close() {
    this.conn?.destroy();
  }
}

async function waitForFile(path, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await delay(100);
  }
  return false;
}

async function main() {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true, mode: 0o700 });

  const appDir = join(SCRATCH, "ff-app");
  const profileDir = join(SCRATCH, "ff-profile");
  const sockDir = join(SCRATCH, "sock");
  const sockPath = join(sockDir, "chrome.sock");
  const logPath = join(SCRATCH, "autoconfig.log");
  const waylandSock = `tabtail-s7-${process.pid}`;

  mkdirSync(profileDir, { recursive: true });
  mkdirSync(sockDir, { recursive: true, mode: 0o700 });
  makeFirefoxOverlay(appDir);

  // Local HTTP server collecting telemetry reports from tabs.
  const reports = new Map();
  const waiters = new Map();

  function waitForFreshReport(tag, afterTs, timeoutMs = 8000) {
    return new Promise((resolveWait, rejectWait) => {
      const check = () => {
        const list = reports.get(tag) ?? [];
        const hit = list.find((r) => r.ts > afterTs);
        if (hit) {
          resolveWait(hit);
          return true;
        }
        return false;
      };
      if (check()) return;
      const timer = setTimeout(() => {
        rejectWait(new Error(`Timed out waiting for report from tag=${tag}`));
      }, timeoutMs);
      const arr = waiters.get(tag) ?? [];
      arr.push(() => {
        if (check()) {
          clearTimeout(timer);
          return true;
        }
        return false;
      });
      waiters.set(tag, arr);
    });
  }

  const httpServer = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === "/report") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          const data = JSON.parse(body);
          const list = reports.get(data.tag) ?? [];
          list.push(data);
          reports.set(data.tag, list);
          const arr = waiters.get(data.tag) ?? [];
          waiters.set(
            data.tag,
            arr.filter((fn) => !fn()),
          );
        } catch (_) {}
        res.writeHead(204);
        res.end();
      });
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(makeTestPageHtml());
  });

  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const port = httpServer.address().port;
  const baseUrl = `http://127.0.0.1:${port}/`;

  let kwin = null;
  let ff = null;
  let rpc = null;

  try {
    // 1. Start nested kwin_wayland --virtual (KDE_DEBUG=1 suppresses DrKonqi crash popups on teardown)
    kwin = spawn("kwin_wayland", ["--virtual", "--no-lockscreen", "--socket", waylandSock], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, KDE_DEBUG: "1" },
    });
    const waylandPath = join(process.env.XDG_RUNTIME_DIR, waylandSock);
    if (!(await waitForFile(waylandPath, 10000))) {
      throw new Error(`kwin_wayland socket did not appear at ${waylandPath}`);
    }

    // 2. Start throwaway Firefox 162 inside kwin_wayland --virtual
    ff = spawn(
      join(appDir, "firefox"),
      ["--no-remote", "--profile", profileDir, baseUrl + "?tag=fg"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          WAYLAND_DISPLAY: waylandSock,
          MOZ_ENABLE_WAYLAND: "1",
          TABTAIL_S7_SOCK: sockPath,
          TABTAIL_S7_LOG: logPath,
          TABTAIL_S7_AUTO_GUARD: "1",
        },
      },
    );

    if (!(await waitForFile(sockPath, 20000))) {
      const acLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "(no autoconfig log)";
      throw new Error(`Autoconfig Unix socket did not appear.\nAutoconfig log:\n${acLog}`);
    }

    const mode = statSync(sockPath).mode & 0o777;
    console.log(`[S7] Unix socket created at ${sockPath} with mode 0${mode.toString(8)}`);

    // 3. Connect Option A client & measure ping latency
    rpc = new SocketRpcClient(sockPath);
    await rpc.connect();

    const latencies = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const res = await rpc.call("ping");
      const dt = performance.now() - t0;
      if (!res.ok) throw new Error("ping failed: " + JSON.stringify(res));
      latencies.push(dt);
    }
    latencies.sort((a, b) => a - b);
    const medianMs = latencies[Math.floor(latencies.length / 2)].toFixed(2);
    const p95Ms = latencies[Math.floor(latencies.length * 0.95)].toFixed(2);
    console.log(`[S7] Option A ping latency (20 calls): median=${medianMs}ms p95=${p95Ms}ms`);

    // Wait for foreground tab baseline
    const fgReport = await waitForFreshReport("fg", Date.now());
    console.log("[S7] Foreground tab baseline:", JSON.stringify(fgReport));

    // 4. Test Option A: open a plain background tab, measure baseline (throttled),
    //    then activate via socket RPC (pinned), then test tab switch survival.
    const bgOpen = await rpc.call("openTab", {
      url: baseUrl + "?tag=bg_plain",
      select: false,
    });
    const bgIdx = bgOpen.result.index;
    await delay(500);
    const bgBefore = await waitForFreshReport("bg_plain", Date.now());
    console.log("[S7] Background plain tab (before activation):", JSON.stringify(bgBefore));

    await rpc.call("setTabActive", { index: bgIdx, active: true, pin: true });
    await delay(300);
    const bgAfterA = await waitForFreshReport("bg_plain", Date.now());
    console.log("[S7] Option A activated background tab:", JSON.stringify(bgAfterA));

    // Switch foreground to bgIdx, then back to tab 0 (fg) WITHOUT guard first
    // to verify whether Firefox's tab switcher resets docShellIsActive on switch.
    await rpc.call("setAutoGuard", { enabled: false });
    await rpc.call("selectTab", { index: bgIdx });
    await delay(400);
    await rpc.call("selectTab", { index: 0 });
    await delay(500);
    const bgAfterSwitchNoGuard = await waitForFreshReport("bg_plain", Date.now());
    console.log("[S7] Option A after user tab switch away (NO TabSelect guard):", JSON.stringify(bgAfterSwitchNoGuard));

    // Re-enable guard, re-activate, and switch again to verify guard restores liveness.
    await rpc.call("setAutoGuard", { enabled: true });
    await rpc.call("setTabActive", { index: bgIdx, active: true, pin: true });
    await rpc.call("selectTab", { index: bgIdx });
    await delay(400);
    await rpc.call("selectTab", { index: 0 });
    await delay(500);
    const bgAfterSwitch = await waitForFreshReport("bg_plain", Date.now());
    console.log("[S7] Option A after user tab switch away (WITH TabSelect guard):", JSON.stringify(bgAfterSwitch));

    // Unpin and deactivate bg_plain
    await rpc.call("setTabActive", { index: bgIdx, active: false, pin: true });
    await delay(400);
    const bgAfterDeactivate = await waitForFreshReport("bg_plain", Date.now());
    console.log("[S7] Option A after deactivate:", JSON.stringify(bgAfterDeactivate));

    // 5. Test Option B: open a background tab directly in a "tabtail:s7" group
    //    (without calling setTabActive!), verify autoconfig watcher activates it.
    const grpOpen = await rpc.call("openTab", {
      url: baseUrl + "?tag=bg_group",
      select: false,
      groupLabel: "tabtail:s7",
    });
    const grpIdx = grpOpen.result.index;
    await delay(500);
    const grpActive = await waitForFreshReport("bg_group", Date.now());
    console.log("[S7] Option B agent-group background tab:", JSON.stringify(grpActive));

    // Switch to grpIdx and back to tab 0 (fg)
    await rpc.call("selectTab", { index: grpIdx });
    await delay(400);
    await rpc.call("selectTab", { index: 0 });
    await delay(500);
    const grpAfterSwitch = await waitForFreshReport("bg_group", Date.now());
    console.log("[S7] Option B after user tab switch away:", JSON.stringify(grpAfterSwitch));

    // Ungroup tab and verify it drops back to throttled
    await rpc.call("ungroupTab", { index: grpIdx });
    await delay(500);
    const grpAfterUngroup = await waitForFreshReport("bg_group", Date.now());
    console.log("[S7] Option B after ungroup:", JSON.stringify(grpAfterUngroup));

    const tabList = await rpc.call("listTabs");
    console.log("[S7] Final tabs:", JSON.stringify(tabList.result.tabs));

    if (existsSync(logPath)) {
      console.log("\n--- autoconfig.log ---\n" + readFileSync(logPath, "utf8").trim());
    }
  } finally {
    rpc?.close();
    if (ff && !ff.killed) {
      ff.kill("SIGTERM");
      await delay(1000);
      if (ff.exitCode === null) ff.kill("SIGKILL");
    }
    if (kwin && !kwin.killed) {
      kwin.kill("SIGTERM");
      await delay(2000);
      if (kwin.exitCode === null) kwin.kill("SIGKILL");
    }
    httpServer.close();
    rmSync(SCRATCH, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
