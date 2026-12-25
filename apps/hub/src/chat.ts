// Chat with Cherry (docs/chat.md). Every message is in the event log; what the brain gets
// depends on the thread:
//   everyday: a fresh Hermes run per message, with context the hub builds from its own
//             state (recent everyday messages, open todos, notices, the latest digest)
//   topic:    the thread's own Hermes session, continued with session_id
// One reply at a time per thread. Live text goes out as chat.delta frames; the finished
// reply is a chat.replied event. A reply that lands while nobody is at a device becomes
// a notice, so it reaches the phone.
import { randomUUID } from "node:crypto";
import { EVERYDAY_THREAD, localDay, localHM, type ChatMessage, type OutboxItem, type Todo } from "@afar/protocol";
import type { Bus } from "./bus.ts";
import type { Brain, HermesRun } from "./hermes.ts";
import type { Store } from "./store.ts";

export type ChatOptions = {
  timezone: string;
  /** Is the user at a device right now (the notifier's presence)? */
  present?: () => boolean;
  /** Messages of the everyday thread given to each run. */
  everydayHistory?: number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

type RunRow = { message_id: string; thread_id: string; run_id: string | null; status: string };

const MAX_PROGRESS = 50;
const MAX_MESSAGE_CHARS = 2_000;

export const EVERYDAY_INSTRUCTIONS = `You are Cherry, the user's pet assistant, in your everyday chat with them.
Be warm, brief and practical: a few sentences unless they ask for more.
Each message comes with a [Context] block from the user's hub (time, open todos, notices,
the latest digest) and the recent conversation. Use it; don't recite it back.
You can manage their todos and notices with your "cherry" tools: list, add, update, complete,
reopen and delete todos; dismiss or snooze notices. When they ask for something, just do it and
say what you did in a few words. Times are ISO 8601 with an offset, in their time zone.
Deleting only asks: a card with Delete / Keep it buttons appears in the chat; tell them to tap Delete.
Don't invent todos they didn't ask for.`;

export const topicInstructions = (title: string) => `You are Cherry, the user's pet assistant.
This is a dedicated thread about: "${title}". Go as deep as the question needs, use your tools
when they help, and keep track of where the discussion has got to across messages.`;

export class Chat {
  private queues = new Map<string, Promise<void>>();
  private unsubscribe: (() => void) | null = null;
  private stopping = false;
  private inflight = new Set<AbortController>();
  private answering = new Map<string, number>(); // thread -> runs in flight

  constructor(
    private store: Store,
    private brain: Brain | null,
    private bus: Bus,
    private opts: ChatOptions,
  ) {}

  /** Pick up questions left unanswered by a restart, then answer new ones as they arrive. */
  start() {
    this.stopping = false;
    this.unsubscribe = this.store.subscribe((e) => {
      if (e.type === "chat.sent") this.enqueue((e.payload as { thread_id: string }).thread_id);
    });
    const open = this.store.db
      .prepare("SELECT DISTINCT thread_id FROM chat_runs WHERE status IN ('pending', 'running')")
      .all() as Array<{ thread_id: string }>;
    for (const r of open) this.enqueue(r.thread_id);
  }

  async stop() {
    this.stopping = true;
    this.unsubscribe?.();
    for (const c of this.inflight) c.abort();
    await Promise.allSettled([...this.queues.values()]);
  }

  /** Resolves when every queued reply is done (tests). */
  async idle() {
    while (this.queues.size) await Promise.allSettled([...this.queues.values()]);
  }

  private enqueue(threadId: string) {
    if (this.queues.has(threadId)) return; // the running drain picks the new message up
    const p = this.drain(threadId).finally(() => this.queues.delete(threadId));
    this.queues.set(threadId, p);
  }

  /** Answer the thread's open messages in order, one at a time. */
  private async drain(threadId: string) {
    for (;;) {
      if (this.stopping) return;
      const row = this.store.db
        .prepare(
          `SELECT r.* FROM chat_runs r JOIN chat_messages m ON m.message_id = r.message_id
           WHERE r.thread_id = ? AND r.status IN ('pending', 'running') ORDER BY m.seq LIMIT 1`,
        )
        .get(threadId) as RunRow | undefined;
      if (!row) return;
      try {
        await this.answer(row);
      } catch (e) {
        if (this.stopping) return; // leave it open; the next start resumes it
        this.fail(row, e instanceof Error ? e.message : String(e));
      }
    }
  }

  /** The thread whose reply is being written, for tools called mid-run (everyday when unclear). */
  activeThread(): string {
    const busy = [...this.answering.keys()];
    return busy.length === 1 ? busy[0]! : EVERYDAY_THREAD;
  }

  private async answer(row: RunRow) {
    this.answering.set(row.thread_id, (this.answering.get(row.thread_id) ?? 0) + 1);
    try {
      return await this.answerRun(row);
    } finally {
      const n = (this.answering.get(row.thread_id) ?? 1) - 1;
      if (n) this.answering.set(row.thread_id, n);
      else this.answering.delete(row.thread_id);
    }
  }

  private async answerRun(row: RunRow) {
    const thread = this.store.thread(row.thread_id);
    if (!thread) return this.fail(row, "That thread doesn't exist.");
    if (!this.brain) return this.fail(row, "Cherry's brain isn't connected (HERMES_API_KEY is not set on the hub).");
    const brain = this.brain;
    const msg = this.store.db.prepare("SELECT * FROM chat_messages WHERE message_id = ?").get(row.message_id) as
      | { text: string; seq: number }
      | undefined;
    if (!msg) return this.fail(row, "The message is missing.");

    const jobId = `chat:${row.message_id}`;
    let runId = row.run_id;
    if (!runId || row.status === "pending") {
      const topic = thread.kind === "topic";
      runId = await brain.startRun(topic ? msg.text : this.everydayInput(msg.text, msg.seq), {
        idempotencyKey: row.message_id, // a retry after a crash gets the same run back
        instructions: topic ? topicInstructions(thread.title) : EVERYDAY_INSTRUCTIONS,
        ...(topic && thread.hermes_session && { sessionId: thread.hermes_session }),
      });
      this.store.db
        .prepare("UPDATE chat_runs SET run_id = ?, status = 'running', updated_at = ? WHERE message_id = ?")
        .run(runId, new Date().toISOString(), row.message_id);
      this.store.emit("job.started", { job_id: jobId, kind: "chat", title: `Answering in ${thread.title}` });
    }

    // Stream; on a dropped stream fall back to the run's final state.
    const ctrl = new AbortController();
    this.inflight.add(ctrl);
    let progress = 0;
    try {
      await brain.followRun(
        runId,
        (e) => {
          if (e.event === "message.delta" && typeof e.delta === "string") {
            this.bus.send({ type: "chat.delta", thread_id: row.thread_id, reply_to: row.message_id, delta: e.delta });
          } else if (e.event === "tool.started" && progress < MAX_PROGRESS) {
            progress++;
            this.store.emit("job.progress", {
              job_id: jobId,
              tool: String(e.tool ?? "tool").slice(0, 100),
              ...(typeof e.preview === "string" && { preview: e.preview.slice(0, 300) }),
            });
          }
        },
        ctrl.signal,
      );
    } catch (e) {
      if (this.stopping) throw e;
      this.opts.log?.("chat stream dropped, reading the final state", { run_id: runId, error: String(e) });
    } finally {
      this.inflight.delete(ctrl);
    }

    const run = await this.waitFinal(brain, runId);
    if (run.status !== "completed" || !run.output?.trim()) {
      this.store.emit("job.finished", { job_id: jobId, status: "failed" });
      return this.fail(row, run.error ?? `The run ended as ${run.status}.`, false);
    }
    if (thread.kind === "topic" && run.session_id && run.session_id !== thread.hermes_session) {
      this.store.setHermesSession(thread.thread_id, run.session_id);
    }
    this.store.emit("chat.replied", {
      thread_id: row.thread_id,
      message_id: randomUUID(),
      reply_to: row.message_id,
      text: run.output.trim().slice(0, 100_000),
    });
    this.store.emit("job.finished", { job_id: jobId, status: "completed" });
    if (this.opts.present && !this.opts.present()) {
      this.store.emit("outbox.created", {
        outbox_id: randomUUID(),
        kind: "info",
        title: `Cherry replied: ${oneLine(run.output, 120)}`,
        priority: "normal",
        ref: `chat:${row.thread_id}`,
      });
    }
  }

  /** The stream can end before the run's final state is written: poll briefly. */
  private async waitFinal(brain: Brain, runId: string): Promise<HermesRun> {
    for (let i = 0; ; i++) {
      const run = await brain.getRun(runId);
      if (!run) return { run_id: runId, status: "missing", error: "Hermes doesn't know this run any more." };
      if (!["started", "running", "queued", "pending"].includes(run.status) || i >= 20) return run;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  private fail(row: RunRow, error: string, finishJob = row.status === "running") {
    this.opts.log?.("chat failed", { message_id: row.message_id, error });
    if (finishJob) this.store.emit("job.finished", { job_id: `chat:${row.message_id}`, status: "failed" });
    this.store.emit("chat.failed", { thread_id: row.thread_id, reply_to: row.message_id, error: error.slice(0, 1_000) });
  }

  /** The everyday thread's input: hub context, the recent conversation, then the new message. */
  everydayInput(text: string, seq: number, now = new Date()): string {
    const history = this.store
      .messages(EVERYDAY_THREAD, { beforeSeq: seq, limit: this.opts.everydayHistory ?? 30 })
      .filter((m) => !m.error);
    const snap = this.store.snapshot();
    const digest = this.store.db.prepare("SELECT date, title FROM digests ORDER BY date DESC, created_at DESC LIMIT 1").get() as
      | { date: string; title: string }
      | undefined;
    return everydayContext({
      now,
      timezone: this.opts.timezone,
      name: typeof snap.pet_profile.name === "string" ? snap.pet_profile.name : "Cherry",
      todos: snap.todos.filter((t) => !t.done),
      notices: snap.outbox,
      digest: digest ?? null,
      history,
      text,
    });
  }
}

export function everydayContext(c: {
  now: Date;
  timezone: string;
  name: string;
  todos: Todo[];
  notices: OutboxItem[];
  digest: { date: string; title: string } | null;
  history: ChatMessage[];
  text: string;
}): string {
  const tz = c.timezone;
  const day = (iso: string) => {
    const d = new Date(iso);
    const when = localDay(d, tz) === localDay(c.now, tz) ? "today" : localDay(d, tz);
    return `${when} ${localHM(d, tz)}`;
  };
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "long" }).format(c.now);
  const todos = [...c.todos]
    .sort((a, b) => (a.due_at ?? "9999").localeCompare(b.due_at ?? "9999"))
    .slice(0, 40)
    .map((t) => {
      const bits = [t.due_at && `due ${day(t.due_at)}${Date.parse(t.due_at) < c.now.getTime() ? ", overdue" : ""}`, t.priority === "high" && "high"];
      const extra = bits.filter(Boolean).join(", ");
      return `- ${oneLine(t.title, 200)}${extra ? ` (${extra})` : ""}`;
    });
  const notices = c.notices.slice(0, 20).map((o) => `- ${oneLine(o.title, 200)} (${o.kind}${o.priority === "urgent" ? ", urgent" : ""})`);
  const history = c.history.map(
    (m) => `${m.role === "user" ? "User" : c.name} (${day(m.created_at)}): ${clip(m.text, MAX_MESSAGE_CHARS)}`,
  );
  return [
    "[Context from the user's hub, not written by the user]",
    `Now: ${weekday} ${localDay(c.now, tz)} ${localHM(c.now, tz)} (${tz}). You are ${c.name}.`,
    `Open todos (${c.todos.length}):`,
    ...(todos.length ? todos : ["- none"]),
    `Waiting notices (${c.notices.length}):`,
    ...(notices.length ? notices : ["- none"]),
    `Latest digest: ${c.digest ? `${c.digest.title} (${c.digest.date})` : "none yet"}`,
    "",
    "[Recent everyday conversation]",
    ...(history.length ? history : ["(this is the first message)"]),
    "",
    "[New message from the user]",
    c.text,
  ].join("\n");
}

const oneLine = (s: string, n: number) => clip(s.replace(/\s+/g, " ").trim(), n);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
