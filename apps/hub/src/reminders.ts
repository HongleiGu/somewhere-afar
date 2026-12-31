// Todo reminders on the phone: a push through ntfy 5 minutes before a todo's deadline and one
// right at it, the same moments the pet reminds you on a desktop (apps/client pet/live.ts).
// The hub sends these itself because it's always on: with the laptop shut, the phone still hears.
//
// Each reminder is sent once per deadline (todo_reminders): moving the deadline re-arms it.
// Quiet hours and focus hold them; when that ends, what came due meanwhile is sent then, and
// only the "due" one if both came due. A reminder more than 12 hours stale is dropped.
import { APP_NAME, type Pusher, type PushMessage } from "./notifier.ts";
import type { Store } from "./store.ts";

type Kind = "soon" | "due";
type Edge = { todo_id: string; title: string; due_at: string; kind: Kind; at: number };

export type ReminderOptions = {
  /** True while pushes should wait: quiet hours or focus (the notifier's view). */
  hold: () => boolean;
  dueSoonMinutes?: number;
  /** Opened when the push is tapped. */
  clickUrl?: string;
  now?: () => Date;
  retryDelayMs?: number;
  log?: (msg: string, extra?: object) => void;
};

const STALE_MS = 12 * 60 * 60_000;
/** A backstop: the timer for the next deadline does the real work. */
const SWEEP_MS = 60_000;

export class Reminders {
  private timer: NodeJS.Timeout | null = null;
  private sweep: NodeJS.Timeout | null = null;
  private unsubscribe: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private retryAfter = 0;
  private now: () => Date;
  private soonMs: number;

  constructor(
    private store: Store,
    private pusher: Pusher,
    private opts: ReminderOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.soonMs = (opts.dueSoonMinutes ?? 5) * 60_000;
  }

  start() {
    this.unsubscribe = this.store.subscribe((e) => {
      if (e.type.startsWith("todo.") || e.type === "user.focus_ended") setImmediate(() => void this.tick());
    });
    this.sweep = setInterval(() => void this.tick(), SWEEP_MS);
    return this.tick();
  }

  async stop() {
    if (this.timer) clearTimeout(this.timer);
    if (this.sweep) clearInterval(this.sweep);
    this.unsubscribe?.();
    await this.running;
  }

  /** One pass, then a timer for the next deadline. Concurrent calls coalesce. */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.pass().catch((e) => this.opts.log?.("reminder pass failed", { e: String(e) }));
      } while (this.again);
      this.arm();
    })().finally(() => (this.running = null));
    return this.running;
  }

  private async pass() {
    const now = this.now().getTime();
    if (this.opts.hold() || now < this.retryAfter) return;
    const due = this.edges().filter((e) => e.at <= now);
    if (!due.length) return;
    // Both came due (held, or the hub was down): the "due soon" is past saying.
    const send = due.filter((e) => !(e.kind === "soon" && due.some((d) => d.kind === "due" && d.todo_id === e.todo_id)));
    const fresh = send.filter((e) => now - e.at <= STALE_MS);
    if (fresh.length) {
      try {
        await this.pusher.send(compose(fresh, this.soonMs / 60_000, this.opts.clickUrl));
      } catch (e) {
        this.retryAfter = now + (this.opts.retryDelayMs ?? 60_000);
        this.opts.log?.("reminder push failed; will retry", { e: String(e), todos: fresh.length });
        return;
      }
      this.opts.log?.("reminder pushed", { todos: fresh.length });
    }
    // Recorded after the send: a crash in between means a rare duplicate, never a lost one.
    const mark = this.store.db.prepare("INSERT OR IGNORE INTO todo_reminders (todo_id, kind, due_at, sent_at) VALUES (?, ?, ?, ?)");
    const at = new Date(now).toISOString();
    for (const e of due) mark.run(e.todo_id, e.kind, e.due_at, at);
  }

  private arm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const now = this.now().getTime();
    const next = Math.min(...this.edges().map((e) => e.at).filter((t) => t > now));
    if (Number.isFinite(next)) this.timer = setTimeout(() => void this.tick(), Math.min(next - now + 50, 2 ** 31 - 1));
  }

  /** Unsent reminders of open todos, past or future. Not for a deadline already past when the todo was made. */
  private edges(): Edge[] {
    const rows = this.store.db
      .prepare(
        `SELECT t.todo_id, t.title, t.due_at, t.created_at,
                EXISTS (SELECT 1 FROM todo_reminders r WHERE r.todo_id = t.todo_id AND r.due_at = t.due_at AND r.kind = 'soon') AS soon_sent,
                EXISTS (SELECT 1 FROM todo_reminders r WHERE r.todo_id = t.todo_id AND r.due_at = t.due_at AND r.kind = 'due') AS due_sent
         FROM todos t WHERE t.done = 0 AND t.deleted = 0 AND t.due_at IS NOT NULL`,
      )
      .all() as Array<{ todo_id: string; title: string; due_at: string; created_at: string; soon_sent: number; due_sent: number }>;
    const out: Edge[] = [];
    for (const r of rows) {
      const due = Date.parse(r.due_at);
      const made = Date.parse(r.created_at);
      if (Number.isNaN(due)) continue;
      const base = { todo_id: r.todo_id, title: r.title, due_at: r.due_at };
      if (!r.soon_sent && due - this.soonMs >= made) out.push({ ...base, kind: "soon", at: due - this.soonMs });
      if (!r.due_sent && due >= made) out.push({ ...base, kind: "due", at: due });
    }
    return out;
  }
}

function compose(edges: Edge[], soonMinutes: number, click?: string): PushMessage {
  const line = (e: Edge) => (e.kind === "due" ? `"${e.title}" is due now.` : `"${e.title}" is due in ${soonMinutes} minutes.`);
  if (edges.length === 1) return { title: APP_NAME, message: line(edges[0]!), urgent: false, ...(click && { click }) };
  const shown = edges.slice(0, 5).map((e) => `• ${line(e)}`);
  if (edges.length > 5) shown.push(`…and ${edges.length - 5} more`);
  return { title: `${APP_NAME}: ${edges.length} reminders`, message: shown.join("\n"), urgent: false, ...(click && { click }) };
}
