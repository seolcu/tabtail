import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TabtailDaemon } from "../../daemon/dist/index.js";
import { TabtailRelay } from "../dist/index.js";

test("relay OAuth 2.1 PKCE, 503 when web chat off, and outbound WS tunnel to daemon", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "tabtail-relay-test-"));
  const daemonSecret = randomBytes(16).toString("hex");
  const adminSecret = randomBytes(16).toString("hex");

  const relay = new TabtailRelay({
    host: "127.0.0.1",
    port: 0,
    daemonSecret,
    adminSecret,
  });
  const { url: baseUrl, port } = await relay.start();

  const daemon = new TabtailDaemon({
    socketPath: join(scratch, "daemon.sock"),
    nativeSocketPath: join(scratch, "native.sock"),
    relayUrl: `ws://127.0.0.1:${port}/ws/daemon`,
    relaySecret: daemonSecret,
  });
  await daemon.start();

  // Connect a mock extension over native.sock (starts with webChatEnabled: false)
  const extSock = createConnection(join(scratch, "native.sock"));
  await new Promise((r) => extSock.once("connect", r));
  extSock.setEncoding("utf8");

  let extBuf = "";
  extSock.on("data", (chunk) => {
    extBuf += chunk;
    let nl;
    while ((nl = extBuf.indexOf("\n")) !== -1) {
      const line = extBuf.slice(0, nl).trim();
      extBuf = extBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "request" && msg.action === "tabsContext") {
        extSock.write(
          JSON.stringify({
            id: msg.id,
            type: "response",
            ok: true,
            payload: {
              tabs: [{ tabId: 42, title: "Mock Tab", url: "https://example.com", active: false }],
            },
          }) + "\n",
        );
      }
    }
  });

  extSock.write(
    JSON.stringify({
      id: "hello",
      type: "hello",
      payload: { deviceId: "ff-test-dev", version: "0.9.0-dev", webChatEnabled: false },
    }) + "\n",
  );

  try {
    await delay(300);

    // 1. Discovery metadata
    const prm = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json();
    assert.equal(prm.resource, `${baseUrl}/mcp`);

    const asm = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
    assert.equal(asm.token_endpoint, `${baseUrl}/oauth/token`);

    // 2. Dynamic Client Registration + PKCE S256
    const reg = await (
      await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "claude.ai test",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        }),
      })
    ).json();
    assert.ok(reg.client_id);

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");

    // Wrong admin_secret must be rejected (403)
    const badApprove = await fetch(`${baseUrl}/oauth/approve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: reg.client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: challenge,
        admin_secret: "wrong",
      }),
    });
    assert.equal(badApprove.status, 403);

    const approve = await (
      await fetch(`${baseUrl}/oauth/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: reg.client_id,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          code_challenge: challenge,
          admin_secret: adminSecret,
        }),
      })
    ).json();
    assert.ok(approve.code);

    const tok = await (
      await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          code: approve.code,
          code_verifier: verifier,
        }),
      })
    ).json();
    assert.ok(tok.access_token);

    // 3. Unauthenticated /mcp -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    assert.equal(unauth.status, 401);

    // 4. Authenticated tools/list -> 20 tools
    const listResp = await (
      await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${tok.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      })
    ).json();
    assert.equal(listResp.result.tools.length, 20);

    // 5. Security invariant (B1): while webChatEnabled=false, tools/call MUST return 503
    const offResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tok.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "tabs_context_mcp", arguments: {} },
      }),
    });
    assert.equal(offResp.status, 503);

    // 6. Toggle webChatEnabled=true from extension -> tools/call succeeds through outbound tunnel!
    extSock.write(
      JSON.stringify({
        id: "ev1",
        type: "event",
        action: "webChatToggled",
        payload: { enabled: true },
      }) + "\n",
    );
    await delay(200);

    const onResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${tok.access_token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "tabs_context_mcp", arguments: {} },
      }),
    });
    assert.equal(onResp.status, 200);
    const onJson = await onResp.json();
    assert.ok(onJson.result.content[0].text.includes("tabId 42"));

    // 7. Health endpoint
    const health = await (await fetch(`${baseUrl}/healthz`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.daemons, 1);
    assert.equal(health.webChatEnabled, true);
  } finally {
    extSock.destroy();
    daemon.stop();
    relay.stop();
    rmSync(scratch, { recursive: true, force: true });
  }
});
