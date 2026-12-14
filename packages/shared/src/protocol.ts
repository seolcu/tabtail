import type { McpToolName } from "./tools.js";

/** Request sent from a thin `tabtail mcp` shim to the per-user daemon over Unix socket. */
export interface DaemonRequest {
  id: string;
  sessionId: string;
  tool: McpToolName;
  args: Record<string, unknown>;
}

/** Response returned from the per-user daemon to a `tabtail mcp` shim. */
export interface DaemonResponse {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: string;
}

/** Envelope exchanged between the daemon and the WebExtension via `tabtail native-host`. */
export interface ExtensionMessage {
  id: string;
  type: "hello" | "tool" | "event" | "response";
  payload: unknown;
}
