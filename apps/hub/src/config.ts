import { resolve } from "node:path";

/** Hub settings from the environment (the repo-root .env is loaded by the npm scripts). */
export const config = {
  /** Bind address. On the VPS: the tailnet IP (100.x) or 127.0.0.1 behind `tailscale serve`. */
  host: process.env.HUB_HOST ?? "127.0.0.1",
  port: Number(process.env.HUB_PORT ?? 8700),
  dbPath: resolve(process.env.HUB_DB ?? "data/hub.db"),
  logger: process.env.HUB_LOG !== "0",
  hermesUrl: process.env.HERMES_URL ?? "http://127.0.0.1:8642",
  hermesKey: process.env.HERMES_API_KEY ?? "",
};
