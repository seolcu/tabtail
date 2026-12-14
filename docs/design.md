# tabtail: Firefox agent browser, design

Canonical design document for `tabtail` (Phase P1 of `assistant-plan.md`, moved here from
`server/docs/workstations/agent-browser-design.md` on 2026-12-15). A new project, written from
scratch in TypeScript, to replace Claude in Chrome with Firefox; the old Firefox Agent Bridge
(v0.7.6) is reference material only.

## Why (owner, 2026-12-15)

Firefox was left on 2026-12-02 for Claude in Chrome, for two things it does:

1. **Coding agents drive the everyday browser** (Claude Code; OpenCode and agy through
   `--claude-in-chrome-mcp`).
2. **Web chat drives the browser.** In the side panel the owner chats as on claude.ai, says
   "다나와에서 ... 찾아봐", and Claude opens and works the site in the browser. Web chat alone
   only has web search, which often fails on sites that need a real browser.

The replacement has to cover both, in Firefox, for any vendor, with as little gap to Claude in
Chrome as possible, speed and token efficiency included.

Settled by the owner (2026-12-15): public GitHub repo (MIT) with the extension signed on AMO
as **unlisted**; **TypeScript** throughout; **Firefox release** (Fedora RPM).

**Guiding rule (owner, 2026-12-15): follow Claude in Chrome as closely as possible**, in tools,
behaviour and defaults. Where its behaviour is unknown or unclear, test it in Brave (spike S6)
rather than guess, and record what was found here.

## What Firefox offers on its own (checked 2026-12-15)

- **AI chatbot sidebar** (left sidebar: Claude, ChatGPT, Gemini, Le Chat, Copilot): just
  that provider's web page in a sidebar, plus page summary prompts. It cannot click, type or
  navigate. But it is the natural place to show web chat next to the page.
- **Smart Window** (formerly AI Window): Mozilla's own assistant with its own models. Beta,
  US/Canada/France, organizes and summarizes; no source confirms it acts on pages. Not usable
  here now.
- **Remote control for AI assistants**: Firefox's `remote.experimental.dynamicstart.*` prefs,
  whose comment says they were built for AI assistant integrations, start WebDriver BiDi in a
  running browser without marking it as automated (`navigator.webdriver` stays false). Only
  Nightly has the toolbar UI; on release a small autoconfig starts it (as the old bridge did).
- **WebDriver BiDi** in Firefox has what parity needs: trusted input (`input.performActions`),
  `input.setFiles` (Firefox 125), accessibility locators in `browsingContext.locateNodes`
  (Firefox 127), screenshots, prompt events, log and network events. One BiDi session at a time.
- **Containers** (`contextualIdentities`): separate cookie jars per tab. Chrome has nothing like
  this. Considered for isolating web-chat tabs, not used (B2: logged-in profile).

Provider-side alternatives for use 2, for comparison: ChatGPT Work's cloud browser (paid
plans), Gemini auto browse (Chrome only, US), Claude Duet's cloud browser. They need no setup,
but they are vendor-specific, run on datacenter IPs that sites like Danawa may block, and can't
use the owner's logins.

## Architecture

```
coding agent ─stdio─> ffab mcp ─┐                                    ┌─native messaging─> extension (tabs, groups,
(Claude Code, OpenCode, agy)    ├─unix socket─> ffab daemon ─────────┤                    containers, content scripts,
                                │               (one per user)       │                    approval UI)
claude.ai / ChatGPT ─HTTPS─> relay on oci-edge ─outbound WSS (tailnet)┘└─WebDriver BiDi (localhost, only while used)─> Firefox
(Firefox sidebar, any device)   (MCP endpoint + OAuth)
```

(`ffab` in the diagram = `tabtail`.)

- **Daemon**: the only process holding the extension connection and the single BiDi session.
  It multiplexes every client, so several harness sessions and a web chat can work at once.
- **`ffab mcp`**: thin stdio MCP shim per harness session. It sends a session id, so **each
  conversation gets its own tab group**, as in Claude Code. Today OpenCode and agy share one
  group and open a new focused window.
- **Relay** (use 2): a small service on `oci-edge` that serves one remote MCP endpoint
  (Streamable HTTP, OAuth) for the three web chats the owner wants (2026-12-15):
  - claude.ai custom connectors (all paid plans; OAuth or none);
  - ChatGPT developer mode (Plus/Pro; whether write tools work on consumer plans is unclear);
  - Gemini custom apps (gemini.google.com Settings → Connected apps, since about June 2026 per
    third-party guides: web app only, English UI, personal accounts, region-dependent; Google's
    own docs not found yet). The daemon connects *out* to it over
  the tailnet, so no workstation takes inbound traffic, and the relay routes to whichever
  workstation's Firefox is online (pin by device, as `CLAUDE_CHROME_PAIRED_DEVICE_ID` does).
  Claude in Chrome is built the same way (`wss://bridge.claudeusercontent.com`).
- **Use 2 in practice**: open claude.ai or chatgpt.com in Firefox's left AI sidebar (or any
  tab, or the phone app), with the connector enabled: "다나와에서 찾아봐" → the chat calls the
  connector → the work happens in an agent tab group in the owner's Firefox → results come
  back to the chat. Claude Duet can use the same connector.

## Tooling

Minimal TypeScript toolchain targeting Node.js 22+ and Firefox release (Fedora 45 ships Firefox 162):

- **Node.js 22+**: already installed on Fedora 45, providing native ESM, Unix sockets (`node:net`), WebSocket client (for BiDi), and `node:test` with zero runtime dependencies.
- **npm workspaces**: ships with Node, managing `packages/shared`, `packages/daemon`, and `packages/extension` without a separate package manager.
- **TypeScript (`typescript`)**: strict static typechecking (`tsc --noEmit`) across daemon, MCP shim, and extension.
- **esbuild (`esbuild`)**: single-binary bundler compiling the Node CLI/daemon and MV3 WebExtension scripts in milliseconds.
- **`@types/node` & `@types/firefox-webext-browser`**: type definitions for Node 22 stdlib and Firefox's WebExtension APIs (`browser.*`).

## Parity with Claude in Chrome

| Claude in Chrome | Firefox approach | Risk |
|---|---|---|
| 20 MCP tools, names and parameters | Same, clean room from the public tool list (`claude -p --chrome` dump), own descriptions and code | low |
| Tab group per conversation | Session id per client → `tabGroups` (Firefox 139+) | low |
| Real input over CDP | BiDi `input.performActions`, server started through Firefox's own `RemoteControlServers.start()` (S3); synthetic fallback | medium: prefs still experimental, UI Nightly-only |
| Agent tab keeps working while the owner uses another tab | Same placement as Claude Code (inactive tab in the owner's window); the autoconfig watches agent tab groups (`TabGrouped`/`TabUngrouped`/`TabSwitchDone`) and keeps `docShellIsActive = true` with zero IPC channel (S1, S7) | low-medium: ~45-line autoconfig |
| `read_page` | DOM-computed tree in a content script, matching Claude in Chrome's output format (its output looks DOM-derived, S6); engine tree kept as an option (S2) | low |
| `find` with a small hosted model | Local ranking over the tree by default; optional model command | low |
| `file_upload` | BiDi `input.setFiles` with DataTransfer `File` fallback (Firefox 162 release with `isBrowserAutomation: false` + content sandbox can reject `input.setFiles` with `InvalidStateError`); keep refusing credential paths and 10 MB cap | low |
| Dialogs | BiDi prompt events, reported, never auto-answered | low |
| Console and network logs | BiDi `log` / `network` events | low |
| Screenshots, zoom, GIF | BiDi `captureScreenshot` (JPEG, scaled); GIF encoding in the daemon | low |
| `browser_batch` | One round trip through the daemon | low |
| Per-site permission prompts | Modes per client: ask / allowlist / skip; prompts in the extension's popup | low |
| Side panel chat | Relay connector + any web chat (use 2) | medium: public endpoint |
| Several browsers per account | Relay lists online devices | low |
| Workflow recording, shortcuts, scheduled tasks | Out of scope (scheduling lives in `assistant-plan.md`) | n/a |

## Speed and token targets

Measured against Claude in Chrome on Brave **before** building, with one benchmark suite
(TodoMVC, local static fixtures, read-only real sites such as a Danawa search), run from
Claude Code on both:

- per-tool latency p50/p95 no worse than Claude in Chrome (S5 suggests far better is possible: its stdio path goes through Claude's cloud bridge) — **measured on local fixture (`0.8.1-dev`), all tools 4x–130x faster than S5**;
- `read_page` / `get_page_text` / `find` output tokens within 1.1x on the same pages — **open (not yet measured on identical Wikipedia/real pages)**;
- screenshot bytes no larger at the same resolution — **open (not yet measured on identical pages/resolutions)**;
- task success rate at least equal — **open (TodoMVC & Danawa side-by-side suite not yet run)**.

Hop count is the same as Chrome's (MCP shim → daemon → extension or BiDi), the daemon stays
warm, and nothing runs `claude -p` on the hot path.

## Security

- Page text is untrusted (prompt injection). Every tool call is logged locally.
- **Web chat access is off by default**: a toolbar switch turns it on, and it turns itself
  off after idle. While it is off, the relay answers 503.
- Relay auth: OAuth 2.1 (PKCE S256 + bounded DCR, exact `redirect_uri` match on authorize/approve/token, https-or-loopback only, HTML-escaped consent page with strict CSP and `X-Frame-Options: DENY`, per-IP rate limiting on `/oauth/register` and `/oauth/approve`). **Stopgap deviation (`0.9.0-dev`):** new clients are currently approved via a `timingSafeEqual`-checked relay passphrase (`TABTAIL_RELAY_ADMIN_SECRET` in Proton Pass) rather than an interactive prompt inside the local Firefox toolbar popup, so connectors can be authorized headlessly (e.g. from mobile or before Firefox is open) while S4 tests real connector OAuth timeouts; local Firefox popup approval over the daemon tunnel remains a planned upgrade.
- **Every client works in the owner's logged-in profile** (owner, 2026-12-15, as Claude in
  Chrome does), web chats included. Containers are not used. The guard is Claude in Chrome's
  own model: per-site permission prompts (allow once / always) shown in the extension, and a
  skip-all mode per client. Web chats start in ask mode; coding agents keep the mode set for
  them today (`skip_all_permission_checks`).
- Old bridge rules carry over: BiDi only on localhost and only while in use, Firefox's
  remote-control cue never hidden, credential paths refused for uploads, never restart the
  owner's Firefox unasked.
- The relay is a public service: the lab checklist (`updates.md`) applies, with inventory,
  Caddy, Kuma monitor, and update automation.

## Spikes before committing to the design

- **S1 Background tabs**: on Fedora's Firefox, with the agent tab not selected, the window
  unfocused, minimized, or on another virtual desktop: do BiDi screenshots, trusted clicks and
  `requestAnimationFrame` work? If not, compare a separate agent window (what Claude in Chrome
  does for stdio clients) and chrome-privileged options (autoconfig keeping the tab's docshell
  active).
- **S2 Accessibility tree**: DOM-computed vs Firefox's engine (BiDi locators or privileged
  `nsIAccessibilityService`): output size, speed, fidelity on a few real sites.
- **S3 dynamicstart on release**: which Firefox version Fedora ships, whether the prefs still
  exist and behave as in the old bridge.
- **S4 Connectors**: a hello-world remote MCP through `oci-edge` added to claude.ai, ChatGPT
  (developer mode) and Gemini (custom apps), from Korea with the owner's accounts: auth flows
  (one OAuth server for all three), whether write tools are allowed on the owner's ChatGPT
  plan, whether Gemini offers custom apps here, round-trip latency.
- **S5 Baseline**: the benchmark suite on Claude in Chrome, numbers recorded.
- **S6 Claude in Chrome behaviour** (owner allowed testing it): where and how it places tab
  groups (Claude Code vs side panel), group names and colours, what happens when the owner
  closes or drags tabs into a group, permission prompt wording and choices, `action_summary`
  display, `navigate` auto-creating a tab, `file_upload` path rules and 10 MB cap, Screenshot ID
  lifetime, `read_page` 50000-char default and truncation note. Each answer becomes a row in
  the parity table.

## Spike results (2026-12-15, `t16g1`)

Owner allowed experiments to strengthen the plan; `t16g1` is a test machine until its
reinstall. Throwaway profile, Firefox 162.0 (Fedora 45 RPM) in a nested `kwin_wayland --virtual`
session, BiDi from a Node script. Scripts were scratch, not kept.

**S3 dynamicstart on release: present, and Mozilla now ships its own path.** Firefox 162's
`omni.ja` has `remote.experimental.dynamicstart.{enabled,prompt.enabled,banner.enabled,
connectionbanner.enabled}` (default `enabled=false`) plus two new ones,
`container-isolation-enabled` and `force-container` (default false: when on, a remote session is
confined to its own container). A new component `browser/components/remotecontrol/`
(`RemoteControlServers.sys.mjs`, `RemoteControlBanner.sys.mjs`) has `start()`: RemoteAgent
(BiDi) and Marionette, both `isBrowserAutomation: false`, writing Marionette's port to
`~/.firefox-devtools-mcp/instances/<pid>.port` for Mozilla's own MCP. Strings ("Remote control
for AI assistants ... help you browse, fill in forms, and automate repetitive tasks", banners
"Remote control has been turned on", "Disable remote control permanently") are under
`localization/en-US/preview/`, and the toolbar button's code is not in the release build: the UI
is Nightly-only, the machinery is not. Design consequence: the autoconfig calls
`RemoteControlServers.start()/stop()` rather than RemoteAgent internals, so it rides Mozilla's
supported path and gets its banners; drop it once release ships the toolbar button.

**S1 background tabs (BiDi started from the command line; rendering doesn't depend on that):**

| Agent tab | visibility | rAF / 2 s | 100 ms timer / 2 s | screenshot | trusted click + typing |
|---|---|---|---|---|---|
| foreground | visible | 120 | 20 | 25 ms | yes |
| background tab, owner's window | hidden | 1-2 | 2 | 20 ms | yes |
| own window, unfocused | visible | 121 | 20 | 24 ms | yes |
| own window, minimized | hidden | 0 | 2 | 20 ms | yes |
| background tab + `docShellIsActive = true` (privileged) | **visible** | **121** | **20** | - | - |

Input and screenshots work everywhere, but a plain background tab is throttled to about 1 Hz,
which breaks pages that animate, debounce or lazy-load. Setting
`gBrowser.getBrowserForTab(tab).docShellIsActive = true` from chrome code made the background
tab fully live while the owner's tab stayed selected: Claude Code's placement without the
throttling. That needs privileged code (the autoconfig), not just the extension.

**Primitive latency (BiDi, foreground, median):** `script.evaluate` 0.8 ms, screenshot 18.6 ms
(PNG 13 KB, JPEG 22 KB at 0.75 on a near-empty page), trusted click 2.2 ms,
`locateNodes` accessibility 8.2 ms on a tiny page.

**S2 accessibility tree:** walking Firefox's engine tree from the parent process
(`nsIAccessibilityService`, a privileged call) on en.wikipedia.org/wiki/Firefox: 14,856 nodes in
73 ms, 5,971 named lines, 171 kB. BiDi `locateNodes` (accessibility, role link) took 1.9 s for
1,000 links: too slow for `read_page`. Starting the a11y engine keeps it on for the session,
which costs Firefox some speed everywhere. Claude in Chrome's own output looks DOM-derived
(`button "Main menu" [ref_5] type="checkbox"`), so `read_page` follows it with a content-script
tree; the engine tree stays an option.

**S5/S6 Claude in Chrome on Brave (`claude --claude-in-chrome-mcp`, OpenCode's settings,
pinned to this host's Brave), median:**

| Call | Claude in Chrome | Firefox BiDi primitive |
|---|---|---|
| `javascript_tool` `1` | 30 ms | 0.8 ms |
| screenshot | 180 ms (JPEG 1022x681, 10 KB, id `ss_...`) | 18.6 ms |
| left_click | 100 ms | 2.2 ms |
| navigate (local page) | 688 ms | - |
| `tabs_context_mcp` createIfEmpty | 1007 ms | - |
| `read_page` Wikipedia, all | 1371 ms, 50,317 chars (cut at 50,000) | engine walk 81 ms |
| `read_page` interactive | 329 ms, 4,268 chars | - |
| `get_page_text` | 140 ms, 50,284 chars | - |
| `find` "search box" | 1289 ms | - |

The stdio server's calls all go through Claude's cloud bridge even with Brave on the same
machine, which explains most of the gap. Behaviour seen: the agent tab was visible and at
60 fps (its own window), clicks trusted; every result ends with a "Tab Context" block listing the
group's tabs; results carry `<system-reminder>` nudges such as preferring `browser_batch`;
`find` answered "78 elements share words with the query; the 20 closest:" plus refs (a
word-overlap ranking, no model, on this path). Mirror those formats.

**Milestone 2 E2E & benchmark (2026-12-15, `test/e2e-firefox.mjs`):** full stack (`tabtail mcp`
stdio -> `tabtail daemon` -> `tabtail native-host` + WebExtension + BiDi -> Firefox 162.0 in
nested `kwin_wayland --virtual`), median of 5 calls on local interactive fixture:

| Call | `tabtail` (median) | Claude in Chrome S5 (median) |
|---|---|---|
| `javascript_tool` `1` | **7.6 ms** | 30 ms |
| `computer.screenshot` (JPEG, 64.8 KB) | **27 ms** | 180 ms |
| `computer.left_click` (`ref`) | **11 ms** | 100 ms |
| `navigate` (local page) | **23 ms** | 688 ms |
| `read_page` (all) | **11.6 ms** | 1371 ms |
| `read_page` (interactive) | **11.9 ms** | 329 ms |
| `get_page_text` | **5.1 ms** | 140 ms |
| `find` "search box" | **9.7 ms** | 1289 ms |

Verified in the same E2E run: per-conversation tab groups (`tabtail:<session>`),
`navigator.webdriver === false`, background tab `visibilityState === "visible"` (S7 Option B),
trusted BiDi clicks (`isTrusted === true`), `file_upload` `~/.ssh` refusal + allowed upload,
`upload_image` (`ss_1`), `gif_creator` GIF89a export, `read_console_messages`,
`read_network_requests` (`Authorization: [REDACTED]`), and `browser_batch` (nested refused).

**S4 remote MCP relay (partial, 2026-12-15):** `tabtail-relay` is live on `oci-edge` at
`https://tabtail.seolcu.com` (bound to `127.0.0.1` and `100.91.99.24` only, fronted by Caddy,
watched by Uptime Kuma monitors 55–56). Verified live: TLS, OAuth discovery metadata (`200`),
tailnet-only `/ws/daemon` and `/healthz` (`404` publicly), unauthenticated `/mcp` (`401`),
non-https / mismatched `redirect_uri` rejection (`400`), HTML-escaped `/oauth/authorize` with
strict CSP and `X-Frame-Options: DENY`, and `503` when web chat is off. **Still untested:**
connecting the owner's actual `claude.ai`, ChatGPT (developer mode), and Gemini (custom apps)
accounts from Korea, verifying ChatGPT write-tool policy and Gemini custom-app availability,
and measuring live web-chat round-trip latency. Also still open: the rest of S6 (side panel
behaviour, permission prompts).

**S7 privileged channel vs zero-channel autoconfig (2026-12-15, `spikes/s7/`):** tested both
options in a throwaway Firefox 162.0 profile inside nested `kwin_wayland --virtual` (using a
read-only symlink overlay of `/usr/lib64/firefox` so system files stay untouched):

| Case (2 s measurement window) | visibility | rAF / 2 s | 100 ms timer / 2 s |
|---|---|---|---|
| Foreground tab (baseline) | visible | 120 | 19 |
| Plain background tab | hidden | 1 | 2 |
| Option A (`nsIServerSocket.initWithFilename`, mode `0600`) activated | **visible** | **121** | **19** |
| Option A after user switches away (**without** `TabSwitchDone` guard) | hidden | 16 | 4 |
| Option A after user switches away (**with** `TabSwitchDone` guard) | **visible** | **120** | **19** |
| Option A after deactivate | hidden | 2 | 2 |
| Option B (`tabtail:*` group watcher, zero IPC) background tab | **visible** | **120** | **19** |
| Option B after user switches away (`TabSwitchDone` re-asserts) | **visible** | **121** | **19** |
| Option B after `TabUngrouped` | hidden | 2 | 2 |

Findings:
- Firefox's `AsyncTabSwitcher` resets `docShellIsActive = false` whenever the user switches away
  from a tab, so **both** options require a `TabSwitchDone` listener in the autoconfig to keep
  agent tabs live.
- **Option A** works cleanly (`initWithFilename(file, 0o600, -1)` creates a `0600` socket; 20-call
  ping latency 0.26–1.39 ms median; note XPCOM `nsIOutputStream.write` truncates non-ASCII unless
  `TextEncoder` + `nsIBinaryOutputStream` are used).
- **Option B** works identically with **zero IPC channel**: `TabGrouped` activates the tab,
  `TabSwitchDone` keeps it active across foreground switches, and `TabUngrouped` restores normal
  throttling.

**Decision (S7): choose Option B (zero-channel tab-group watcher) for Milestone 2.** Because S2
already chose a content-script DOM tree for `read_page`, Milestone 2 needs no daemon-to-chrome
RPC channel — keeping the privileged surface to a small (~45-line) autoconfig with zero socket
lifecycle or multi-instance collision risk. Option A remains verified in `spikes/s7/` if a later
milestone needs synchronous daemon-to-chrome RPC (e.g. sub-second `RemoteControlServers` toggle
or privileged `nsIAccessibilityService`).

## Milestones

1. **Done** — Spikes S1-S3, S5-S7 and the decision record (this file updated). (S4 waits for `oci-edge` deploy approval.)
2. **Done (local, `0.8.1-dev`)** — Daemon + MCP shim + extension + autoconfig: all 20 tools, per-session tab groups, permission modes, security guards; E2E & benchmark beat S5 targets across every tool (5–27 ms median vs 30–1371 ms on Claude in Chrome); per-run MCP registration verified for Claude Code, OpenCode, and `agy`.
3. **Done (`0.9.0-dev`)** — `packages/relay/` deployed on `oci-edge` (`https://tabtail.seolcu.com`, OAuth 2.1 PKCE/DCR, `/ws/daemon` & `/healthz` tailnet-only, `503` when web chat off, Uptime Kuma monitors 55 & 56), AMO unlisted `.xpi` signed (`0.9.0`), and `t16g1` installed with all 3 harnesses registered (Brave/Claude in Chrome kept as baseline). Ready for live Spike S4 web-chat connector test & `1.0.0` tagging with the owner.
4. **Pending** — AMO unlisted signing, workstation switch (Firefox in, Brave retired), and `1.0.0` tag/release.

## Owner decisions

B1-B4 answered 2026-12-15. **Name: `tabtail`** (B3).

- B1 (2026-12-15): public relay on `oci-edge` for browser control, as designed (OAuth, web
  chat access off by default, auto-off after idle).
- B2 (2026-12-15): logged-in profile for every client, as Claude in Chrome does.
- B4 (2026-12-15): web chats to support: Claude, ChatGPT and Gemini.
- B3 (2026-12-15): **`tabtail`**. Repo: `seolcu/firefox-agent-bridge` renamed to `seolcu/tabtail`
  (plan below); extension id `tabtail@seolcu.github.io`; AMO name "tabtail: browser agent for
  Firefox"; the daemon/CLI command `tabtail` (`tabtail mcp` for the per-session shim).
  Candidates considered, second round:

  | Name | Meaning | Same-name repos |
  |---|---|---|
  | `tabtail` | a fox's tail that follows your tabs | 0 |
  | `gumiho` | 구미호, the nine-tailed fox: many agents, one browser | 22, top 33 stars |
  | `kitfox` | a small fox species | 8, top 7 stars |
  | `foxwire` | the wire between agents and the fox | 3, top 19 stars |
  | `skulk` | a group of foxes is a "skulk" (like a tab group), but the word also means sneaking | 25, top 31 stars |

  First round (GitHub repos with exactly that name, checked 2026-12-15):

  | Name | Meaning | Same-name repos |
  |---|---|---|
  | `foxpaw` | the fox's paw that does the clicking | 3, none with stars |
  | `yeou` | 여우, fox in Korean | 5, none with stars |
  | `tabhand` | a hand for your tabs; not tied to Firefox if it ever grows | 3, top 7 stars |
  | `foxhand` | same idea as `foxpaw` | 1, 17 stars |

  AMO display name "<Name>: browser agent for Firefox": Mozilla's trademark rules allow
  "for Firefox" but not a name that starts with Firefox. Extension id
  `<name>@seolcu.github.io` (new id, so v1 and the new project never collide).

### Repo: keep the contribution graph

Approved by the owner 2026-12-15 (no force push). Owner (2026-12-15): don't delete the old repo; rename `seolcu/firefox-agent-bridge` to the new
name and put the new project there, keeping the GitHub contribution graph.

- Renaming keeps stars, issues and releases, and GitHub redirects the old URL.
- **Don't force-push.** Contributions count only for commits on the default branch; after a
  history rewrite GitHub's docs say the old commits "may" still count, which is not a promise.
  Instead, start the new project as an ordinary commit on top of `main` that removes v1
  ("rewrite from scratch; v1 is tag v0.7.6"). Every old commit stays on `main`, so the graph
  is kept for certain, and the tree is still brand new. (If a separate history is wanted
  during development, merge it in with `git merge --allow-unrelated-histories`; that also
  keeps both.)
- **Done 2026-12-15** (owner's go): `seolcu/firefox-agent-bridge` unarchived and renamed to
  `seolcu/tabtail`, cloned to `~/프로젝트/tabtail`, added to Orca; an Antigravity CLI agent
  (Gemini 4 Neon Medium) started on it with: v1-removal commit, TypeScript skeleton,
  `docs/design.md` as the canonical copy of this file, spike S7. S4 and anything on servers
  stay out until the owner says go.
- Old tags and releases (v0.6.0-v0.7.6) stay. New versions continue from 0.8.0 so tags stay in
  order; 1.0.0 when the benchmark passes.

## Appendix: Claude in Chrome's public tool interface (read 2026-12-15)

Read from the tool definitions Claude Code exposes (Claude Code session on `t16g1`). Names and
parameter names only; write descriptions from scratch (clean-room rule kept from v1).

| Tool | Parameters (required in bold) |
|---|---|
| `tabs_context_mcp` | createIfEmpty |
| `tabs_create_mcp` | none |
| `tabs_close_mcp` | **tabId** |
| `navigate` | **url** (also `back`/`forward`), tabId (optional when standalone: creates the group and tab), force (discard "Leave site?") |
| `computer` | **action** (left_click, right_click, double_click, triple_click, type, key, screenshot, wait, scroll, scroll_to, left_click_drag, zoom, hover), **tabId**, coordinate, start_coordinate, ref, text, repeat (1-100), modifiers, scroll_direction, scroll_amount (1-10), duration (max 10 s), region, scale (0.1-1), save_to_disk, action_summary |
| `read_page` | **tabId**, filter (interactive/all), depth (15), ref_id, max_chars (50000) |
| `find` | **query**, **tabId** (up to 20 matches) |
| `form_input` | **ref**, **value** (string/boolean/number), **tabId**, action_summary |
| `get_page_text` | **tabId**, max_chars (50000) |
| `javascript_tool` | **action** (`javascript_exec`), **text** (REPL semantics, top-level await), **tabId** |
| `read_console_messages` | **tabId**, pattern, onlyErrors, clear, limit (100) |
| `read_network_requests` | **tabId**, urlPattern, clear, limit (100); auth values REDACTED; cleared on domain change |
| `resize_window` | **width**, **height**, **tabId** |
| `file_upload` | **paths**, **ref**, **tabId**; only files shared with the session; 10 MB per call |
| `upload_image` | **imageId**, **tabId**, ref or coordinate, filename |
| `gif_creator` | **action** (start_recording, stop_recording, export, clear), **tabId**, download, filename, options (showClickIndicators, showDragPaths, showActionLabels, showProgressBar, showWatermark, quality 1-30) |
| `browser_batch` | **actions** [{name, input}], sequential, stops at first error, not nestable |
| `list_connected_browsers` | none |
| `select_browser` | **deviceId** |
| `switch_browser` | none (asks every connected browser, waits up to 2 min) |

## Sources (checked 2026-12-15)

- Firefox AI chatbot sidebar: https://support.mozilla.org/en-US/kb/ai-chatbot
- Smart Window: https://www.firefox.com/en-US/smart-window/ ;
  https://blog.mozilla.org/en/firefox/ai-window/
- dynamicstart prefs and the Nightly toggle: https://github.com/arkenfox/user.js/issues/2087 ;
  https://github.com/trycua/cua/issues/2286
- BiDi locateNodes (accessibility locator): https://developer.mozilla.org/en-US/docs/Web/WebDriver/Reference/BiDi/Modules/browsingContext/locateNodes ;
  input.setFiles: https://developer.mozilla.org/en-US/docs/Web/WebDriver/Reference/BiDi/Modules/input/setFiles
- Claude in Chrome side panel as Cowork: https://claude.com/blog/cowork-chrome-side-panel
- claude.ai connector auth: https://claude.com/docs/connectors/building/authentication ;
  https://support.anthropic.com/en/articles/11503834-building-custom-connectors-via-remote-mcp-servers
- ChatGPT developer mode (plan limits disputed): https://help.boomi.com/docs/Atomsphere/Connect/MCPSetup/Connect_chatgpt_setup
- Provider cloud browsers: https://www.simular.ai/alternatives/chatgpt-agent ;
  https://browser-use.com/best-web-agents
- Gemini custom apps (third-party guides; Google's page not found): https://stas.run/en/guides/gemini-custom-mcp-connector ;
  https://tempreon.com/guides/add-mcp-server-to-gemini
- GitHub contributions after history rewrites: https://docs.github.com/en/account-and-profile/how-tos/contribution-settings/troubleshooting-missing-contributions ;
  https://docs.github.com/en/account-and-profile/reference/profile-contributions-reference
- Agent Client Protocol (considered for a local-harness sidebar, not chosen): https://agentclientprotocol.com/get-started/clients
