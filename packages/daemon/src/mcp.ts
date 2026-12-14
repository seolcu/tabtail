import { randomUUID } from "node:crypto";
import { VERSION } from "@tabtail/shared";

/**
 * Thin stdio MCP shim (`tabtail mcp`).
 * Each coding-agent conversation spawns one shim with a unique session ID so
 * the daemon gives every conversation its own Firefox tab group.
 */
export async function runMcpShim(_args: string[]): Promise<void> {
  const sessionId = randomUUID();
  process.stderr.write(
    `tabtail mcp ${VERSION} (session ${sessionId}): MCP transport pending milestone 2\n`,
  );
  process.exitCode = 1;
}
