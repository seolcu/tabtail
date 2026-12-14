#!/usr/bin/env node
/**
 * Full end-to-end test and S5 benchmark for tabtail against a throwaway
 * Firefox 162 profile inside a nested `kwin_wayland --virtual` session.
 *
 * Never touches /usr/lib64/firefox, ~/.mozilla, or the owner's real profiles.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = join(root, "packages/daemon/dist/cli.js");
const extDistPath = join(root, "packages/extension/dist");
const FIREFOX_SYS = "/usr/lib64/firefox";

const SCRATCH = join(
  process.env.XDG_RUNTIME_DIR ?? "/tmp",
  `tabtail-e2e-${process.pid}`,
);

function makeFirefoxOverlay(appDir) {
  mkdirSync(appDir, { recursive: true });
  for (const entry of readdirSync(FIREFOX_SYS)) {
    const src = join(FIREFOX_SYS, entry);
    const dst = join(appDir, entry);
    if (entry === "firefox") {
      copyFileSync(src, dst);
      chmodSync(dst, 0o755);
    } else if (entry === "defaults") {
      mkdirSync(join(dst, "pref"), { recursive: true });
      for (const p of readdirSync(join(src, "pref"))) {
        symlinkSync(join(src, "pref", p), join(dst, "pref", p));
      }
      copyFileSync(
        join(root, "autoconfig/tabtail-autoconfig.js"),
        join(dst, "pref", "tabtail-autoconfig.js"),
      );
    } else {
      symlinkSync(src, dst);
    }
  }
  copyFileSync(join(root, "autoconfig/tabtail.cfg"), join(appDir, "tabtail.cfg"));
}

function makeFixtureHtml() {
  const rows = Array.from({ length: 40 }, (_, i) =>
    `<li><a href="#item-${i}">Item ${i}</a> <button type="button" class="row-btn" onclick="window.__clicks++">Select ${i}</button></li>`,
  ).join("\n");

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>tabtail E2E Fixture</title></head>
<body>
  <main>
    <h1>tabtail Todo &amp; Controls</h1>
    <form id="demo-form" onsubmit="event.preventDefault(); document.getElementById('out').textContent='submitted:' + document.getElementById('search-box').value;">
      <label for="search-box">Search box</label>
      <input id="search-box" type="text" placeholder="Search items" />
      <label><input id="agree" type="checkbox" /> Agree to terms</label>
      <select id="color-sel">
        <option value="blue">Blue</option>
        <option value="orange">Orange</option>
      </select>
      <input id="file-in" type="file" />
      <button id="submit-btn" type="submit">Submit Form</button>
    </form>
    <div id="out">ready</div>
    <button id="click-btn" type="button">Count Click</button>
    <div id="click-out">0</div>
    <ul>${rows}</ul>
  </main>
  <script>
    window.__clicks = 0;
    window.__trustedClicks = 0;
    document.getElementById("click-btn").addEventListener("click", (e) => {
      window.__clicks++;
      if (e.isTrusted) window.__trustedClicks++;
      document.getElementById("click-out").textContent = String(window.__clicks) + ":" + String(window.__trustedClicks);
    });
    document.getElementById("file-in").addEventListener("change", (e) => {
      const names = Array.from(e.target.files || []).map((f) => f.name).join(",");
      document.getElementById("out").textContent = "files:" + names;
    });
    console.log("[tabtail-fixture] loaded");
    fetch("/api/ping", { headers: { Authorization: "Bearer super-secret-token" } }).catch(() => {});
  </script>
</body>
</html>`;
}

async function waitForFile(path, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await delay(100);
  }
  return false;
}

async function installTempExtensionViaBidi(bidiUrl, addonPath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      await new Promise((resolveDone, rejectDone) => {
        const ws = new WebSocket(bidiUrl);
        const timer = setTimeout(() => {
          ws.close();
          rejectDone(new Error("BiDi bootstrap timeout"));
        }, 5000);
        let stage = 0;
        ws.addEventListener("open", () => {
          ws.send(JSON.stringify({ id: 1, method: "session.new", params: { capabilities: {} } }));
        });
        ws.addEventListener("message", (ev) => {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1 && stage === 0) {
            stage = 1;
            ws.send(
              JSON.stringify({
                id: 2,
                method: "webExtension.install",
                params: { extensionData: { type: "path", path: addonPath } },
              }),
            );
          } else if (msg.id === 2) {
            clearTimeout(timer);
            if (msg.type === "error") {
              ws.close();
              rejectDone(new Error(`webExtension.install failed: ${msg.message}`));
              return;
            }
            ws.send(JSON.stringify({ id: 3, method: "session.end", params: {} }));
          } else if (msg.id === 3) {
            ws.close();
            resolveDone();
          }
        });
        ws.addEventListener("error", (e) => {
          clearTimeout(timer);
          rejectDone(e);
        });
      });
      return;
    } catch (err) {
      lastErr = err;
      await delay(300);
    }
  }
  throw new Error(`Could not install temp extension via BiDi: ${String(lastErr)}`);
}

class McpStdioClient {
  constructor(env) {
    this.proc = spawn(process.execPath, [cliPath, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    this.nextId = 1;
    this.pending = new Map();
    this.buf = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const cb = this.pending.get(msg.id);
        if (cb) {
          this.pending.delete(msg.id);
          cb(msg);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectReq(new Error(`MCP timeout for ${method}`));
      }, 20000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolveReq(msg);
      });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async callTool(name, args = {}) {
    const t0 = performance.now();
    const res = await this.request("tools/call", { name, arguments: args });
    const ms = performance.now() - t0;
    return { result: res.result, ms };
  }

  close() {
    this.proc.kill("SIGTERM");
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

async function main() {
  rmSync(SCRATCH, { recursive: true, force: true });
  mkdirSync(SCRATCH, { recursive: true, mode: 0o700 });

  const fakeHome = join(SCRATCH, "home");
  const fakeRuntime = join(SCRATCH, "runtime");
  const appDir = join(SCRATCH, "ff-app");
  const profileDir = join(SCRATCH, "ff-profile");
  const nativeManifestDir = join(fakeHome, ".mozilla", "native-messaging-hosts");
  const wrapperPath = join(SCRATCH, "tabtail-native-host.sh");
  const sockPath = join(fakeRuntime, "tabtail", "daemon.sock");
  const nativeSockPath = join(fakeRuntime, "tabtail", "native.sock");
  const activeDir = join(fakeRuntime, "tabtail", "active");
  const waylandSock = `tabtail-e2e-${process.pid}`;

  mkdirSync(fakeHome, { recursive: true });
  mkdirSync(fakeRuntime, { recursive: true, mode: 0o700 });
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(nativeManifestDir, { recursive: true });
  mkdirSync(activeDir, { recursive: true, mode: 0o700 });
  makeFirefoxOverlay(appDir);

  // Native messaging host wrapper script pointing at our isolated daemon sockets
  writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash\nexport TABTAIL_NATIVE_SOCKET="${nativeSockPath}"\nexport TABTAIL_SOCKET="${sockPath}"\nexport XDG_RUNTIME_DIR="${fakeRuntime}"\nexec "${process.execPath}" "${cliPath}" native-host\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(nativeManifestDir, "io.github.seolcu.tabtail.json"),
    JSON.stringify(
      {
        name: "io.github.seolcu.tabtail",
        description: "tabtail native messaging host (e2e)",
        path: wrapperPath,
        type: "stdio",
        allowed_extensions: ["tabtail@seolcu.github.io"],
      },
      null,
      2,
    ),
  );

  // Local HTTP fixture server
  const httpServer = createHttpServer((req, res) => {
    if (req.url === "/api/ping") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ pong: true }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(makeFixtureHtml());
  });
  await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
  const port = httpServer.address().port;
  const fixtureUrl = `http://127.0.0.1:${port}/`;

  let kwin = null;
  let ff = null;
  let daemon = null;
  let mcp1 = null;
  let mcp2 = null;

  try {
    // 1. Start nested kwin_wayland --virtual (KDE_DEBUG=1 suppresses DrKonqi crash popups on teardown)
    kwin = spawn("kwin_wayland", ["--virtual", "--no-lockscreen", "--socket", waylandSock], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, KDE_DEBUG: "1" },
    });
    const waylandPath = join(process.env.XDG_RUNTIME_DIR, waylandSock);
    assert.ok(await waitForFile(waylandPath, 10000), "kwin_wayland socket appeared");

    // 2. Start isolated tabtail daemon
    const daemonEnv = {
      ...process.env,
      HOME: fakeHome,
      XDG_RUNTIME_DIR: fakeRuntime,
      XDG_STATE_HOME: join(SCRATCH, "state"),
      TABTAIL_SOCKET: sockPath,
      TABTAIL_NATIVE_SOCKET: nativeSockPath,
      TABTAIL_BIDI_URL: "ws://127.0.0.1:9222/session",
    };
    daemon = spawn(process.execPath, [cliPath, "daemon"], {
      stdio: ["ignore", "pipe", "pipe"],
      env: daemonEnv,
    });
    assert.ok(await waitForFile(sockPath, 10000), "daemon.sock appeared");
    assert.ok(await waitForFile(nativeSockPath, 10000), "native.sock appeared");

    // Touch active marker so autoconfig/tabtail.cfg starts RemoteControlServers on localhost:9222
    writeFileSync(join(activeDir, String(process.pid)), String(Date.now()));

    // 3. Start throwaway Firefox 162 inside kwin_wayland --virtual
    //    (symlink wayland socket into fakeRuntime so Firefox finds both Wayland & activeDir!)
    symlinkSync(waylandPath, join(fakeRuntime, waylandSock));
    ff = spawn(
      join(appDir, "firefox"),
      ["--no-remote", "--profile", profileDir, "about:blank"],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          ...process.env,
          HOME: fakeHome,
          XDG_RUNTIME_DIR: fakeRuntime,
          WAYLAND_DISPLAY: waylandSock,
          MOZ_ENABLE_WAYLAND: "1",
        },
      },
    );

    // 4. Install packages/extension/dist as temporary add-on via BiDi
    await installTempExtensionViaBidi("ws://127.0.0.1:9222/session", extDistPath, 20000);
    console.log("[E2E] Installed temporary extension via BiDi");

    // 5. Spawn two concurrent `tabtail mcp` shims (two conversations -> two tab groups)
    mcp1 = new McpStdioClient({ ...daemonEnv, TABTAIL_SESSION_ID: "sess-alpha" });
    mcp2 = new McpStdioClient({ ...daemonEnv, TABTAIL_SESSION_ID: "sess-beta" });

    const init1 = await mcp1.request("initialize", { protocolVersion: "2024-11-05" });
    assert.equal(init1.result.serverInfo.name, "tabtail");

    const listRes = await mcp1.request("tools/list");
    assert.equal(listRes.result.tools.length, 20, "all 20 MCP tools listed");

    // Wait for extension native messaging handshake
    let connected = false;
    for (let i = 0; i < 40; i++) {
      const { result } = await mcp1.callTool("list_connected_browsers");
      const txt = result.content[0]?.text ?? "";
      if (txt.includes("deviceId")) {
        connected = true;
        break;
      }
      await delay(250);
    }
    assert.ok(connected, "Firefox extension connected to daemon via native messaging");
    console.log("[E2E] Extension native-messaging handshake verified");

    // 6. Per-session tab groups
    const ctx1 = await mcp1.callTool("tabs_context_mcp", { createIfEmpty: true });
    const ctx2 = await mcp2.callTool("tabs_context_mcp", { createIfEmpty: true });
    const tab1Match = ctx1.result.content[0].text.match(/tabId (\d+)/);
    const tab2Match = ctx2.result.content[0].text.match(/tabId (\d+)/);
    assert.ok(tab1Match && tab2Match, "both sessions got tabs");
    const tab1 = Number(tab1Match[1]);
    const tab2 = Number(tab2Match[1]);
    assert.notEqual(tab1, tab2, "each session gets its own tab in its own group");
    console.log(`[E2E] Per-session tab groups verified (tab1=${tab1}, tab2=${tab2})`);

    // 7. Navigate tab1 to local fixture
    const navRes = await mcp1.callTool("navigate", { tabId: tab1, url: fixtureUrl });
    assert.ok(!navRes.result.isError, "navigate succeeded");

    // 8. Verify navigator.webdriver === false AND background visibilityState === "visible" (S7!)
    const wdRes = await mcp1.callTool("javascript_tool", {
      action: "javascript_exec",
      tabId: tab1,
      text: "JSON.stringify({ webdriver: navigator.webdriver, visibility: document.visibilityState })",
    });
    assert.ok(!wdRes.result.isError, "javascript_tool succeeded");
    const wdPayload = JSON.parse(wdRes.result.content[0].text.split("\n\nTab Context:")[0]);
    assert.equal(wdPayload.webdriver, false, "navigator.webdriver must stay false");
    assert.equal(wdPayload.visibility, "visible", "S7 Option B keeps background agent tab visible");
    console.log("[E2E] navigator.webdriver=false & background visibility=visible verified!");

    // 9. read_page, find, get_page_text, form_input
    const rpAll = await mcp1.callTool("read_page", { tabId: tab1, filter: "all" });
    const rpText = rpAll.result.content[0].text;
    assert.ok(rpText.includes('textbox "Search box"'), "read_page found Search box");

    const findRes = await mcp1.callTool("find", { tabId: tab1, query: "search box" });
    const findText = findRes.result.content[0].text;
    const searchRef = findText.match(/\[(ref_\d+)\]/)?.[1];
    assert.ok(searchRef, "find returned ref for search box");

    const fiRes = await mcp1.callTool("form_input", {
      tabId: tab1,
      ref: searchRef,
      value: "hello tabtail",
    });
    assert.ok(!fiRes.result.isError, "form_input succeeded");

    const gptRes = await mcp1.callTool("get_page_text", { tabId: tab1 });
    assert.ok(gptRes.result.content[0].text.includes("tabtail Todo"), "get_page_text works");

    // 10. Trusted click via computer.left_click by ref
    const clickFind = await mcp1.callTool("find", { tabId: tab1, query: "Count Click" });
    const clickRef = clickFind.result.content[0].text.match(/\[(ref_\d+)\]/)?.[1];
    assert.ok(clickRef, "found Count Click button ref");
    const clickRes = await mcp1.callTool("computer", {
      action: "left_click",
      tabId: tab1,
      ref: clickRef,
    });
    assert.ok(!clickRes.result.isError, "computer.left_click succeeded");

    const trustedCheck = await mcp1.callTool("javascript_tool", {
      action: "javascript_exec",
      tabId: tab1,
      text: "document.getElementById('click-out').textContent",
    });
    assert.ok(
      trustedCheck.result.content[0].text.startsWith("1:1"),
      `Expected trusted click 1:1, got ${trustedCheck.result.content[0].text}`,
    );
    console.log("[E2E] Trusted BiDi click (isTrusted=true) verified!");

    // 11. Screenshot + GIF creator + upload_image + file_upload security
    await mcp1.callTool("gif_creator", { action: "start_recording", tabId: tab1 });
    const shotRes = await mcp1.callTool("computer", { action: "screenshot", tabId: tab1 });
    assert.equal(shotRes.result.content[0].type, "image");
    const ssId = shotRes.result.content[1].text.match(/id: (ss_\d+)/)?.[1];
    assert.ok(ssId, "screenshot returned ss_N id");

    await mcp1.callTool("computer", { action: "left_click", tabId: tab1, ref: clickRef });
    await mcp1.callTool("gif_creator", { action: "stop_recording", tabId: tab1 });
    const gifPath = join(SCRATCH, "demo.gif");
    const gifRes = await mcp1.callTool("gif_creator", {
      action: "export",
      tabId: tab1,
      download: true,
      filename: gifPath,
    });
    assert.ok(!gifRes.result.isError && existsSync(gifPath), "gif_creator exported valid GIF");

    // file_upload refusal on ~/.ssh + success on temp file
    const fileFind = await mcp1.callTool("find", { tabId: tab1, query: "file" });
    const fileRef = fileFind.result.content[0].text.match(/\[(ref_\d+)\]/)?.[1];
    assert.ok(fileRef, "found file input ref");

    const badUpload = await mcp1.callTool("file_upload", {
      tabId: tab1,
      ref: fileRef,
      paths: ["~/.ssh/id_ed25519"],
    });
    assert.equal(badUpload.result.isError, true, "file_upload refused ~/.ssh");

    const okUploadFile = `/tmp/tabtail-e2e-sample-${process.pid}.txt`;
    writeFileSync(okUploadFile, "tabtail upload test");
    const goodUpload = await mcp1.callTool("file_upload", {
      tabId: tab1,
      ref: fileRef,
      paths: [okUploadFile],
    });
    rmSync(okUploadFile, { force: true });
    assert.ok(!goodUpload.result.isError, `file_upload succeeded on allowed file: ${JSON.stringify(goodUpload.result)}`);

    // upload_image using ssId
    const upImg = await mcp1.callTool("upload_image", {
      tabId: tab1,
      ref: fileRef,
      imageId: ssId,
      filename: "capture.jpg",
    });
    assert.ok(!upImg.result.isError, "upload_image succeeded");

    // 12. Console + Network logs (auth header redacted)
    const consoleRes = await mcp1.callTool("read_console_messages", {
      tabId: tab1,
      pattern: "tabtail-fixture",
    });
    assert.ok(
      consoleRes.result.content[0].text.includes("tabtail-fixture"),
      "read_console_messages captured log",
    );
    const netRes = await mcp1.callTool("read_network_requests", {
      tabId: tab1,
      urlPattern: "/api/ping",
    });
    const netText = netRes.result.content[0].text;
    assert.ok(netText.includes("[REDACTED]") && !netText.includes("super-secret-token"), "auth header redacted");

    // 13. browser_batch (and reject nested)
    const batchRes = await mcp1.callTool("browser_batch", {
      actions: [
        { name: "javascript_tool", input: { action: "javascript_exec", tabId: tab1, text: "1 + 1" } },
        { name: "get_page_text", input: { tabId: tab1, max_chars: 100 } },
      ],
    });
    assert.ok(!batchRes.result.isError, "browser_batch succeeded");
    const nestedBatch = await mcp1.callTool("browser_batch", {
      actions: [{ name: "browser_batch", input: { actions: [] } }],
    });
    assert.equal(nestedBatch.result.isError, true, "nested browser_batch refused");

    // 14. Benchmark against S5 baseline (5 iterations each)
    const bench = async (fn) => {
      const times = [];
      let last;
      for (let i = 0; i < 5; i++) {
        last = await fn();
        times.push(last.ms);
      }
      return { medianMs: Number(median(times).toFixed(1)), last };
    };

    const bJs = await bench(() =>
      mcp1.callTool("javascript_tool", { action: "javascript_exec", tabId: tab1, text: "1" }),
    );
    const bShot = await bench(() =>
      mcp1.callTool("computer", { action: "screenshot", tabId: tab1 }),
    );
    const bClick = await bench(() =>
      mcp1.callTool("computer", { action: "left_click", tabId: tab1, ref: clickRef }),
    );
    const bNav = await bench(() =>
      mcp1.callTool("navigate", { tabId: tab1, url: fixtureUrl }),
    );
    const bReadAll = await bench(() =>
      mcp1.callTool("read_page", { tabId: tab1, filter: "all" }),
    );
    const bReadInt = await bench(() =>
      mcp1.callTool("read_page", { tabId: tab1, filter: "interactive" }),
    );
    const bText = await bench(() => mcp1.callTool("get_page_text", { tabId: tab1 }));
    const bFind = await bench(() =>
      mcp1.callTool("find", { tabId: tab1, query: "search box" }),
    );

    const shotBytes = Math.round((bShot.last.result.content[0].data.length * 3) / 4);
    console.log("\n=== Benchmark (median of 5 calls, full MCP -> daemon -> ext/BiDi -> Firefox 162) ===");
    console.table([
      { Tool: "javascript_tool `1`", tabtail_ms: bJs.medianMs, claude_chrome_S5_ms: 30 },
      { Tool: `screenshot (JPEG ${shotBytes} B)`, tabtail_ms: bShot.medianMs, claude_chrome_S5_ms: 180 },
      { Tool: "left_click (ref)", tabtail_ms: bClick.medianMs, claude_chrome_S5_ms: 100 },
      { Tool: "navigate (local)", tabtail_ms: bNav.medianMs, claude_chrome_S5_ms: 688 },
      { Tool: "read_page (all)", tabtail_ms: bReadAll.medianMs, claude_chrome_S5_ms: 1371 },
      { Tool: "read_page (interactive)", tabtail_ms: bReadInt.medianMs, claude_chrome_S5_ms: 329 },
      { Tool: "get_page_text", tabtail_ms: bText.medianMs, claude_chrome_S5_ms: 140 },
      { Tool: "find 'search box'", tabtail_ms: bFind.medianMs, claude_chrome_S5_ms: 1289 },
    ]);

    // Clean up tabs
    await mcp1.callTool("tabs_close_mcp", { tabId: tab1 });
    await mcp2.callTool("tabs_close_mcp", { tabId: tab2 });
    console.log("[E2E] ALL E2E ASSERTIONS PASSED!");
  } finally {
    mcp1?.close();
    mcp2?.close();
    if (daemon && !daemon.killed) daemon.kill("SIGTERM");
    if (ff && !ff.killed) {
      ff.kill("SIGTERM");
      await delay(800);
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
  console.error("[E2E FAILED]", err);
  process.exitCode = 1;
});
