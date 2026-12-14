# Firefox autoconfig

Minimal Firefox autoconfig targeting Firefox release (Fedora 45 ships Firefox 162):

- [tabtail-autoconfig.js](tabtail-autoconfig.js): placed in `<firefox-dir>/defaults/pref/` to load `tabtail.cfg`.
- [tabtail.cfg](tabtail.cfg): placed in `<firefox-dir>/`:
  1. Uses `defaultPref` only (nothing persisted to `prefs.js`) and calls Mozilla's `RemoteControlServers.start()`/`stop()` on demand when `$XDG_RUNTIME_DIR/tabtail/active/<pid>` is fresh, keeping `navigator.webdriver === false` and Firefox's remote-control cue intact.
  2. Implements Spike S7 Option B (zero IPC channel): watches `TabGrouped`, `TabUngrouped`, and `TabSwitchDone` so background tabs inside `tabtail:*` tab groups keep `docShellIsActive = true`.
