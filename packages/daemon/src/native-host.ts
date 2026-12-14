import { VERSION } from "@tabtail/shared";

/**
 * Firefox native messaging host (`tabtail native-host`).
 * Relays 4-byte length-prefixed JSON messages on stdin/stdout between the
 * WebExtension and the per-user `tabtail daemon` Unix socket.
 */
export async function runNativeHost(): Promise<void> {
  process.stderr.write(
    `tabtail native-host ${VERSION}: native messaging relay pending milestone 2\n`,
  );
  process.exitCode = 1;
}
