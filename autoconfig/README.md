# Firefox autoconfig

This directory will hold the minimal Firefox autoconfig that:

1. Starts Mozilla's built-in `RemoteControlServers` on demand without setting `navigator.webdriver`.
2. Keeps agent-group background tabs active (`docShellIsActive = true`), using the channel chosen by Spike S7 (see [docs/design.md](../docs/design.md)).
