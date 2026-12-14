import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function buildDaemon() {
  const outdir = resolve(root, "packages/daemon/dist");
  await mkdir(outdir, { recursive: true });
  await Promise.all([
    build({
      entryPoints: [resolve(root, "packages/daemon/src/cli.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: resolve(outdir, "cli.js"),
      banner: { js: "#!/usr/bin/env node" },
      sourcemap: true,
    }),
    build({
      entryPoints: [resolve(root, "packages/daemon/src/index.ts")],
      bundle: true,
      platform: "node",
      target: "node22",
      format: "esm",
      outfile: resolve(outdir, "index.js"),
      sourcemap: true,
    }),
  ]);
}

async function buildExtension() {
  const extDir = resolve(root, "packages/extension");
  const outdir = resolve(extDir, "dist");
  await mkdir(outdir, { recursive: true });
  await build({
    entryPoints: [
      resolve(extDir, "src/background.ts"),
      resolve(extDir, "src/content.ts"),
      resolve(extDir, "src/popup.ts"),
    ],
    bundle: true,
    platform: "browser",
    target: "firefox142",
    format: "iife",
    outdir,
    sourcemap: true,
  });
  await cp(resolve(extDir, "manifest.json"), resolve(outdir, "manifest.json"));
  await cp(resolve(extDir, "popup.html"), resolve(outdir, "popup.html"));
}

async function buildRelay() {
  const outdir = resolve(root, "packages/relay/dist");
  await mkdir(outdir, { recursive: true });
  await Promise.all([
    build({
      entryPoints: [resolve(root, "packages/relay/src/cli.ts")],
      bundle: true,
      platform: "node",
      target: "node18",
      format: "esm",
      outfile: resolve(outdir, "cli.js"),
      banner: { js: "#!/usr/bin/env node" },
      sourcemap: true,
    }),
    build({
      entryPoints: [resolve(root, "packages/relay/src/index.ts")],
      bundle: true,
      platform: "node",
      target: "node18",
      format: "esm",
      outfile: resolve(outdir, "index.js"),
      sourcemap: true,
    }),
  ]);
}

await Promise.all([buildDaemon(), buildExtension(), buildRelay()]);
console.log("Built daemon, extension, and relay.");
