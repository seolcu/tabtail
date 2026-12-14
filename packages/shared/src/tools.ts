/**
 * Public MCP tool names matching Claude in Chrome's interface (clean-room).
 * See docs/design.md Appendix for parameters.
 */
export const MCP_TOOL_NAMES = [
  "tabs_context_mcp",
  "tabs_create_mcp",
  "tabs_close_mcp",
  "navigate",
  "computer",
  "read_page",
  "find",
  "form_input",
  "get_page_text",
  "javascript_tool",
  "read_console_messages",
  "read_network_requests",
  "resize_window",
  "file_upload",
  "upload_image",
  "gif_creator",
  "browser_batch",
  "list_connected_browsers",
  "select_browser",
  "switch_browser",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
