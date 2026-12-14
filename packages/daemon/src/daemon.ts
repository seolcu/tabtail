import { mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { VERSION } from "@tabtail/shared";

export function defaultSocketPath(): string {
  const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/tmp/tabtail-${process.getuid?.() ?? 0}`;
  return join(runtimeDir, "tabtail", "daemon.sock");
}

/**
 * Per-user daemon holding the extension native-messaging connection and the
 * single Firefox WebDriver BiDi session, multiplexing all `tabtail mcp` shims
 * and (in milestone 3) the remote relay.
 */
export async function runDaemon(_args: string[]): Promise<void> {
  const socketPath = process.env.TABTAIL_SOCKET ?? defaultSocketPath();
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  rmSync(socketPath, { force: true });

  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.end(JSON.stringify({ ok: false, error: "tabtail daemon not implemented yet" }) + "\n");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });

  process.stderr.write(`tabtail daemon ${VERSION} listening on ${socketPath}\n`);

  const shutdown = (): void => {
    server.close();
    rmSync(socketPath, { force: true });
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
