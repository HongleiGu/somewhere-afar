import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { Store } from "../src/store.ts";

const ev = (type: string, payload: unknown) => ({
  id: randomUUID(),
  type,
  payload,
  created_at: "2026-12-23T10:00:00Z",
});

function fresh() {
  return new Store(openDb(":memory:"));
}

describe("event log", () => {
  it("accepts, numbers and replays events in order", () => {
    const s = fresh();
    const r = s.appendClient("laptop", [
      ev("todo.created", { todo_id: "t1", title: "Read SREORG" }),
      ev("todo.completed", { todo_id: "t1" }),
    ]);
    expect(r.results.map((x) => x.status)).toEqual(["accepted", "accepted"]);
    const { events, last_seq, has_more } = s.eventsAfter(0);
    expect(events.map((e) => [e.seq, e.type])).toEqual([[1, "todo.created"], [2, "todo.completed"]]);
    expect(last_seq).toBe(2);
    expect(has_more).toBe(false);
    expect(s.eventsAfter(1).events.map((e) => e.seq)).toEqual([2]);
  });

  it("is idempotent on event id (safe retries)", () => {
    const s = fresh();
    const e = ev("todo.created", { todo_id: "t1", title: "x" });
    const first = s.appendClient("phone", [e]).results[0]!;
    const again = s.appendClient("phone", [e]).results[0]!;
    expect(first).toMatchObject({ status: "accepted", seq: 1 });
    expect(again).toMatchObject({ status: "duplicate", seq: 1 });
    expect(s.lastSeq()).toBe(1);
  });

  it("rejects unknown types, hub-only types and bad payloads without blocking the batch", () => {
    const s = fresh();
    const r = s.appendClient("laptop", [
      ev("todo.exploded", {}),
      ev("digest.ready", { digest_id: "d", date: "2026-12-23", title: "x" }),
      ev("todo.created", { todo_id: "t1" }), // no title
      ev("todo.created", { todo_id: "t2", title: "ok" }),
    ]);
    expect(r.results.map((x) => x.status)).toEqual(["rejected", "rejected", "rejected", "accepted"]);
    expect(s.snapshot().todos.map((t) => t.todo_id)).toEqual(["t2"]);
  });

  it("pages with has_more", () => {
    const s = fresh();
    s.appendClient("d", Array.from({ length: 5 }, (_, i) => ev("todo.created", { todo_id: `t${i}`, title: "x" })));
    const p1 = s.eventsAfter(0, 2);
    expect([p1.events.length, p1.last_seq, p1.has_more]).toEqual([2, 2, true]);
    const p3 = s.eventsAfter(4, 2);
    expect([p3.events.length, p3.last_seq, p3.has_more]).toEqual([1, 5, false]);
  });
});

describe("projections", () => {
  it("tracks todo lifecycle", () => {
    const s = fresh();
    s.appendClient("d", [
      ev("todo.created", { todo_id: "t1", title: "Draft", priority: "high", tags: ["fyp"] }),
      ev("todo.updated", { todo_id: "t1", fields: { title: "Draft intro", due_at: "2026-12-24T09:00:00Z" } }),
      ev("todo.completed", { todo_id: "t1" }),
      ev("todo.created", { todo_id: "t2", title: "Gone" }),
      ev("todo.deleted", { todo_id: "t2" }),
      ev("todo.updated", { todo_id: "t2", fields: { title: "zombie" } }),
    ]);
    const todos = s.snapshot().todos;
    expect(todos).toHaveLength(1);
    expect(todos[0]).toMatchObject({
      todo_id: "t1", title: "Draft intro", due_at: "2026-12-24T09:00:00Z", priority: "high", tags: ["fyp"], done: true,
    });
  });

  it("pet profile is last-writer-wins per field", () => {
    const s = fresh();
    s.appendClient("laptop", [ev("pet_profile.updated", { fields: { name: "Cherry", daily_nudge_cap: 5 } })]);
    s.appendClient("phone", [ev("pet_profile.updated", { fields: { daily_nudge_cap: 3 } })]);
    expect(s.snapshot().pet_profile).toEqual({ name: "Cherry", daily_nudge_cap: 3 });
  });

  it("first ack wins and removes the item from every device's snapshot", () => {
    const s = fresh();
    s.emit("outbox.created", { outbox_id: "o1", kind: "digest", title: "Digest ready", priority: "normal" });
    expect(s.snapshot().outbox.map((o) => o.outbox_id)).toEqual(["o1"]);
    s.appendClient("phone", [ev("outbox.acked", { outbox_id: "o1" })]);
    s.appendClient("laptop", [ev("outbox.acked", { outbox_id: "o1" })]);
    expect(s.snapshot().outbox).toEqual([]);
    const row = s.db.prepare("SELECT acked_by FROM outbox WHERE outbox_id = 'o1'").get() as { acked_by: string };
    expect(row.acked_by).toBe("phone");
  });

  it("notifies subscribers after commit, including hub events", () => {
    const s = fresh();
    const seen: string[] = [];
    s.subscribe((e) => seen.push(`${e.seq}:${e.type}`));
    s.appendClient("d", [ev("todo.created", { todo_id: "t1", title: "x" })]);
    s.emit("job.started", { job_id: "j1", kind: "paper_scout", title: "Paper scout" });
    expect(seen).toEqual(["1:todo.created", "2:job.started"]);
  });
});
