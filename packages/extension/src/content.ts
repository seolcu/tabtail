/**
 * tabtail content script: clean-room DOM accessibility tree (`read_page`),
 * local element ranking (`find`), readable text (`get_page_text`), form
 * filling (`form_input`), ref geometry, and image upload helpers.
 */

const refToElement = new Map<string, Element>();
const elementToRef = new WeakMap<Element, string>();
let nextRefNum = 1;

function getOrAssignRef(el: Element): string {
  const existing = elementToRef.get(el);
  if (existing) {
    refToElement.set(existing, el);
    return existing;
  }
  const ref = `ref_${nextRefNum++}`;
  elementToRef.set(el, ref);
  refToElement.set(ref, el);
  return ref;
}

function resolveRef(ref: string): Element {
  const el = refToElement.get(ref);
  if (!el || !el.isConnected) {
    throw new Error(`Element "${ref}" not found or no longer in the document. Call read_page or find again.`);
  }
  return el;
}

const INTERACTIVE_TAGS = new Set([
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "details",
  "option",
]);

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "checkbox",
  "radio",
  "combobox",
  "listbox",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "slider",
  "spinbutton",
]);

const SKIP_TAGS = new Set([
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "path",
  "meta",
  "link",
  "head",
  "br",
  "hr",
]);

function isFileInput(el: Element): boolean {
  return (
    el.tagName.toLowerCase() === "input" &&
    (el as HTMLInputElement).type?.toLowerCase() === "file"
  );
}

function isVisible(el: Element): boolean {
  if (isFileInput(el)) return true; // Keep hidden file inputs for file_upload
  if (el.getAttribute("aria-hidden") === "true") return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  if (Number(style.opacity) === 0 && !INTERACTIVE_TAGS.has(el.tagName.toLowerCase())) {
    return false;
  }
  return true;
}

function computeRole(el: Element): string {
  const explicit = el.getAttribute("role")?.trim().toLowerCase();
  if (explicit) return explicit;
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "a":
      return el.hasAttribute("href") ? "link" : "generic";
    case "button":
      return "button";
    case "input": {
      const type = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "submit" || type === "button" || type === "reset") return "button";
      if (type === "search") return "searchbox";
      if (type === "range") return "slider";
      if (type === "number") return "spinbutton";
      if (type === "file") return "button";
      return "textbox";
    }
    case "textarea":
      return "textbox";
    case "select":
      return "combobox";
    case "option":
      return "option";
    case "img":
      return "img";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "header":
      return "banner";
    case "footer":
      return "contentinfo";
    case "form":
      return "form";
    case "ul":
    case "ol":
      return "list";
    case "li":
      return "listitem";
    case "table":
      return "table";
    case "tr":
      return "row";
    case "th":
      return "columnheader";
    case "td":
      return "cell";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    default:
      return "generic";
  }
}

function isInteractive(el: Element, role: string): boolean {
  const tag = el.tagName.toLowerCase();
  if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role)) return true;
  if (el.hasAttribute("onclick") || el.getAttribute("contenteditable") === "true") return true;
  const tabIndex = el.getAttribute("tabindex");
  if (tabIndex !== null && tabIndex !== "-1") return true;
  return false;
}

function cleanText(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function computeName(el: Element): string {
  const ariaLabel = el.getAttribute("aria-label");
  if (ariaLabel) return cleanText(ariaLabel);

  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .map(cleanText)
      .filter(Boolean);
    if (parts.length > 0) return parts.join(" ");
  }

  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    if (el.id) {
      const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
      if (lbl?.textContent) return cleanText(lbl.textContent);
    }
    const parentLabel = el.closest("label");
    if (parentLabel?.textContent) return cleanText(parentLabel.textContent);
    if ("placeholder" in el && el.placeholder) return cleanText(el.placeholder);
    if (el instanceof HTMLInputElement && (el.type === "submit" || el.type === "button") && el.value) {
      return cleanText(el.value);
    }
  }

  const alt = el.getAttribute("alt");
  if (alt) return cleanText(alt);

  const title = el.getAttribute("title");
  if (title) return cleanText(title);

  // Direct text content (keep concise)
  let directText = "";
  for (const child of el.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      directText += child.textContent ?? "";
    }
  }
  const cleanedDirect = cleanText(directText);
  if (cleanedDirect) return cleanedDirect.slice(0, 140);

  if (isInteractive(el, computeRole(el)) || /^h[1-6]$/i.test(el.tagName)) {
    const full = cleanText(el.textContent ?? "");
    if (full) return full.slice(0, 140);
  }
  return "";
}

function formatElementLine(el: Element, role: string, name: string, ref: string): string {
  const parts: string[] = [role];
  if (name) {
    parts.push(JSON.stringify(name));
  }
  parts.push(`[${ref}]`);

  if (el instanceof HTMLInputElement) {
    if (el.type) parts.push(`type=${JSON.stringify(el.type)}`);
    if (el.type === "checkbox" || el.type === "radio") {
      if (el.checked) parts.push("checked");
    } else if (el.value && el.type !== "password") {
      parts.push(`value=${JSON.stringify(el.value.slice(0, 80))}`);
    }
    if (el.disabled) parts.push("disabled");
  } else if (el instanceof HTMLTextAreaElement) {
    if (el.value) parts.push(`value=${JSON.stringify(el.value.slice(0, 80))}`);
  } else if (el instanceof HTMLSelectElement) {
    const sel = el.options[el.selectedIndex]?.textContent?.trim();
    if (sel) parts.push(`value=${JSON.stringify(sel.slice(0, 60))}`);
  } else if (el instanceof HTMLAnchorElement && el.href) {
    const href = el.getAttribute("href") ?? "";
    if (href && !href.startsWith("javascript:")) {
      parts.push(`href=${JSON.stringify(href.slice(0, 100))}`);
    }
  }

  const expanded = el.getAttribute("aria-expanded");
  if (expanded === "true" || expanded === "false") {
    parts.push(`expanded=${expanded}`);
  }
  return parts.join(" ");
}

function readPage(params: {
  filter?: string;
  depth?: number;
  ref_id?: string;
  max_chars?: number;
}): { text: string } {
  const filter = params.filter === "interactive" ? "interactive" : "all";
  const maxDepth = typeof params.depth === "number" ? params.depth : 15;
  const maxChars = typeof params.max_chars === "number" ? params.max_chars : 50000;
  const root = params.ref_id ? resolveRef(params.ref_id) : document.body ?? document.documentElement;

  const lines: string[] = [];
  let chars = 0;
  let truncated = false;

  const walk = (el: Element, printedDepth: number): void => {
    if (truncated) return;
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return;
    if (!isVisible(el)) return;

    const role = computeRole(el);
    const interactive = isInteractive(el, role);
    const name = computeName(el);

    const shouldPrint =
      filter === "interactive"
        ? interactive
        : interactive || role !== "generic" || name.length > 0;

    let nextDepth = printedDepth;
    if (shouldPrint) {
      if (printedDepth > maxDepth) return;
      const ref = getOrAssignRef(el);
      const line = `${"  ".repeat(printedDepth)}${formatElementLine(el, role, name, ref)}`;
      if (chars + line.length + 1 > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
      chars += line.length + 1;
      nextDepth = printedDepth + 1;
    }

    for (const child of el.children) {
      walk(child, nextDepth);
      if (truncated) return;
    }
  };

  if (root) {
    walk(root, 0);
  }

  let output = lines.join("\n");
  if (truncated) {
    output += `\n\n[Truncated at ${maxChars} chars. Use filter="interactive", a smaller depth, or ref_id to inspect a subtree.]`;
  }
  return { text: output || "(empty page)" };
}

function findElements(query: string): { text: string } {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9가-힣]+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    return { text: "Empty query." };
  }

  const scored: Array<{ score: number; line: string }> = [];
  const all = document.body ? document.body.querySelectorAll("*") : [];

  for (const el of all) {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag) || !isVisible(el)) continue;
    const role = computeRole(el);
    const interactive = isInteractive(el, role);
    const name = computeName(el);
    if (!interactive && role === "generic" && !name) continue;

    const haystack = [
      role,
      name,
      el.getAttribute("placeholder") ?? "",
      el.getAttribute("aria-label") ?? "",
      el.getAttribute("title") ?? "",
      el.getAttribute("name") ?? "",
      el.id ?? "",
      el.getAttribute("type") ?? "",
    ]
      .join(" ")
      .toLowerCase();

    let score = 0;
    for (const tok of tokens) {
      if (haystack.includes(tok)) {
        score += 2;
        if (name.toLowerCase().includes(tok)) score += 3;
        if (role === tok) score += 2;
      }
    }
    if (score > 0) {
      if (interactive) score += 2;
      const ref = getOrAssignRef(el);
      scored.push({ score, line: formatElementLine(el, role, name, ref) });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) {
    return { text: `No elements matched "${query}".` };
  }

  const top = scored.slice(0, 20);
  const header =
    scored.length > 20
      ? `${scored.length} elements share words with the query; the 20 closest:`
      : `${scored.length} element(s) matched:`;
  return { text: `${header}\n${top.map((t) => t.line).join("\n")}` };
}

function getPageText(maxChars = 50000): { text: string } {
  const root =
    document.querySelector("main") ??
    document.querySelector("article") ??
    document.body ??
    document.documentElement;
  const raw = (root?.innerText ?? root?.textContent ?? "").replace(/\n{3,}/g, "\n\n").trim();
  if (raw.length <= maxChars) {
    return { text: raw || "(no visible text)" };
  }
  return {
    text: `${raw.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars]`,
  };
}

function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) {
    setter.call(el, value);
  } else {
    el.value = value;
  }
}

function formInput(ref: string, value: unknown): { text: string } {
  const el = resolveRef(ref);
  if (el instanceof HTMLInputElement) {
    const type = el.type.toLowerCase();
    if (type === "checkbox" || type === "radio") {
      el.checked = Boolean(value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { text: `Set ${ref} (${type}) checked=${el.checked}.` };
    }
    el.focus();
    setNativeValue(el, String(value ?? ""));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { text: `Set ${ref} value.` };
  }
  if (el instanceof HTMLTextAreaElement) {
    el.focus();
    setNativeValue(el, String(value ?? ""));
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { text: `Set ${ref} textarea value.` };
  }
  if (el instanceof HTMLSelectElement) {
    const target = String(value ?? "");
    let matched = false;
    for (const opt of el.options) {
      if (opt.value === target || opt.textContent?.trim() === target) {
        el.value = opt.value;
        matched = true;
        break;
      }
    }
    if (!matched) el.value = target;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { text: `Selected "${el.value}" on ${ref}.` };
  }
  if (el instanceof HTMLElement && el.isContentEditable) {
    el.focus();
    el.textContent = String(value ?? "");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return { text: `Updated contenteditable ${ref}.` };
  }
  throw new Error(`Element ${ref} (${el.tagName}) is not a form input.`);
}

function getRefCenter(ref: string): { x: number; y: number } {
  const el = resolveRef(ref);
  el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  const rect = el.getBoundingClientRect();
  return {
    x: Math.round(rect.left + rect.width / 2),
    y: Math.round(rect.top + rect.height / 2),
  };
}

function setInputFiles(params: {
  ref: string;
  files: Array<{ name: string; data: string; mimeType: string }>;
}): { text: string } {
  const el = resolveRef(params.ref);
  if (!(el instanceof HTMLInputElement) || el.type !== "file") {
    throw new Error(`Element ${params.ref} is not a file input.`);
  }
  const dt = new DataTransfer();
  for (const f of params.files) {
    const bin = atob(f.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    dt.items.add(new File([bytes], f.name, { type: f.mimeType || "application/octet-stream" }));
  }
  el.files = dt.files;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return { text: `Attached ${params.files.length} file(s) to ${params.ref}.` };
}

function uploadImage(params: {
  data: string;
  mimeType: string;
  ref?: string;
  coordinate?: [number, number];
  filename: string;
}): { text: string } {
  const bin = atob(params.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const file = new File([bytes], params.filename, { type: params.mimeType });
  const dt = new DataTransfer();
  dt.items.add(file);

  if (params.ref) {
    const el = resolveRef(params.ref);
    if (el instanceof HTMLInputElement && el.type === "file") {
      el.files = dt.files;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return { text: `Uploaded image "${params.filename}" to ${params.ref}.` };
    }
    el.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
    return { text: `Dropped image "${params.filename}" on ${params.ref}.` };
  }

  if (params.coordinate && params.coordinate.length === 2) {
    const target = document.elementFromPoint(params.coordinate[0], params.coordinate[1]) ?? document.body;
    target.dispatchEvent(
      new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }),
    );
    return {
      text: `Dropped image "${params.filename}" at (${params.coordinate[0]}, ${params.coordinate[1]}).`,
    };
  }

  throw new Error("upload_image requires either ref or coordinate.");
}

browser.runtime.onMessage.addListener((message: unknown) => {
  if (typeof message !== "object" || message === null) return undefined;
  const req = message as { method?: string; params?: Record<string, unknown> };
  if (!req.method) return undefined;

  try {
    const p = req.params ?? {};
    switch (req.method) {
      case "ping":
        return Promise.resolve({ ok: true });
      case "read_page":
        return Promise.resolve(
          readPage(p as { filter?: string; depth?: number; ref_id?: string; max_chars?: number }),
        );
      case "find":
        return Promise.resolve(findElements(String(p.query ?? "")));
      case "get_page_text":
        return Promise.resolve(
          getPageText(typeof p.max_chars === "number" ? p.max_chars : 50000),
        );
      case "form_input":
        return Promise.resolve(formInput(String(p.ref ?? ""), p.value));
      case "scroll_to": {
        const el = resolveRef(String(p.ref ?? ""));
        el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        return Promise.resolve({ text: `Scrolled ${String(p.ref)} into view.` });
      }
      case "getRefCenter":
        return Promise.resolve(getRefCenter(String(p.ref ?? "")));
      case "markRef": {
        const el = resolveRef(String(p.ref ?? ""));
        el.setAttribute(String(p.attr ?? "data-tabtail-upload"), String(p.value ?? "1"));
        return Promise.resolve({ ok: true });
      }
      case "setInputFiles":
        return Promise.resolve(
          setInputFiles(
            p as { ref: string; files: Array<{ name: string; data: string; mimeType: string }> },
          ),
        );
      case "upload_image":
        return Promise.resolve(
          uploadImage(
            p as {
              data: string;
              mimeType: string;
              ref?: string;
              coordinate?: [number, number];
              filename: string;
            },
          ),
        );
      default:
        return Promise.reject(new Error(`Unknown content method: ${req.method}`));
    }
  } catch (err) {
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
});
