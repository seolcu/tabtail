/**
 * Public MCP tool names and JSON Schemas matching Claude in Chrome's interface
 * (clean-room definitions from docs/design.md Appendix).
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

export interface McpToolDefinition {
  name: McpToolName;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "tabs_context_mcp",
    description:
      "List the tabs in the current agent session's Firefox tab group. Call this first to inspect available tab IDs; set createIfEmpty to true to create a tab group with a blank tab if none exists.",
    inputSchema: {
      type: "object",
      properties: {
        createIfEmpty: {
          type: "boolean",
          description: "Create a new tab group and blank tab if the session has no tabs yet.",
        },
      },
    },
  },
  {
    name: "tabs_create_mcp",
    description: "Create a new blank tab inside the current session's Firefox tab group.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "tabs_close_mcp",
    description: "Close a tab by its tab ID.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Tab ID to close." },
      },
      required: ["tabId"],
    },
  },
  {
    name: "navigate",
    description:
      "Navigate a tab to a URL, or move history 'back' or 'forward'. When tabId is omitted, creates a tab in the session's group and navigates it.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Target URL, or 'back' / 'forward' for history navigation.",
        },
        tabId: {
          type: "number",
          description: "Target tab ID. Optional: creates a new tab in the session group if omitted.",
        },
        force: {
          type: "boolean",
          description: "Discard beforeunload ('Leave site?') prompts when navigating.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "computer",
    description:
      "Perform trusted mouse, keyboard, scroll, wait, hover, zoom, or screenshot actions on a Firefox tab via WebDriver BiDi.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "left_click",
            "right_click",
            "double_click",
            "triple_click",
            "type",
            "key",
            "screenshot",
            "wait",
            "scroll",
            "scroll_to",
            "left_click_drag",
            "zoom",
            "hover",
          ],
          description: "Action to execute.",
        },
        tabId: { type: "number", description: "Target tab ID." },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Viewport [x, y] CSS pixel coordinates.",
        },
        start_coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Drag start [x, y] coordinates for left_click_drag.",
        },
        ref: {
          type: "string",
          description: "Element reference from read_page or find (e.g. 'ref_5').",
        },
        text: {
          type: "string",
          description: "Text to type (for 'type') or key name/chord (for 'key').",
        },
        repeat: {
          type: "number",
          minimum: 1,
          maximum: 100,
          description: "Number of times to repeat a key action (1-100).",
        },
        modifiers: {
          type: "string",
          description: "Modifier keys separated by '+' (e.g. 'ctrl', 'shift+alt').",
        },
        scroll_direction: {
          type: "string",
          enum: ["up", "down", "left", "right"],
          description: "Scroll direction for 'scroll'.",
        },
        scroll_amount: {
          type: "number",
          minimum: 1,
          maximum: 10,
          description: "Number of wheel ticks to scroll (1-10).",
        },
        duration: {
          type: "number",
          minimum: 0,
          maximum: 10,
          description: "Wait duration in seconds (max 10).",
        },
        region: {
          type: "array",
          items: { type: "number" },
          minItems: 4,
          maxItems: 4,
          description: "Crop region [x0, y0, x1, y1] in CSS pixels for 'zoom'.",
        },
        scale: {
          type: "number",
          minimum: 0.1,
          maximum: 1,
          description: "Screenshot scale factor (0.1-1).",
        },
        save_to_disk: {
          type: "string",
          description: "Optional path to save a screenshot image.",
        },
        action_summary: {
          type: "string",
          description: "Short human-readable summary of the action for permission prompts and GIF labels.",
        },
      },
      required: ["action", "tabId"],
    },
  },
  {
    name: "read_page",
    description:
      "Return a compact DOM-derived accessibility tree for the page with stable element refs ([ref_N]). Defaults to depth 15 and max_chars 50000.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID." },
        filter: {
          type: "string",
          enum: ["interactive", "all"],
          description: "Return only interactive controls or all semantic elements.",
        },
        depth: {
          type: "number",
          description: "Maximum tree depth to print (default 15).",
        },
        ref_id: {
          type: "string",
          description: "Optional element ref to scope the tree to a subtree.",
        },
        max_chars: {
          type: "number",
          description: "Maximum output character count (default 50000).",
        },
      },
      required: ["tabId"],
    },
  },
  {
    name: "find",
    description:
      "Find up to 20 matching elements on a page by natural-language query using local word-overlap and semantic ranking.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Description or keywords for the target element." },
        tabId: { type: "number", description: "Target tab ID." },
      },
      required: ["query", "tabId"],
    },
  },
  {
    name: "form_input",
    description:
      "Set the value of a form element identified by ref (input, textarea, select, checkbox, radio) and dispatch input/change events.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Element ref from read_page or find." },
        value: {
          oneOf: [{ type: "string" }, { type: "boolean" }, { type: "number" }],
          description: "Value to assign to the form control.",
        },
        tabId: { type: "number", description: "Target tab ID." },
        action_summary: { type: "string", description: "Optional human-readable summary." },
      },
      required: ["ref", "value", "tabId"],
    },
  },
  {
    name: "get_page_text",
    description:
      "Extract readable plain text from the page, skipping scripts, styles, and hidden elements. Defaults to max_chars 50000.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID." },
        max_chars: {
          type: "number",
          description: "Maximum character length (default 50000).",
        },
      },
      required: ["tabId"],
    },
  },
  {
    name: "javascript_tool",
    description:
      "Execute JavaScript in the page context with REPL semantics and top-level await.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["javascript_exec"],
          description: "Must be 'javascript_exec'.",
        },
        text: { type: "string", description: "JavaScript source code to evaluate." },
        tabId: { type: "number", description: "Target tab ID." },
      },
      required: ["action", "text", "tabId"],
    },
  },
  {
    name: "read_console_messages",
    description:
      "Read browser console messages captured for a tab, with optional regex pattern and error-only filtering.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID." },
        pattern: { type: "string", description: "Optional regex filter on message text." },
        onlyErrors: { type: "boolean", description: "Return only error-level messages." },
        clear: { type: "boolean", description: "Clear stored console messages after reading." },
        limit: { type: "number", description: "Maximum messages to return (default 100)." },
      },
      required: ["tabId"],
    },
  },
  {
    name: "read_network_requests",
    description:
      "Read captured HTTP network requests for a tab. Auth headers/cookies are redacted and logs clear on domain change.",
    inputSchema: {
      type: "object",
      properties: {
        tabId: { type: "number", description: "Target tab ID." },
        urlPattern: { type: "string", description: "Optional substring or regex filter on URL." },
        clear: { type: "boolean", description: "Clear stored requests after reading." },
        limit: { type: "number", description: "Maximum requests to return (default 100)." },
      },
      required: ["tabId"],
    },
  },
  {
    name: "resize_window",
    description: "Resize the Firefox window containing the given tab.",
    inputSchema: {
      type: "object",
      properties: {
        width: { type: "number", description: "Target window width in pixels." },
        height: { type: "number", description: "Target window height in pixels." },
        tabId: { type: "number", description: "Target tab ID." },
      },
      required: ["width", "height", "tabId"],
    },
  },
  {
    name: "file_upload",
    description:
      "Attach local files to a file input identified by ref via BiDi input.setFiles. Refuses credential/config paths and enforces a 10 MB per-call cap.",
    inputSchema: {
      type: "object",
      properties: {
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Absolute paths of local files to upload.",
        },
        ref: { type: "string", description: "Element ref of the file input." },
        tabId: { type: "number", description: "Target tab ID." },
      },
      required: ["paths", "ref", "tabId"],
    },
  },
  {
    name: "upload_image",
    description:
      "Upload a previously captured screenshot (by imageId) to a file input (ref) or drop target (coordinate).",
    inputSchema: {
      type: "object",
      properties: {
        imageId: { type: "string", description: "Screenshot ID (e.g. 'ss_1')." },
        tabId: { type: "number", description: "Target tab ID." },
        ref: { type: "string", description: "Target file input ref." },
        coordinate: {
          type: "array",
          items: { type: "number" },
          minItems: 2,
          maxItems: 2,
          description: "Target drop [x, y] coordinates.",
        },
        filename: { type: "string", description: "Optional filename for the uploaded image." },
      },
      required: ["imageId", "tabId"],
    },
  },
  {
    name: "gif_creator",
    description:
      "Record browser screenshots and actions for a tab group and export them as an animated GIF.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["start_recording", "stop_recording", "export", "clear"],
          description: "Recording lifecycle action.",
        },
        tabId: { type: "number", description: "Target tab ID." },
        download: { type: "boolean", description: "Save exported GIF to disk." },
        filename: { type: "string", description: "Output filename for export." },
        options: {
          type: "object",
          properties: {
            showClickIndicators: { type: "boolean" },
            showDragPaths: { type: "boolean" },
            showActionLabels: { type: "boolean" },
            showProgressBar: { type: "boolean" },
            showWatermark: { type: "boolean" },
            quality: { type: "number", minimum: 1, maximum: 30 },
          },
        },
      },
      required: ["action", "tabId"],
    },
  },
  {
    name: "browser_batch",
    description:
      "Execute a sequence of browser tool calls in one daemon round-trip. Runs sequentially, stops at the first error, and cannot be nested.",
    inputSchema: {
      type: "object",
      properties: {
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string", description: "Tool name to execute." },
              input: { type: "object", description: "Tool input arguments." },
            },
            required: ["name", "input"],
          },
          description: "Ordered list of tool calls.",
        },
      },
      required: ["actions"],
    },
  },
  {
    name: "list_connected_browsers",
    description: "List all Firefox browser instances currently connected to the tabtail daemon.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "select_browser",
    description: "Pin this session to a specific connected browser by its deviceId.",
    inputSchema: {
      type: "object",
      properties: {
        deviceId: { type: "string", description: "Connected browser device ID." },
      },
      required: ["deviceId"],
    },
  },
  {
    name: "switch_browser",
    description:
      "Broadcast a browser selection request to all connected browsers and switch this session to whichever browser responds (waits up to 2 minutes).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];
