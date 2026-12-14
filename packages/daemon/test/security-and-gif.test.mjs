import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  encodeGif,
  MAX_UPLOAD_BYTES,
  MCP_TOOL_DEFINITIONS,
  MCP_TOOL_NAMES,
  PermissionManager,
  redactHeaders,
  validateUploadPaths,
} from "../dist/index.js";

test("all 20 MCP tools have definitions and schemas", () => {
  assert.equal(MCP_TOOL_NAMES.length, 20);
  assert.equal(MCP_TOOL_DEFINITIONS.length, 20);
  const names = new Set(MCP_TOOL_DEFINITIONS.map((d) => d.name));
  for (const name of MCP_TOOL_NAMES) {
    assert.ok(names.has(name), `Missing definition for ${name}`);
  }
});

test("validateUploadPaths refuses credential paths, symlinks, and >10MB", () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "tabtail-sec-"));
  try {
    mkdirSync(join(fakeHome, ".ssh"), { recursive: true });
    writeFileSync(join(fakeHome, ".ssh", "id_ed25519"), "secret-key");

    const okFile = join(fakeHome, "hello.txt");
    writeFileSync(okFile, "hello world");

    const linkToSsh = join(fakeHome, "innocent.txt");
    symlinkSync(join(fakeHome, ".ssh", "id_ed25519"), linkToSsh);

    const bigFile = join(fakeHome, "big.bin");
    writeFileSync(bigFile, Buffer.alloc(MAX_UPLOAD_BYTES + 1));

    const resOk = validateUploadPaths([okFile], fakeHome);
    assert.equal(resOk.ok, true);

    const resSsh = validateUploadPaths(["~/.ssh/id_ed25519"], fakeHome);
    assert.equal(resSsh.ok, false);

    const resSymlink = validateUploadPaths([linkToSsh], fakeHome);
    assert.equal(resSymlink.ok, false);

    const resBig = validateUploadPaths([bigFile], fakeHome);
    assert.equal(resBig.ok, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("redactHeaders redacts auth/cookie headers case-insensitively", () => {
  const redacted = redactHeaders({
    Authorization: "Bearer secret",
    Cookie: "sid=abc",
    "Content-Type": "application/json",
    "X-Api-Key": "k123",
  });
  assert.equal(redacted.Authorization, "[REDACTED]");
  assert.equal(redacted.Cookie, "[REDACTED]");
  assert.equal(redacted["X-Api-Key"], "[REDACTED]");
  assert.equal(redacted["Content-Type"], "application/json");
});

test("PermissionManager defaults and allow_once/allow_always", () => {
  const pm = new PermissionManager(["example.com"]);
  assert.equal(pm.defaultModeFor("coding"), "skip");
  assert.equal(pm.defaultModeFor("web"), "ask");

  assert.equal(pm.isAllowed("s1", "skip", "danawa.com"), true);
  assert.equal(pm.isAllowed("s1", "allowlist", "example.com"), true);
  assert.equal(pm.isAllowed("s1", "allowlist", "danawa.com"), false);
  assert.equal(pm.isAllowed("s1", "ask", "danawa.com"), false);

  assert.equal(pm.recordDecision("s1", "danawa.com", "allow_once"), true);
  assert.equal(pm.isAllowed("s1", "ask", "danawa.com"), false);

  assert.equal(pm.recordDecision("s1", "danawa.com", "allow_always"), true);
  assert.equal(pm.isAllowed("s1", "ask", "danawa.com"), true);
  assert.equal(pm.isAllowed("s2", "ask", "danawa.com"), false);
});

test("encodeGif produces a valid GIF89a header and trailer", () => {
  const rgba = new Uint8Array(4 * 4 * 4).fill(200);
  const gif = encodeGif([
    { width: 4, height: 4, rgba, delayCs: 20 },
    { width: 4, height: 4, rgba, delayCs: 20 },
  ]);
  assert.equal(Buffer.from(gif.slice(0, 6)).toString("ascii"), "GIF89a");
  assert.equal(gif[gif.length - 1], 0x3b);
});
