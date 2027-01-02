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
/** Repo root: relative directories in the root .env are taken from here. */
const ROOT = resolve(import.meta.dirname, "../../..");
const dir = (name: string, fallback: string) => {
  const v = env[name];
  if (v === "") return null; // set but empty: off
  return resolve(ROOT, v ?? fallback);
};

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
  /** The built PWA (apps/client/dist), served at /. Missing = API only. */
  clientDir: dir("CLIENT_DIR", "apps/client/dist"),
  /** A pet pack (manifest.json + sheets, docs/pet-pack.md), served at /pet-set/. Missing = the client draws a stand-in. */
  petSetDir: dir("PET_SET_DIR", "../CharacterForge/characters/cherry_chimera/default/sprites/pet"),
  /** Phone push. Empty topic = push off (toasts still work). Topic name is the secret on ntfy.sh. */
  ntfy: {
    url: env.NTFY_URL ?? "https://ntfy.sh",
    topic: env.NTFY_TOPIC ?? "",
    token: env.NTFY_TOKEN ?? "",
  },
  /** A command that sends its stdin to WeChat (on the VPS: Hermes's weixin plugin). Empty = off. */
  wechatSendCmd: env.WECHAT_SEND_CMD ?? "",
  /** Digest kinds copied to WeChat, comma-separated: paper_scout, day_plan, weekly_review. */
  wechatDigests: (env.WECHAT_DIGESTS ?? "paper_scout").split(",").map((k) => k.trim()).filter(Boolean),
  /** The app's address, for links in messages sent elsewhere (WeChat). */
  appUrl: env.APP_URL ?? "",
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
