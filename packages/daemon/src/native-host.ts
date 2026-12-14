import { spawn } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { defaultNativeSocketPath } from "./daemon.js";

function writeNativeMessage(msg: string): void {
  const payload = Buffer.from(msg, "utf8");
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(header);
  process.stdout.write(payload);
}

async function connectWithAutostart(sockPath: string): Promise<Socket> {
  const tryConnect = (): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const s = createConnection(sockPath);
      s.once("connect", () => resolve(s));
      s.once("error", reject);
    });

  try {
    return await tryConnect();
  } catch {
    // Auto-start detached daemon on first native-host connection.
    const cliEntry = process.argv[1];
    if (cliEntry) {
      const child = spawn(process.execPath, [cliEntry, "daemon"], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
    }
    for (let i = 0; i < 30; i++) {
      await delay(100);
      try {
        return await tryConnect();
      } catch {
        // retry
      }
    }
    throw new Error(`Could not connect to tabtail daemon native socket at ${sockPath}`);
  }
}

/**
 * Firefox native messaging host (`tabtail native-host`).
 * Translates 4-byte LE length-prefixed JSON on stdin/stdout to newline-delimited
 * JSON on the per-user daemon's native Unix socket.
 */
export async function runNativeHost(): Promise<void> {
  const sockPath = process.env.TABTAIL_NATIVE_SOCKET ?? defaultNativeSocketPath();
  const socket = await connectWithAutostart(sockPath);

  let sockBuf = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    sockBuf += chunk;
    let nl: number;
    while ((nl = sockBuf.indexOf("\n")) !== -1) {
      const line = sockBuf.slice(0, nl).trim();
      sockBuf = sockBuf.slice(nl + 1);
      if (line) writeNativeMessage(line);
    }
  });
  socket.on("close", () => process.exit(0));
  socket.on("error", () => process.exit(1));

  let stdinBuf: Buffer = Buffer.alloc(0);
  process.stdin.on("data", (chunk: Buffer) => {
    stdinBuf = Buffer.concat([stdinBuf, chunk]);
    while (stdinBuf.length >= 4) {
      const len = stdinBuf.readUInt32LE(0);
      if (stdinBuf.length < 4 + len) break;
      const body = stdinBuf.subarray(4, 4 + len).toString("utf8");
      stdinBuf = stdinBuf.subarray(4 + len);
      socket.write(body + "\n");
    }
  });
  process.stdin.on("end", () => {
    socket.end();
    process.exit(0);
  });
}
