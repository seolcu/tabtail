import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

const cliPath = resolve(import.meta.dirname, "../dist/cli.js");

test("tabtail --version prints 0.9.0-dev", () => {
  const out = execFileSync(process.execPath, [cliPath, "--version"], {
    encoding: "utf8",
  }).trim();
  assert.equal(out, "tabtail 0.9.0-dev");
});
