// The sync client against the real hub, in-process (in-memory SQLite, real HTTP + WebSocket).
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "../../hub/src/db.ts";
import { addDevice, revokeDevice } from "../../hub/src/devices.ts";
import { buildServer } from "../../hub/src/server.ts";
import { Store } from "../../hub/src/store.ts";
import { Sync, type KV } from "../src/sync/client.ts";
import { EMPTY, STATE_VERSION } from "../src/sync/state.ts";

let store: Store;
let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;
const open: Sync[] = [];

function memoryKV(): KV & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined,
    set: async (k, v) => void data.set(k, structuredClone(v)),
    del: async (k) => void data.delete(k),
  };
}

function client(kv: KV = memoryKV(), at = base) {
  const s = new Sync({ base: at, fetch, WebSocket: WebSocket as never, kv });
  open.push(s);
  return s;
}

async function until(cond: () => boolean, what = "condition") {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

beforeEach(async () => {
  store = new Store(openDb(":memory:"));
  app = await buildServer(store);
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const s of open.splice(0)) await s.signOut();
  await app.close();
});

describe("sync client", () => {
  it("signs in, takes the snapshot, then hears live events", async () => {
    store.appendClient("seed", [
      { id: crypto.randomUUID(), type: "todo.created", payload: { todo_id: "t1", title: "Old todo" }, created_at: new Date().toISOString() },
    ]);
    const s = client();
    const heard: Array<[string, boolean]> = [];
    s.onEvent((e, m) => heard.push([e.type, m.live]));
    await s.signIn(addDevice(store.db, "laptop").token);
    await until(() => s.status === "live", "live");
    expect(s.view.todos.t1?.title).toBe("Old todo");
    expect(heard).toEqual([]); // the snapshot already had it

    store.emit("outbox.created", { outbox_id: "o1", kind: "info", title: "Hello", priority: "normal" });
    await until(() => !!s.view.outbox.o1, "outbox item");
    expect(heard).toEqual([["outbox.created", true]]);
  });

  it("rejects an unknown token", async () => {
    await expect(client().signIn("nope")).rejects.toThrow(/doesn't know/);
  });

  it("keeps changes made offline and sends them when the hub is back", async () => {
    const token = addDevice(store.db, "laptop").token;
    const kv = memoryKV();
    const first = client(kv);
    await first.signIn(token);
    await until(() => first.status === "live");
    first["disconnect"]();

    // A second session on the same cache, pointed at a hub that isn't there.
    const offline = client(kv, "http://127.0.0.1:9");
    await offline.open();
    await until(() => offline.status === "offline", "offline");
    offline.emit("todo.created", { todo_id: "t2", title: "Written on the train" });
    expect(offline.view.todos.t2?.title).toBe("Written on the train"); // shows at once
    expect(store.snapshot().todos).toHaveLength(0);
    offline["disconnect"]();

    // Back online: the pending event is in the cache and goes up.
    const back = client(kv);
    await back.open();
    await until(() => back.pending.length === 0 && back.status === "live", "flushed");
    expect(store.snapshot().todos.map((t) => t.title)).toEqual(["Written on the train"]);
    expect(back.confirmed.todos.t2?.title).toBe("Written on the train");
  });

  it("a restart resumes from the cached seq (no snapshot, only newer events)", async () => {
    const token = addDevice(store.db, "laptop").token;
    const kv = memoryKV();
    const a = client(kv);
    await a.signIn(token);
    await until(() => a.status === "live");
    store.emit("outbox.created", { outbox_id: "o1", kind: "info", title: "One", priority: "normal" });
    await until(() => !!a.view.outbox.o1);
    a["disconnect"]();
    await new Promise((r) => setTimeout(r, 350)); // let the debounced save land

    store.emit("outbox.created", { outbox_id: "o2", kind: "info", title: "Two", priority: "normal" });
    const b = client(kv);
    const heard: Array<[string, boolean]> = [];
    b.onEvent((e, m) => heard.push([(e.payload as { outbox_id: string }).outbox_id, m.live]));
    await b.open();
    expect(Object.keys(b.view.outbox)).toEqual(["o1"]); // from the cache, before the hub answers
    await until(() => b.status === "live");
    expect(heard).toEqual([["o2", false]]); // backlog, not live: no toast for it
    expect(Object.keys(b.view.outbox).sort()).toEqual(["o1", "o2"]);
  });

  it("a cache built by an older version rebuilds from the hub (it skipped events it didn't know)", async () => {
    const token = addDevice(store.db, "laptop").token;
    store.emit("outbox.created", { outbox_id: "o1", kind: "info", title: "Skipped by the old app", priority: "normal" });
    const kv = memoryKV();
    await kv.set("token", token);
    // The old app saw seq 1 but didn't apply it, and has no version field.
    const { version: _v, ...old } = { ...EMPTY, seq: store.lastSeq(), todos: { t0: { todo_id: "t0", title: "cached", done: false } } };
    await kv.set("state", old);
    const s = client(kv);
    await s.open();
    expect(s.view.todos.t0?.title).toBe("cached"); // still shown while offline
    await until(() => s.status === "live");
    expect(s.view.outbox.o1?.title).toBe("Skipped by the old app");
    expect(s.view.todos.t0).toBeUndefined(); // the hub's truth replaced the cache
    expect(s.confirmed.version).toBe(STATE_VERSION);
  });

  it("an ack on one device clears the notice on the other", async () => {
    store.emit("outbox.created", { outbox_id: "o1", kind: "reminder", title: "Stand up", priority: "normal" });
    const laptop = client();
    const phone = client();
    await laptop.signIn(addDevice(store.db, "laptop").token);
    await phone.signIn(addDevice(store.db, "phone").token);
    await until(() => laptop.status === "live" && phone.status === "live");
    expect(phone.view.outbox.o1).toBeDefined();
    laptop.emit("outbox.acked", { outbox_id: "o1" });
    expect(laptop.view.outbox.o1).toBeUndefined(); // at once, locally
    await until(() => !phone.view.outbox.o1, "phone cleared");
    await until(() => laptop.pending.length === 0);
  });

  it("drops an event the hub rejects and says why", async () => {
    const s = client();
    await s.signIn(addDevice(store.db, "laptop").token);
    await until(() => s.status === "live");
    s.emit("todo.created", { todo_id: "t1", title: "" } as never);
    await until(() => s.pending.length === 0, "dropped");
    expect(s.lastError).toMatch(/rejected/);
    expect(s.view.todos.t1).toBeUndefined();
  });

  it("stops retrying when its token is revoked", async () => {
    const kv = memoryKV();
    const a = client(kv);
    await a.signIn(addDevice(store.db, "laptop").token);
    await until(() => a.status === "live");
    a["disconnect"]();
    revokeDevice(store.db, "laptop");
    const b = client(kv);
    await b.open();
    await until(() => b.status === "bad_token", "bad_token");
  });

  it("a new connect link switches device, also from a revoked token, and starts clean", async () => {
    const kv = memoryKV();
    const s = client(kv);
    await s.signIn(addDevice(store.db, "phone").token);
    await until(() => s.status === "live");
    s["disconnect"]();
    s.emit("todo.created", { todo_id: "t1", title: "Unsent, made as the phone" });
    revokeDevice(store.db, "phone");
    await s.signIn(addDevice(store.db, "laptop").token); // while signed in, without signing out first
    await until(() => s.status === "live");
    expect(s.pending).toEqual([]);
    expect(s.view.todos.t1).toBeUndefined();
    expect(kv.data.get("token")).toBe(s["token"]);
    const seen = store.db.prepare("SELECT last_seen_at AS t FROM devices WHERE name = 'laptop'").get() as { t: string | null };
    expect(seen.t).not.toBeNull();
    // The old socket is gone: one session is live, as the laptop.
    s.emit("todo.created", { todo_id: "t2", title: "As the laptop" });
    await until(() => s.pending.length === 0, "echo");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'todo.created'").get()).toEqual({ n: 1 });
  });

  it("presence goes over the socket, at most every 5 minutes", async () => {
    let now = Date.parse("2026-12-24T10:00:00Z");
    const token = addDevice(store.db, "laptop").token;
    const s = new Sync({ base, fetch, WebSocket: WebSocket as never, kv: memoryKV(), now: () => now });
    open.push(s);
    await s.signIn(token);
    await until(() => s.status === "live");
    const seen = () => store.db.prepare("SELECT last_active_at AS t FROM devices WHERE name = 'laptop'").get() as { t: string | null };
    s.active();
    await until(() => seen().t !== null, "first heartbeat");
    const first = seen().t;
    now += 60_000;
    s.active(); // throttled
    await new Promise((r) => setTimeout(r, 50));
    expect(seen().t).toBe(first);
  });
});
