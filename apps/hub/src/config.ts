import { resolve } from "node:path";
import { parseQuiet, type NotifyConfig } from "./notifier.ts";

const env = process.env;
const num = (name: string, fallback: number) => {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number, got "${v}"`);
  return n;
};
const timezone = env.HUB_TZ ?? "Europe/London";

/** Hub settings from the environment (the repo-root .env is loaded by the npm scripts). */
export const config = {
  /** Bind address. On the VPS: the tailnet IP (100.x) or 127.0.0.1 behind `tailscale serve`. */
  host: process.env.HUB_HOST ?? "127.0.0.1",
  port: Number(process.env.HUB_PORT ?? 8700),
  dbPath: resolve(process.env.HUB_DB ?? "data/hub.db"),
  logger: process.env.HUB_LOG !== "0",
  hermesUrl: process.env.HERMES_URL ?? "http://127.0.0.1:8642",
  hermesKey: process.env.HERMES_API_KEY ?? "",
  timezone,
  /** Phone push. Empty topic = push off (toasts still work). Topic name is the secret on ntfy.sh. */
  ntfy: {
    url: env.NTFY_URL ?? "https://ntfy.sh",
    topic: env.NTFY_TOPIC ?? "",
    token: env.NTFY_TOKEN ?? "",
  },
  notify: {
    timezone,
    quiet: parseQuiet(env.NOTIFY_QUIET ?? "23:00-08:00"),
    presenceMinutes: num("NOTIFY_PRESENCE_MINUTES", 7),
    batchSeconds: num("NOTIFY_BATCH_SECONDS", 120),
    urgentEscalateMinutes: num("NOTIFY_URGENT_ESCALATE_MINUTES", 10),
    urgentRepeatMinutes: num("NOTIFY_URGENT_REPEAT_MINUTES", 30),
    ...(env.NOTIFY_CLICK_URL && { clickUrl: env.NOTIFY_CLICK_URL }),
  } satisfies NotifyConfig,
};
