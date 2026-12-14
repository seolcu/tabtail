import { TabtailRelay } from "./relay.js";

const hostsEnv = process.env.TABTAIL_RELAY_HOSTS;
const hosts = hostsEnv
  ? hostsEnv
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean)
  : [process.env.TABTAIL_RELAY_HOST ?? "127.0.0.1"];
const port = Number(process.env.TABTAIL_RELAY_PORT ?? "8787");
const publicBaseUrl = process.env.TABTAIL_RELAY_PUBLIC_URL;
const daemonSecret = process.env.TABTAIL_RELAY_DAEMON_SECRET ?? "";
const adminSecret = process.env.TABTAIL_RELAY_ADMIN_SECRET ?? "";

if (!daemonSecret || !adminSecret) {
  console.error(
    "Missing TABTAIL_RELAY_DAEMON_SECRET or TABTAIL_RELAY_ADMIN_SECRET environment variables.",
  );
  process.exit(1);
}

const relay = new TabtailRelay({
  hosts,
  port,
  daemonSecret,
  adminSecret,
  ...(publicBaseUrl ? { publicBaseUrl } : {}),
});

const info = await relay.start();
process.stderr.write(`tabtail-relay listening on ${hosts.join(", ")}:${info.port} (${info.url})\n`);

const shutdown = (): void => {
  relay.stop();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
