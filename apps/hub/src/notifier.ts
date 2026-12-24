import type { NotifierStatus } from "@afar/protocol";
import type { Store } from "./store.ts";

type Row = Record<string, unknown>;

// ---------------------------------------------------------------- push channel

export type PushMessage = { title: string; message: string; urgent: boolean; click?: string };

/** Something that can buzz the phone. ntfy today; the interface keeps Web Push etc. possible. */
export interface Pusher {
  readonly name: "ntfy";
  send(m: PushMessage): Promise<void>;
}

/** ntfy JSON publish (POST to the server root). Works for ntfy.sh and a self-hosted server alike. */
export class NtfyPusher implements Pusher {
  readonly name = "ntfy";
  constructor(
    private url: string,
    private topic: string,
    private token = "",
  ) {}

  async send(m: PushMessage) {
    const res = await fetch(this.url.replace(/\/+$/, ""), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.token && { authorization: `Bearer ${this.token}` }),
      },
      body: JSON.stringify({
        topic: this.topic,
        title: m.title,
        message: m.message,
        priority: m.urgent ? 5 : 3,
        tags: [m.urgent ? "rotating_light" : "cherry_blossom"],
        ...(m.click && { click: m.click }),
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`ntfy ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------- notifier

export type NotifyConfig = {
  timezone: string;
  /** Quiet hours in `timezone`, "HH:MM" each; may wrap midnight. null = none. */
  quiet: { start: string; end: string } | null;
  /** A device counts as "you are here" for this long after its last heartbeat (clients beat every 5 min). */
  presenceMinutes: number;
  /** Pushes are held this long so a burst becomes one push. Urgent skips the wait. */
  batchSeconds: number;
  /** An urgent item toasted but not acked after this long is pushed to the phone too. */
  urgentEscalateMinutes: number;
  /** An urgent push not acked after this long is pushed once more. */
  urgentRepeatMinutes: number;
  /** Opened when the push is tapped (the PWA, later). */
  clickUrl?: string;
};

export type NotifierOptions = {
  now?: () => Date;
  retryDelayMs?: number; // after a failed push
  log?: (msg: string, extra?: object) => void;
};

type Item = {
  outbox_id: string;
  title: string;
  urgent: boolean;
  notified_at: number | null;
  pushed_at: number | null;
  push_count: number;
};

const MAX_URGENT_PUSHES = 2;

/**
 * Decides how loudly to surface each open outbox item, the way a chat app does:
 *
 * - You are active on a device (heartbeat within `presenceMinutes`): toast there
 *   (an `outbox.delivered` "device" event the clients act on); the phone stays quiet.
 * - You are away: push to the phone, batching bursts into one push.
 * - Toasted but no sign of you afterwards, and now you're away: push it, you probably missed it.
 * - Quiet hours: pushes wait until they end (toasts on a device you're using still show).
 * - Focus (`user.focus_started`): nothing but urgent.
 * - `low` items are never toasted or pushed: they wait in the pet's bubble.
 * - Urgent: pushed too if unacked `urgentEscalateMinutes` after the toast, repeated once.
 *
 * All decisions read SQLite, so a restart loses nothing but the current batch window.
 */
export class Notifier {
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private batchStart: number | null = null;
  private retryAfter = 0;
  private unsubscribe: (() => void) | null = null;
  private now: () => Date;
  private retryDelayMs: number;
  private log: (msg: string, extra?: object) => void;

  constructor(
    private store: Store,
    private pusher: Pusher | null,
    private cfg: NotifyConfig,
    opts: NotifierOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.retryDelayMs = opts.retryDelayMs ?? 60_000;
    this.log = opts.log ?? (() => {});
  }

  /** Tick now, every `everyMs`, and right after anything that can change a decision. */
  start(everyMs = 15_000) {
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
        await this.pass().catch((e) => this.log("notifier pass failed", { e: String(e) }));
      } while (this.again);
    })().finally(() => (this.running = null));
    return this.running;
  }

  status(): NotifierStatus {
    const now = this.now();
    const lastActive = this.lastActive();
    return {
      present: this.isPresent(lastActive, now.getTime()),
      last_active_at: lastActive === null ? null : new Date(lastActive).toISOString(),
      focus: this.focus(now),
      quiet: this.quiet(now),
      push: this.pusher ? this.pusher.name : "off",
    };
  }

  /** Send a test push straight away (setup check: is the phone subscribed?). */
  async test() {
    if (!this.pusher) throw new Error("push is off: set NTFY_TOPIC");
    await this.pusher.send({ title: "Cherry", message: "Test push from your hub.", urgent: false, click: this.cfg.clickUrl });
  }

  // ------------------------------------------------------------ decisions

  private async pass() {
    const now = this.now();
    const nowMs = now.getTime();
    const lastActive = this.lastActive();
    const present = this.isPresent(lastActive, nowMs);
    const focus = this.focus(now);
    const quiet = this.quiet(now);

    const toToast: Item[] = [];
    const toPush: Item[] = [];
    for (const it of this.openItems(now)) {
      if (focus && !it.urgent) continue;
      if (it.notified_at === null && it.pushed_at === null && present) {
        toToast.push(it);
        continue;
      }
      if (quiet && !it.urgent) continue;
      if (this.wantsPush(it, present, lastActive, nowMs)) toPush.push(it);
    }

    for (const it of toToast) this.store.emit("outbox.delivered", { outbox_id: it.outbox_id, channel: "device" });

    if (!toPush.length || !this.pusher) {
      this.batchStart = null;
      return;
    }
    this.batchStart ??= nowMs;
    const urgent = toPush.some((it) => it.urgent);
    if (!urgent && nowMs - this.batchStart < this.cfg.batchSeconds * 1000) return;
    if (nowMs < this.retryAfter) return;

    try {
      await this.pusher.send(compose(toPush, this.cfg.clickUrl));
    } catch (e) {
      this.retryAfter = nowMs + this.retryDelayMs;
      this.log("push failed; will retry", { e: String(e), items: toPush.length });
      return;
    }
    // Recorded after the send: a crash in between means a rare duplicate push, never a lost one.
    for (const it of toPush) this.store.emit("outbox.delivered", { outbox_id: it.outbox_id, channel: "push" });
    this.batchStart = null;
    this.log("pushed", { items: toPush.length, urgent });
  }

  private wantsPush(it: Item, present: boolean, lastActive: number | null, now: number): boolean {
    if (it.pushed_at !== null) {
      return it.urgent && it.push_count < MAX_URGENT_PUSHES && now - it.pushed_at >= this.cfg.urgentRepeatMinutes * 60_000;
    }
    if (it.notified_at === null) return !present; // never shown anywhere
    if (it.urgent && now - it.notified_at >= this.cfg.urgentEscalateMinutes * 60_000) return true;
    // Toasted, but no heartbeat since: you had already walked away.
    return !present && (lastActive ?? 0) <= it.notified_at;
  }

  // ------------------------------------------------------------ inputs

  private openItems(now: Date): Item[] {
    const rows = this.store.db
      .prepare(
        `SELECT outbox_id, title, priority, notified_at, pushed_at, push_count FROM outbox
         WHERE acked_at IS NULL AND priority != 'low' AND (snoozed_until IS NULL OR snoozed_until <= ?)
         ORDER BY created_at`,
      )
      .all(now.toISOString()) as Row[];
    return rows.map((r) => ({
      outbox_id: String(r.outbox_id),
      title: String(r.title),
      urgent: r.priority === "urgent",
      notified_at: r.notified_at ? Date.parse(String(r.notified_at)) : null,
      pushed_at: r.pushed_at ? Date.parse(String(r.pushed_at)) : null,
      push_count: Number(r.push_count),
    }));
  }

  private lastActive(): number | null {
    const r = this.store.db
      .prepare("SELECT MAX(last_active_at) AS t FROM devices WHERE revoked_at IS NULL")
      .get() as Row;
    return r.t ? Date.parse(String(r.t)) : null;
  }

  private isPresent(lastActive: number | null, now: number) {
    return lastActive !== null && now - lastActive <= this.cfg.presenceMinutes * 60_000;
  }

  private focus(now: Date): boolean {
    const r = this.store.db
      .prepare(
        `SELECT type, payload, received_at FROM events
         WHERE type IN ('user.focus_started', 'user.focus_ended') ORDER BY seq DESC LIMIT 1`,
      )
      .get() as Row | undefined;
    if (!r || r.type === "user.focus_ended") return false;
    const { minutes } = JSON.parse(String(r.payload)) as { minutes: number };
    return now.getTime() < Date.parse(String(r.received_at)) + minutes * 60_000;
  }

  private quiet(now: Date) {
    return this.cfg.quiet !== null && inQuietHours(now, this.cfg.timezone, this.cfg.quiet.start, this.cfg.quiet.end);
  }
}

/** Titles only: ntfy.sh can read what we send, so bodies stay on the hub. */
function compose(items: Item[], click?: string): PushMessage {
  const urgent = items.some((it) => it.urgent);
  if (items.length === 1) return { title: "Cherry", message: items[0]!.title, urgent, click };
  const shown = items.slice(0, 5).map((it) => `• ${it.title}`);
  if (items.length > 5) shown.push(`…and ${items.length - 5} more`);
  return { title: `Cherry: ${items.length} new things`, message: shown.join("\n"), urgent, click };
}

/** Is `now` inside [start, end) in `timeZone`? Handles windows that wrap midnight. */
export function inQuietHours(now: Date, timeZone: string, start: string, end: string): boolean {
  const t = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  if (start === end) return false;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

/** "23:00-08:00" | "off" → config value. Throws on anything else, so a typo fails at startup. */
export function parseQuiet(s: string): NotifyConfig["quiet"] {
  if (s.trim().toLowerCase() === "off") return null;
  const m = s.trim().match(/^([01]\d|2[0-3]):([0-5]\d)\s*-\s*([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) throw new Error(`NOTIFY_QUIET must look like 23:00-08:00 or "off", got "${s}"`);
  return { start: `${m[1]}:${m[2]}`, end: `${m[3]}:${m[4]}` };
}
