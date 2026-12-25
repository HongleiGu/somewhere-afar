import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { PayloadOf, StoredEvent } from "@afar/protocol";
import { Bus, type LiveFrame } from "../src/bus.ts";
import { Chat, everydayContext } from "../src/chat.ts";
import { openDb } from "../src/db.ts";
import type { Brain, HermesEvent, HermesRun, RunOptions } from "../src/hermes.ts";
import { Store } from "../src/store.ts";

type Script = { output?: string; status?: string; deltas?: string[]; tools?: string[]; startError?: string; streamError?: string };

class FakeBrain implements Brain {
  scripts: Script[] = [];
  started: Array<{ input: string; opts: RunOptions }> = [];
  runs = new Map<string, HermesRun & { script: Script }>();
  private n = 0;
  gate: Promise<void> | null = null; // hold the stream open (ordering tests)

  async startRun(input: string, opts: RunOptions = {}) {
    const script = this.scripts.shift() ?? {};
    this.started.push({ input, opts });
    if (script.startError) throw new Error(script.startError);
    const id = `run_${++this.n}`;
    this.runs.set(id, {
      run_id: id,
      status: script.status ?? "completed",
      output: script.output ?? `answer ${this.n}`,
      session_id: opts.sessionId ?? `sess_${id}`, // Hermes: a new session is named after its first run
      script,
    });
    return id;
  }
  async followRun(id: string, onEvent: (e: HermesEvent) => void) {
    const { script } = this.runs.get(id)!;
    for (const t of script.tools ?? []) onEvent({ event: "tool.started", tool: t });
    for (const d of script.deltas ?? []) onEvent({ event: "message.delta", delta: d });
    if (this.gate) await this.gate;
    if (script.streamError) throw new Error(script.streamError);
  }
  async getRun(id: string) {
    return this.runs.get(id) ?? null;
  }
}

function setup(opts: { present?: boolean; brain?: FakeBrain | null } = {}) {
  const store = new Store(openDb(":memory:"));
  const brain = opts.brain === undefined ? new FakeBrain() : opts.brain;
  const bus = new Bus();
  const frames: LiveFrame[] = [];
  bus.on((f) => frames.push(f));
  const events: StoredEvent[] = [];
  store.subscribe((e) => events.push(e));
  const chat = new Chat(store, brain, bus, { timezone: "Europe/London", present: () => opts.present ?? true });
  const send = (thread_id: string, text: string) => {
    const message_id = randomUUID();
    store.appendClient("laptop", [{ id: randomUUID(), type: "chat.sent", payload: { thread_id, message_id, text }, created_at: new Date().toISOString() }]);
    return message_id;
  };
  const topic = (title: string) => {
    const thread_id = randomUUID();
    store.appendClient("laptop", [{ id: randomUUID(), type: "chat.thread_created", payload: { thread_id, title }, created_at: new Date().toISOString() }]);
    return thread_id;
  };
  const of = <T extends StoredEvent["type"]>(t: T) => events.filter((e) => e.type === t).map((e) => e.payload as PayloadOf<T>);
  return { store, brain: brain!, chat, frames, events, send, topic, of };
}

describe("chat", () => {
  it("the everyday thread exists from the start", () => {
    const { store } = setup();
    expect(store.chat().threads).toMatchObject([{ thread_id: "everyday", kind: "everyday", archived: false }]);
  });

  it("answers an everyday message with hub context, streaming the text live", async () => {
    const { store, brain, chat, frames, send, of } = setup();
    store.appendClient("laptop", [
      { id: randomUUID(), type: "todo.created", payload: { todo_id: "t1", title: "Call mum", due_at: new Date(Date.now() + 3_600_000).toISOString() }, created_at: new Date().toISOString() },
    ]);
    brain.scripts.push({ output: "Sure! You have one thing today.", deltas: ["Sure! ", "You have one thing today."], tools: ["memory"] });
    chat.start();
    const id = send("everyday", "what's on today?");
    await chat.idle();

    const { input, opts } = brain.started[0]!;
    expect(input).toContain("[Context from the user's hub");
    expect(input).toContain("- Call mum (due today");
    expect(input).toContain("[New message from the user]\nwhat's on today?");
    expect(opts.sessionId).toBeUndefined(); // everyday: always a fresh run
    expect(opts.idempotencyKey).toBe(id);
    expect(frames.map((f) => f.delta)).toEqual(["Sure! ", "You have one thing today."]);
    expect(frames[0]).toMatchObject({ type: "chat.delta", thread_id: "everyday", reply_to: id });
    expect(of("chat.replied")).toMatchObject([{ thread_id: "everyday", reply_to: id, text: "Sure! You have one thing today." }]);
    expect(of("job.started")).toMatchObject([{ job_id: `chat:${id}`, kind: "chat" }]);
    expect(of("job.progress")).toMatchObject([{ tool: "memory" }]);
    expect(of("job.finished")).toMatchObject([{ status: "completed" }]);
    expect(store.messages("everyday").map((m) => [m.role, m.text])).toEqual([
      ["user", "what's on today?"],
      ["cherry", "Sure! You have one thing today."],
    ]);
    expect(of("outbox.created")).toEqual([]); // you were here
  });

  it("gives the everyday thread its recent history, not other threads'", async () => {
    const { brain, chat, send, topic } = setup();
    chat.start();
    send("everyday", "first");
    await chat.idle();
    send(topic("Visas"), "secret topic stuff");
    await chat.idle();
    send("everyday", "second");
    await chat.idle();
    const input = brain.started[2]!.input;
    expect(input).toMatch(/User \(today \d\d:\d\d\): first\nCherry \(today \d\d:\d\d\): answer 1/);
    expect(input).not.toContain("secret topic stuff");
    expect(input).not.toMatch(/User .*: second/); // the new message is only in its own section
  });

  it("a topic thread continues its own Hermes session", async () => {
    const { store, brain, chat, send, topic } = setup();
    chat.start();
    const visas = topic("Visas");
    const papers = topic("Diffusion papers");
    send(visas, "what's a Global Talent visa?");
    await chat.idle();
    send(visas, "and for researchers?");
    send(papers, "summarise DDPM");
    await chat.idle();

    const byInput = (t: string) => brain.started.find((s) => s.input === t)!.opts;
    expect(byInput("what's a Global Talent visa?").sessionId).toBeUndefined(); // starts a session
    expect(byInput("and for researchers?").sessionId).toBe("sess_run_1"); // continues it
    expect(byInput("summarise DDPM").sessionId).toBeUndefined(); // its own session
    expect(byInput("what's a Global Talent visa?").instructions).toContain('"Visas"');
    expect(brain.started[0]!.input).toBe("what's a Global Talent visa?"); // no hub context: Hermes has the session
    expect(store.thread(visas)!.hermes_session).toBe("sess_run_1");
  });

  it("answers one message at a time per thread, in order", async () => {
    const { brain, chat, send, of } = setup();
    let release!: () => void;
    brain.gate = new Promise((r) => (release = r));
    chat.start();
    const a = send("everyday", "one");
    const b = send("everyday", "two");
    await new Promise((r) => setTimeout(r, 20));
    expect(brain.started).toHaveLength(1); // two waits for one
    brain.gate = null;
    release();
    await chat.idle();
    expect(brain.started.map((s) => s.input.split("\n").at(-1))).toEqual(["one", "two"]);
    expect(of("chat.replied").map((r) => r.reply_to)).toEqual([a, b]);
  });

  it("says why when it can't answer", async () => {
    const { brain, chat, send, of } = setup();
    brain.scripts.push({ startError: "hermes POST /v1/runs 500" }, { status: "failed", output: "" });
    chat.start();
    const a = send("everyday", "one");
    await chat.idle();
    const b = send("everyday", "two");
    await chat.idle();
    expect(of("chat.failed")).toMatchObject([
      { reply_to: a, error: "hermes POST /v1/runs 500" },
      { reply_to: b, error: expect.stringContaining("failed") },
    ]);
    expect(of("job.finished")).toMatchObject([{ job_id: `chat:${b}`, status: "failed" }]);
  });

  it("without a brain, fails politely", async () => {
    const { chat, send, of } = setup({ brain: null });
    chat.start();
    send("everyday", "hi");
    await chat.idle();
    expect(of("chat.failed")[0]!.error).toMatch(/HERMES_API_KEY/);
  });

  it("falls back to the run's final state when the stream drops", async () => {
    const { brain, chat, send, of } = setup();
    brain.scripts.push({ output: "still got it", streamError: "socket hang up" });
    chat.start();
    send("everyday", "hi");
    await chat.idle();
    expect(of("chat.replied")[0]!.text).toBe("still got it");
  });

  it("a reply that lands while you're away becomes a notice", async () => {
    const { chat, send, topic, of } = setup({ present: false });
    chat.start();
    const t = topic("Visas");
    send(t, "hi");
    await chat.idle();
    expect(of("outbox.created")).toMatchObject([{ kind: "info", priority: "normal", ref: `chat:${t}`, title: "Cherry replied: answer 1" }]);
  });

  it("after a restart, answers what was left unanswered", async () => {
    const { store, brain, send } = setup();
    send("everyday", "asked while the hub was going down"); // nobody listening
    const chat = new Chat(store, brain, new Bus(), { timezone: "Europe/London" });
    chat.start();
    await chat.idle();
    expect(store.messages("everyday").map((m) => m.role)).toEqual(["user", "cherry"]);
  });

  it("archives topics but never the everyday thread", () => {
    const { store, topic } = setup();
    const t = topic("Old");
    const upd = (thread_id: string) =>
      store.appendClient("laptop", [{ id: randomUUID(), type: "chat.thread_updated", payload: { thread_id, fields: { archived: true, title: "Renamed" } }, created_at: new Date().toISOString() }]);
    upd(t);
    upd("everyday");
    expect(store.thread(t)).toMatchObject({ archived: true, title: "Renamed" });
    expect(store.thread("everyday")).toMatchObject({ archived: false });
  });
});

describe("everyday context", () => {
  it("lists todos by due time, flags overdue, and keeps it short", () => {
    const now = new Date("2026-12-25T10:00:00Z");
    const todo = (title: string, due: string | null, priority: "normal" | "high" = "normal") => ({
      todo_id: title, title, due_at: due, priority, done: false, created_at: "", updated_at: "",
    });
    const text = everydayContext({
      now,
      timezone: "Europe/London",
      name: "Cherry",
      todos: [todo("Later", "2026-12-26T09:00:00Z"), todo("Late", "2026-12-25T09:00:00Z", "high"), todo("Whenever", null)],
      notices: [],
      digest: { date: "2026-12-25", title: "5 papers" },
      history: [],
      text: "hi",
    });
    expect(text).toContain("Now: Friday 2026-12-25 10:00 (Europe/London)");
    expect(text).toContain("- Late (due today 09:00, overdue, high)\n- Later (due 2026-12-26 09:00)\n- Whenever");
    expect(text).toContain("Waiting notices (0):\n- none");
    expect(text).toContain("Latest digest: 5 papers (2026-12-25)");
    expect(text).toContain("(this is the first message)");
  });
});
