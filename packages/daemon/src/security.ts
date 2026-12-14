import { appendFileSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ClientKind, PermissionDecision, PermissionMode } from "@tabtail/shared";

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB per call

const SENSITIVE_HOME_REL_PATHS = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".docker",
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
  ".mozilla",
  ".config/mozilla",
  ".config/gcloud",
  ".config/gh",
  ".config/opencode",
  ".config/BraveSoftware",
  ".config/google-chrome",
  ".config/chromium",
  ".claude",
  ".gemini",
  ".local/share/keyrings",
  ".password-store",
];

const SENSITIVE_SYSTEM_PREFIXES = [
  "/etc/shadow",
  "/etc/gshadow",
  "/etc/sudoers",
  "/etc/ssh",
  "/proc",
  "/sys",
  "/dev",
  "/root",
];

function isSubpath(target: string, base: string): boolean {
  const normTarget = resolve(target);
  const normBase = resolve(base);
  return normTarget === normBase || normTarget.startsWith(normBase + "/");
}

export interface UploadValidationResult {
  ok: true;
  resolvedPaths: string[];
  totalBytes: number;
}

export interface UploadValidationError {
  ok: false;
  error: string;
}

/**
 * Validates paths for `file_upload`:
 * - refuses credential/config directories and sensitive system paths (after symlink resolution)
 * - requires regular files
 * - enforces the 10 MB per-call cap
 */
export function validateUploadPaths(
  paths: readonly string[],
  homeDir: string = homedir(),
): UploadValidationResult | UploadValidationError {
  if (!Array.isArray(paths) || paths.length === 0) {
    return { ok: false, error: "file_upload requires at least one file path." };
  }

  const forbiddenBases = [
    ...SENSITIVE_HOME_REL_PATHS.map((rel) => resolve(homeDir, rel)),
    ...SENSITIVE_SYSTEM_PREFIXES.map((p) => resolve(p)),
  ];

  const resolvedPaths: string[] = [];
  let totalBytes = 0;

  for (const rawPath of paths) {
    if (typeof rawPath !== "string" || rawPath.trim() === "") {
      return { ok: false, error: "file_upload path must be a non-empty string." };
    }
    const expanded = rawPath.startsWith("~/") ? join(homeDir, rawPath.slice(2)) : rawPath;
    const candidate = resolve(expanded);

    // Check both raw candidate and realpath (so symlinks into ~/.ssh are also refused).
    for (const base of forbiddenBases) {
      if (isSubpath(candidate, base)) {
        return {
          ok: false,
          error: `Refused upload path "${rawPath}": credential and config paths are blocked.`,
        };
      }
    }

    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      return { ok: false, error: `File not found or inaccessible: "${rawPath}"` };
    }

    for (const base of forbiddenBases) {
      if (isSubpath(real, base)) {
        return {
          ok: false,
          error: `Refused upload path "${rawPath}": resolves into blocked credential/config path.`,
        };
      }
    }

    const st = lstatSync(real);
    if (!st.isFile()) {
      return { ok: false, error: `Upload path is not a regular file: "${rawPath}"` };
    }

    totalBytes += st.size;
    if (totalBytes > MAX_UPLOAD_BYTES) {
      return {
        ok: false,
        error: `Upload exceeds the 10 MB per-call cap (${(totalBytes / (1024 * 1024)).toFixed(2)} MB).`,
      };
    }

    resolvedPaths.push(real);
  }

  return { ok: true, resolvedPaths, totalBytes };
}

const REDACTED_HEADER_NAMES = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-csrf-token",
  "x-xsrf-token",
  "api-key",
]);

/** Redacts sensitive HTTP header values for `read_network_requests`. */
export function redactHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = REDACTED_HEADER_NAMES.has(k.toLowerCase()) ? "[REDACTED]" : v;
  }
  return out;
}

/**
 * Per-client permission engine matching Claude in Chrome's model:
 * - coding agents default to "skip"
 * - web chats default to "ask" (per-site allow once / allow always / deny)
 */
export class PermissionManager {
  private readonly allowAlways = new Map<string, Set<string>>();
  private readonly allowlist = new Set<string>();

  constructor(initialAllowlist: readonly string[] = []) {
    for (const d of initialAllowlist) {
      this.allowlist.add(d.toLowerCase());
    }
  }

  defaultModeFor(clientKind: ClientKind): PermissionMode {
    return clientKind === "web" ? "ask" : "skip";
  }

  isAllowed(
    sessionId: string,
    mode: PermissionMode,
    domain: string,
  ): boolean {
    if (mode === "skip") return true;
    const norm = domain.toLowerCase();
    if (!norm || norm === "about:blank") return true;
    if (mode === "allowlist") {
      return this.allowlist.has(norm);
    }
    return this.allowAlways.get(sessionId)?.has(norm) ?? false;
  }

  recordDecision(
    sessionId: string,
    domain: string,
    decision: PermissionDecision,
  ): boolean {
    if (decision === "deny") return false;
    if (decision === "allow_always" && domain) {
      let set = this.allowAlways.get(sessionId);
      if (!set) {
        set = new Set();
        this.allowAlways.set(sessionId, set);
      }
      set.add(domain.toLowerCase());
    }
    return true;
  }
}

export interface AuditEntry {
  ts: string;
  sessionId: string;
  clientKind: ClientKind;
  tool: string;
  tabId?: number;
  domain?: string;
  ok: boolean;
  durationMs: number;
  error?: string;
}

export class AuditLogger {
  private readonly path: string;

  constructor(logPath?: string) {
    const stateHome =
      process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
    this.path = logPath ?? join(stateHome, "tabtail", "audit.jsonl");
  }

  log(entry: AuditEntry): void {
    try {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      appendFileSync(this.path, JSON.stringify(entry) + "\n", { mode: 0o600 });
    } catch {
      // Never fail a tool call if audit logging cannot write.
    }
  }
}
