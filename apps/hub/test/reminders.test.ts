import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import type { PushMessage } from "../src/notifier.ts";
import { Reminders } from "../src/reminders.ts";
import { Store } from "../src/store.ts";

const min = 60_000;

/** Todos come from devices, like the app would send them. */
function client(store: Store, type: string, payload: object) {
  return store.appendClient("dev", [{ id: randomUUID(), type, payload, created_at: new Date().toISOString() } as never]);
}

function setup(at = "2026-12-31T10:00:00Z") {
  let now = new Date(at);
  const clock = () => now;
  const store = new Store(openDb(":memory:"), clock);
  const sent: PushMessage[] = [];
  let held = false;
  let failNext = 0;
  const r = new Reminders(
    store,
    {
      name: "ntfy",
      send: async (m) => {
        if (failNext > 0) {
          failNext--;
          throw new Error("ntfy 502");
        }
        sent.push(m);
      },
    },
    { hold: () => held, now: clock, retryDelayMs: min },
  );
  return {
    store, r, sent,
    hold: (v: boolean) => (held = v),
    fail: (n: number) => (failNext = n),
    at: (ms: number) => (now = new Date(Date.parse(at) + ms)),
    todo: (title: string, dueIn: number) => {
      const todo_id = randomUUID();
      client(store, "todo.created", { todo_id, title, due_at: new Date(now.getTime() + dueIn).toISOString() });
      return todo_id;
    },
  };
}

describe("phone reminders", () => {
  it("pushes 5 minutes before and at the deadline, once each", async () => {
    const t = setup();
    t.todo("Call the bank", 20 * min);
    await t.r.tick();
    expect(t.sent).toEqual([]);
    t.at(15 * min);
    await t.r.tick();
    await t.r.tick();
    expect(t.sent.map((m) => m.message)).toEqual(['"Call the bank" is due in 5 minutes.']);
    t.at(20 * min);
    await t.r.tick();
    t.at(25 * min);
    await t.r.tick();
    expect(t.sent.map((m) => m.message)).toEqual(['"Call the bank" is due in 5 minutes.', '"Call the bank" is due now.']);
    await t.r.stop();
  });

  it("nothing for done todos, or a deadline already past when made", async () => {
    const t = setup();
    const id = t.todo("Done already", 10 * min);
    client(t.store, "todo.completed", { todo_id: id });
    t.todo("Late already", -30 * min);
    t.at(30 * min);
    await t.r.tick();
    expect(t.sent).toEqual([]);
  });

  it("a todo made 3 minutes ahead gets only the 'due' one", async () => {
    const t = setup();
    t.todo("Quick", 3 * min);
    await t.r.tick();
    t.at(3 * min);
    await t.r.tick();
    expect(t.sent.map((m) => m.message)).toEqual(['"Quick" is due now.']);
  });

  it("moving the deadline re-arms both", async () => {
    const t = setup();
    const id = t.todo("Move me", 6 * min);
    t.at(6 * min);
    await t.r.tick();
    expect(t.sent).toHaveLength(1); // both came due at once: only "due now"
    client(t.store, "todo.updated", { todo_id: id, fields: { due_at: new Date(Date.parse("2026-12-31T10:00:00Z") + 60 * min).toISOString() } });
    t.at(55 * min);
    await t.r.tick();
    expect(t.sent.at(-1)!.message).toBe('"Move me" is due in 5 minutes.');
  });

  it("quiet hours hold them; afterwards only the 'due' one, and stale ones are dropped", async () => {
    const t = setup();
    t.todo("Held", 20 * min);
    t.todo("Ancient", 30 * min);
    t.hold(true);
    t.at(21 * min);
    await t.r.tick();
    expect(t.sent).toEqual([]);
    t.hold(false);
    await t.r.tick();
    expect(t.sent.map((m) => m.message)).toEqual(['"Held" is due now.']);
    t.hold(true);
    t.at(31 * min + 13 * 60 * min);
    await t.r.tick();
    t.hold(false);
    await t.r.tick();
    expect(t.sent).toHaveLength(1);
  });

  it("several at once are one push; a failed push is retried", async () => {
    const t = setup();
    t.todo("a", 10 * min);
    t.todo("b", 10 * min);
    t.fail(1);
    t.at(10 * min);
    await t.r.tick();
    expect(t.sent).toEqual([]);
    t.at(11 * min);
    await t.r.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]!.title).toBe("somewhere-afar: 2 reminders");
  });

  it("the migration counts what came due before it as sent", () => {
    const path = join(mkdtempSync(join(tmpdir(), "afar-")), "hub.db");
    const db = openDb(path);
    const store = new Store(db);
    client(store, "todo.created", { todo_id: "old", title: "old", due_at: new Date(Date.now() - min).toISOString() });
    client(store, "todo.created", { todo_id: "later", title: "later", due_at: new Date(Date.now() + 60 * min).toISOString() });
    db.exec("DROP TABLE todo_reminders");
    const v = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    db.exec(`PRAGMA user_version = ${v - 1}`);
    db.close();
    const reopened = openDb(path);
    const rows = reopened.prepare("SELECT todo_id, kind FROM todo_reminders ORDER BY todo_id, kind").all();
    expect(rows).toEqual([
      { todo_id: "old", kind: "due" },
      { todo_id: "old", kind: "soon" },
    ]);
  });
});
