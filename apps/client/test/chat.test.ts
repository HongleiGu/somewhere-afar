// Chat end to end: the sync client, the real hub and its Chat service, with a scripted brain.
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bus } from "../../hub/src/bus.ts";
import { Chat } from "../../hub/src/chat.ts";
import { openDb } from "../../hub/src/db.ts";
import { addDevice } from "../../hub/src/devices.ts";
import type { Brain, HermesEvent } from "../../hub/src/hermes.ts";
import { buildServer } from "../../hub/src/server.ts";
import { Store } from "../../hub/src/store.ts";
import { Sync, type ChatDelta, type KV } from "../src/sync/client.ts";
import { EMPTY } from "../src/sync/state.ts";

// Like Hermes: a run continues the session it's given, or starts one named after itself.
const brain: Brain & { inputs: string[]; sessions: Map<string, string> } = {
  inputs: [],
  sessions: new Map(),
  async startRun(input, opts = {}) {
    this.inputs.push(input);
    const id = `run_${this.inputs.length}`;
    this.sessions.set(id, opts.sessionId ?? `s_${id}`);
    return id;
  },
  async followRun(_id, on: (e: HermesEvent) => void) {
    for (const delta of ["Hello ", "there"]) {
      on({ event: "message.delta", delta });
      await new Promise((r) => setTimeout(r, 5));
    }
  },
  async getRun(id) {
    return { run_id: id, status: "completed", output: "Hello there", session_id: this.sessions.get(id)! };
  },
};

let store: Store;
let chat: Chat;
let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;
const open: Sync[] = [];

const kv = (): KV => {
  const m = new Map<string, unknown>();
  return { get: async (k) => structuredClone(m.get(k)) as never, set: async (k, v) => void m.set(k, structuredClone(v)), del: async (k) => void m.delete(k) };
};
const until = async (cond: () => boolean, what: string) => {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};
const client = (k = kv()) => {
  const s = new Sync({ base, fetch, WebSocket: WebSocket as never, kv: k });
  open.push(s);
  return s;
};

beforeEach(async () => {
  brain.inputs = [];
  brain.sessions.clear();
  store = new Store(openDb(":memory:"));
  const bus = new Bus();
  chat = new Chat(store, brain, bus, { timezone: "Europe/London", present: () => true });
  chat.start();
  app = await buildServer(store, { bus });
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const s of open.splice(0)) await s.signOut();
  await chat.stop();
  await app.close();
});

describe("chat sync", () => {
  it("sends a message, streams the reply live, then stores it", async () => {
    const s = client();
    const deltas: ChatDelta[] = [];
    s.onDelta((d) => deltas.push(d));
    await s.signIn(addDevice(store.db, "laptop").token);
    await until(() => s.status === "live", "live");
    expect(s.view.threads.everyday?.kind).toBe("everyday");

    const message_id = crypto.randomUUID();
    s.emit("chat.sent", { thread_id: "everyday", message_id, text: "hi Cherry" });
    expect(s.view.messages.everyday?.map((m) => m.text)).toEqual(["hi Cherry"]); // shows at once
    await until(() => (s.view.messages.everyday?.length ?? 0) === 2, "reply");
    expect(deltas.map((d) => d.delta).join("")).toBe("Hello there");
    expect(deltas[0]).toMatchObject({ thread_id: "everyday", reply_to: message_id });
    expect(s.view.messages.everyday![1]).toMatchObject({ role: "cherry", text: "Hello there", reply_to: message_id });
  });

  it("a new device gets existing threads and messages; topics keep their session", async () => {
    const a = client();
    await a.signIn(addDevice(store.db, "laptop").token);
    await until(() => a.status === "live", "a live");
    const thread_id = crypto.randomUUID();
    a.emit("chat.thread_created", { thread_id, title: "Visas" });
    a.emit("chat.sent", { thread_id, message_id: crypto.randomUUID(), text: "one" });
    await until(() => (a.view.messages[thread_id]?.length ?? 0) === 2, "first reply");
    a.emit("chat.sent", { thread_id, message_id: crypto.randomUUID(), text: "two" });
    await until(() => (a.view.messages[thread_id]?.length ?? 0) === 4, "second reply");
    expect(store.thread(thread_id)?.hermes_session).toBe("s_run_1");

    const phone = client();
    await phone.signIn(addDevice(store.db, "phone").token);
    await until(() => phone.status === "live", "phone live");
    expect(phone.view.threads[thread_id]?.title).toBe("Visas");
    expect(phone.view.messages[thread_id]?.map((m) => m.role)).toEqual(["user", "cherry", "user", "cherry"]);
  });

  it("shows a delete card from Cherry; the user's answer reaches the hub and other devices", async () => {
    const laptop = client();
    const phone = client();
    await laptop.signIn(addDevice(store.db, "laptop").token);
    await phone.signIn(addDevice(store.db, "phone").token);
    await until(() => laptop.status === "live" && phone.status === "live", "live");
    laptop.emit("todo.created", { todo_id: "t1", title: "Old plan" });
    await until(() => !!phone.view.todos.t1, "todo synced");

    store.emit("chat.action_proposed", { action_id: "a1", thread_id: "everyday", action: { kind: "todo.delete", todo_id: "t1", title: "Old plan" } });
    await until(() => !!phone.view.messages.everyday?.some((m) => m.action), "card");
    expect(phone.view.messages.everyday!.at(-1)!.action).toMatchObject({ action_id: "a1", decision: null });

    // What the card's Delete button does:
    phone.emit("todo.deleted", { todo_id: "t1" });
    phone.emit("chat.action_decided", { action_id: "a1", decision: "confirmed" });
    await until(() => laptop.view.messages.everyday?.at(-1)?.action?.decision === "confirmed", "decision on laptop");
    expect(laptop.view.todos.t1).toBeUndefined();
    expect(store.messages("everyday").at(-1)!.action!.decision).toBe("confirmed");
  });

  it("a cache from before chat loads the chat overview once", async () => {
    const token = addDevice(store.db, "laptop").token;
    store.appendClient("seed", [
      { id: crypto.randomUUID(), type: "chat.sent", payload: { thread_id: "everyday", message_id: "m1", text: "old" }, created_at: new Date().toISOString() },
    ]);
    await chat.idle();
    const k = kv();
    const { threads: _t, messages: _m, chatLoaded: _c, ...old } = { ...EMPTY, seq: store.lastSeq() };
    await k.set("token", token);
    await k.set("state", old);
    const s = client(k);
    await s.open();
    await until(() => s.status === "live", "live");
    expect(s.view.messages.everyday?.map((m) => m.text)).toEqual(["old", "Hello there"]);
  });
});
