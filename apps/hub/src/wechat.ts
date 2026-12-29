// A WeChat copy of each digest. The hub doesn't speak WeChat itself: it hands the text to a
// command. On the VPS that's Hermes's official weixin plugin (Tencent's iLink Bot API), sending
// with `hermes send`: no LLM, no agent loop, the digest arrives exactly as written.
//
// WeChat is an extra copy, never the only one: the digest is in the app and on ntfy already.
// So a failure is retried a few times, then dropped with a quiet note in Cherry's bubble. The
// usual cause is iLink's session token going stale: it only refreshes when you message the bot.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Store } from "./store.ts";

export type SendText = (text: string) => Promise<void>;

/** Run `cmd` in a shell with the text on stdin. Exit 0 = sent; anything else fails with stderr's tail. */
export function commandSender(cmd: string, timeoutMs = 60_000): SendText {
  const windows = process.platform === "win32";
  return (text) =>
    new Promise((resolve, reject) => {
      // Its own process group on POSIX, so a timeout kills what the shell started too.
      const child = spawn(cmd, { shell: true, detached: !windows, stdio: ["pipe", "ignore", "pipe"] });
      let err = "";
      let done = false;
      const finish = (e?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (e) reject(e);
        else resolve();
      };
      child.stderr.on("data", (d: Buffer) => (err = (err + d.toString()).slice(-500)));
      const timer = setTimeout(() => {
        killTree(child.pid, windows);
        finish(new Error(`killed after ${timeoutMs} ms${err.trim() ? `: ${err.trim()}` : ""}`));
      }, timeoutMs);
      child.on("error", (e) => finish(e));
      child.on("close", (code, signal) =>
        finish(code === 0 ? undefined : new Error(`${signal ? `killed (${signal})` : `exit ${code}`}${err.trim() ? `: ${err.trim()}` : ""}`)),
      );
      child.stdin.on("error", () => {}); // the command may exit before reading; "close" reports it
      child.stdin.end(text);
    });
}

function killTree(pid: number | undefined, windows: boolean) {
  if (pid === undefined) return;
  try {
    if (windows) spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    else process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

export type WeChatOptions = {
  /** True while sends should wait: quiet hours or focus (the notifier's view). */
  hold: () => boolean;
  /** The app's address, for a link back to the digest. */
  appUrl?: string;
  now?: () => Date;
  retryDelayMs?: number;
  maxAttempts?: number;
  /** Digests older than this aren't sent (a first start doesn't replay old ones). */
  maxAgeHours?: number;
  /** Which digest kinds go to WeChat. Default: the paper scout only (the rest carry your todos). */
  kinds?: string[];
  log?: (msg: string, extra?: object) => void;
};

type Pending = { outbox_id: string; digest_id: string; body_md: string };

export class WeChatForwarder {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private unsubscribe: (() => void) | null = null;
  private tries = new Map<string, { n: number; next: number }>();
  private now: () => Date;
  private retryDelayMs: number;
  private maxAttempts: number;
  private kinds: string[];
  private maxAgeMs: number;
  private log: (msg: string, extra?: object) => void;

  constructor(
    private store: Store,
    private send: SendText,
    private opts: WeChatOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.retryDelayMs = opts.retryDelayMs ?? 10 * 60_000;
    this.maxAttempts = opts.maxAttempts ?? 4;
    this.maxAgeMs = (opts.maxAgeHours ?? 24) * 3_600_000;
    this.kinds = opts.kinds?.length ? opts.kinds : ["paper_scout"];
    this.log = opts.log ?? (() => {});
  }

  start(everyMs = 60_000) {
    this.unsubscribe = this.store.subscribe((e) => {
      if (e.type === "outbox.created" || e.type === "user.focus_ended") setImmediate(() => void this.tick());
    });
    this.timer = setInterval(() => void this.tick(), everyMs);
    return this.tick();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.unsubscribe?.();
    await this.running;
  }

  /** One pass. Concurrent calls coalesce into one extra pass. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.pass().catch((e) => this.log("wechat pass failed", { e: String(e) }));
      } while (this.again);
    })().finally(() => (this.running = null));
    return this.running;
  }

  private async pass() {
    if (this.opts.hold()) return;
    const now = this.now().getTime();
    for (const d of this.pending(now)) {
      const t = this.tries.get(d.outbox_id);
      if (t && (t.n >= this.maxAttempts || now < t.next)) continue;
      try {
        await this.send(toWeChat(d.body_md, this.opts.appUrl && `${this.opts.appUrl.replace(/\/+$/, "")}/#/digests/${d.digest_id}`));
      } catch (e) {
        const n = (t?.n ?? 0) + 1;
        this.tries.set(d.outbox_id, { n, next: now + this.retryDelayMs });
        this.log("wechat send failed", { e: String(e), attempt: n });
        if (n >= this.maxAttempts) this.giveUp(String(e));
        continue;
      }
      // Recorded after the send: a crash in between means a rare duplicate, never a lost one.
      this.store.emit("outbox.delivered", { outbox_id: d.outbox_id, channel: "wechat" });
      this.tries.delete(d.outbox_id);
      this.log("sent to wechat", { digest_id: d.digest_id });
    }
  }

  private pending(now: number): Pending[] {
    return this.store.db
      .prepare(
        `SELECT o.outbox_id, d.digest_id, d.body_md FROM outbox o
         JOIN digests d ON o.ref = 'digest:' || d.digest_id
         WHERE o.kind = 'digest' AND o.wechat_at IS NULL AND o.created_at >= ?
           AND d.kind IN (${this.kinds.map(() => "?").join(", ")})
         ORDER BY o.created_at`,
      )
      .all(new Date(now - this.maxAgeMs).toISOString(), ...this.kinds) as Pending[];
  }

  /** One note at a time: while one is still waiting, later failures (or retries after a restart) add none. */
  private giveUp(error: string) {
    if (this.store.db.prepare("SELECT 1 FROM outbox WHERE ref = ? AND acked_at IS NULL").get(WECHAT_NOTE)) return;
    this.store.emit("outbox.created", {
      outbox_id: randomUUID(),
      kind: "info",
      title: "WeChat didn't take the digest",
      body: `Send Cherry any message in WeChat, then the next digest goes through. (${error.slice(0, 300)})`,
      priority: "low",
      ref: WECHAT_NOTE,
    });
  }
}

const WECHAT_NOTE = "wechat:failed";

/** Digest markdown → WeChat text: WeChat shows markdown literally, so keep the words and drop the marks. */
export function toWeChat(md: string, link?: string): string {
  const text = md
    .replace(/\r/g, "")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 $2")
    .replace(/^(\s*)[-*+]\s+/gm, "$1• ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return link ? `${text}\n\nIn the app: ${link}` : text;
}
