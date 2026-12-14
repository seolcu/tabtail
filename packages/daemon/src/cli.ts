import { VERSION } from "@tabtail/shared";
import { runDaemon } from "./daemon.js";
import { runMcpShim } from "./mcp.js";
import { runNativeHost } from "./native-host.js";

const [, , cmd, ...args] = process.argv;

async function main(): Promise<void> {
  switch (cmd) {
    case "daemon":
      await runDaemon(args);
      return;
    case "mcp":
      await runMcpShim(args);
      return;
    case "native-host":
      await runNativeHost();
      return;
    case "--version":
    case "-v":
    case "version":
      console.log(`tabtail ${VERSION}`);
      return;
    default:
      console.error(
        `tabtail ${VERSION}\nUsage: tabtail <daemon|mcp|native-host|--version>`,
      );
      process.exitCode = cmd === "--help" || cmd === "-h" ? 0 : 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
