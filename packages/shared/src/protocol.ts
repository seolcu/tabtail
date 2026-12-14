import type { McpToolName } from "./tools.js";

export type ClientKind = "coding" | "web";
export type PermissionMode = "ask" | "allowlist" | "skip";

/** Standard MCP content block returned by tools/call. */
export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface McpToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

/** Tab summary shown in Tab Context blocks and extension responses. */
export interface TabSummary {
  tabId: number;
  title: string;
  url: string;
  active: boolean;
  groupId?: number;
  groupTitle?: string;
}

/** Connected browser instance metadata. */
export interface ConnectedBrowserInfo {
  deviceId: string;
  name: string;
  extensionVersion: string;
  connectedAt: number;
  webChatEnabled: boolean;
}

/** Request sent from a `tabtail mcp` shim (or relay) to `tabtail daemon` over Unix socket. */
export interface DaemonRequest {
  id: string;
  sessionId: string;
  clientKind?: ClientKind;
  permissionMode?: PermissionMode;
  deviceId?: string;
  tool: McpToolName;
  args: Record<string, unknown>;
}

/** Response returned from `tabtail daemon` to a `tabtail mcp` shim (or relay). */
export interface DaemonResponse {
  id: string;
  ok: boolean;
  result?: McpToolResult;
  error?: string;
}

/** Envelope exchanged between the daemon and the WebExtension via `tabtail native-host`. */
export interface ExtensionMessage {
  id: string;
  type: "hello" | "request" | "response" | "event";
  action?: string;
  payload?: unknown;
  ok?: boolean;
  error?: string;
}

/** Permission prompt decision returned by the extension popup. */
export type PermissionDecision = "allow_once" | "allow_always" | "deny";
