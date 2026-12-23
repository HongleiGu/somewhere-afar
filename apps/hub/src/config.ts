import { resolve } from "node:path";

/** Hub settings from the environment. Defaults are for local development. */
export const config = {
  /** Bind address. On the VPS: the tailnet IP (100.x) or 127.0.0.1 behind `tailscale serve`. */
  host: process.env.HUB_HOST ?? "127.0.0.1",
  port: Number(process.env.HUB_PORT ?? 8700),
  dbPath: resolve(process.env.HUB_DB ?? "data/hub.db"),
  logger: process.env.HUB_LOG !== "0",
};
