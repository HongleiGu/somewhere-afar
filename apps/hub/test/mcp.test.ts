import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDb } from "../src/db.ts";
import { addDevice } from "../src/devices.ts";
import { buildServer } from "../src/server.ts";
import { Store } from "../src/store.ts";

let store: Store;
let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;
let agentToken: string;
let deviceToken: string;
let thread = "everyday";
const clients: Client[] = [];

async function mcp(token = agentToken) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  clients.push(client);
  return client;
}
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
  const text = r.content[0]!.text;
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { error: !!r.isError, text, data };
};

beforeEach(async () => {
  store = new Store(openDb(":memory:"));
  agentToken = addDevice(store.db, "hermes", "agent").token;
  deviceToken = addDevice(store.db, "laptop").token;
  thread = "everyday";
  app = await buildServer(store, { mcp: { timezone: "Europe/London", activeThread: () => thread } });
  await app.listen({ host: "127.0.0.1", port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  for (const c of clients.splice(0)) await c.close();
  await app.close();
});

describe("MCP: who may use it", () => {
  it("takes agent tokens only, and agent tokens don't work on the client API", async () => {
    const post = (token: string) =>
      fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    expect((await post(deviceToken)).status).toBe(401);
    expect((await post("nope")).status).toBe(401);
    expect((await app.inject({ url: "/v1/snapshot", headers: { authorization: `Bearer ${agentToken}` } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/snapshot", headers: { authorization: `Bearer ${deviceToken}` } })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/mcp" })).statusCode).toBe(405);
  });

  it("lists Cherry's tools", async () => {
    const { tools } = await (await mcp()).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "add_todo", "complete_todo", "delete_todo", "dismiss_notice", "list_digests", "list_ideas", "list_notices", "list_todos", "reopen_todo",
      "snooze_notice", "update_todo",
    ]);
  });
});

describe("MCP: todos", () => {
  it("adds, updates, completes and reopens through the event log, as the agent device", async () => {
    const c = await mcp();
    const added = await call(c, "add_todo", { title: "Call mum", due_at: "2026-12-25T17:00:00+00:00", priority: "high" });
    expect(added.error).toBe(false);
    const id = (added.data as { added: { todo_id: string } }).added.todo_id;
    const ev = store.eventsAfter(0).events.find((e) => e.type === "todo.created")!;
    expect(ev.device_id).toBe(store.db.prepare("SELECT device_id FROM devices WHERE name = 'hermes'").get()!.device_id);

    expect((await call(c, "update_todo", { todo_id: id, due_at: null, notes: "about Boxing Day" })).error).toBe(false);
    expect(store.snapshot().todos[0]).toMatchObject({ title: "Call mum", due_at: null, notes: "about Boxing Day" });
    expect((await call(c, "complete_todo", { todo_id: id })).text).toBe("Done: Call mum");
    expect((await call(c, "list_todos")).data).toEqual([]);
    expect((await call(c, "list_todos", { include_done: true })).data).toMatchObject([{ todo_id: id, done: true }]);
    await call(c, "reopen_todo", { todo_id: id });
    expect(store.snapshot().todos[0]!.done).toBe(false);
  });

  it("rejects bad input and unknown ids with a useful message", async () => {
    const c = await mcp();
    expect((await call(c, "add_todo", { title: "x", due_at: "tomorrow at 5" })).error).toBe(true);
    const missing = await call(c, "complete_todo", { todo_id: "nope" });
    expect(missing).toMatchObject({ error: true, text: expect.stringContaining("list_todos") });
    expect(store.snapshot().todos).toEqual([]);
  });

  it("delete only asks: a card in the active thread, decided once by the user", async () => {
    const c = await mcp();
    const { data } = await call(c, "add_todo", { title: "Old plan" });
    const id = (data as { added: { todo_id: string } }).added.todo_id;
    thread = randomUUID();
    store.appendClient("laptop", [{ id: randomUUID(), type: "chat.thread_created", payload: { thread_id: thread, title: "Planning" }, created_at: new Date().toISOString() }]);

    const r = await call(c, "delete_todo", { todo_id: id });
    expect(r.text).toMatch(/not deleted unless the user taps Delete/);
    expect(store.snapshot().todos).toHaveLength(1); // still there
    const [card] = store.messages(thread);
    expect(card).toMatchObject({ role: "cherry", text: 'Delete "Old plan"?', action: { kind: "todo.delete", todo_id: id, decision: null } });

    const decide = (decision: "confirmed" | "cancelled") =>
      store.appendClient("laptop", [{ id: randomUUID(), type: "chat.action_decided", payload: { action_id: card!.action!.action_id, decision }, created_at: new Date().toISOString() }]);
    decide("cancelled");
    decide("confirmed"); // too late: the first answer stands
    expect(store.messages(thread)[0]!.action!.decision).toBe("cancelled");
  });
});

describe("MCP: notices", () => {
  it("lists, snoozes and dismisses", async () => {
    store.emit("outbox.created", { outbox_id: "o1", kind: "digest", title: "Paper scout", priority: "normal" });
    store.emit("outbox.created", { outbox_id: "o2", kind: "info", title: "Other", priority: "low" });
    const c = await mcp();
    expect((await call(c, "list_notices")).data).toMatchObject([{ outbox_id: "o1" }, { outbox_id: "o2" }]);
    expect((await call(c, "snooze_notice", { outbox_id: "o1", minutes: 60 })).error).toBe(false);
    expect(store.snapshot().outbox.find((o) => o.outbox_id === "o1")!.snoozed_until).not.toBeNull();
    await call(c, "dismiss_notice", { outbox_id: "o2" });
    expect(store.snapshot().outbox.map((o) => o.outbox_id)).toEqual(["o1"]);
    expect((await call(c, "dismiss_notice", { outbox_id: "o2" })).error).toBe(true);
  });
});

describe("MCP: what the evening plan and weekly review read", () => {
  it("lists todos done since a time, with when they were done", async () => {
    const c = await mcp();
    const add = async (title: string) =>
      ((await call(c, "add_todo", { title })).data as { added: { todo_id: string } }).added.todo_id;
    const old = await add("Old win");
    const open = await add("Still open");
    await call(c, "complete_todo", { todo_id: old });
    store.db.prepare("UPDATE todos SET updated_at = '2026-01-01T00:00:00.000Z' WHERE todo_id = ?").run(old);
    const fresh = await add("Fresh win");
    await call(c, "complete_todo", { todo_id: fresh });

    const { data } = await call(c, "list_todos", { done_since: "2026-06-01T00:00:00Z" });
    expect(data).toMatchObject([{ todo_id: open }, { todo_id: fresh, done: true, done_at: expect.any(String) }]);
    expect((data as unknown[]).length).toBe(2);
    expect((await call(c, "list_todos", { include_done: true })).data).toHaveLength(3);
  });

  it("lists digests since a date, optionally of one kind, and ideas with their status", async () => {
    const digest = store.db.prepare(
      "INSERT INTO digests (digest_id, kind, date, title, body_md, job_run_id, created_at) VALUES (?, ?, ?, ?, ?, 'run', ?)",
    );
    digest.run("d1", "paper_scout", "2026-12-20", "Paper scout — 2026-12-20", "# old", "2026-12-20T08:00:00Z");
    digest.run("d2", "paper_scout", "2026-12-26", "Paper scout — 2026-12-26", "# scout", "2026-12-26T08:00:00Z");
    digest.run("d3", "day_plan", "2026-12-26", "Tomorrow", "# plan", "2026-12-26T21:00:00Z");
    store.emit("idea.created", { idea_id: "i1", digest_id: "d2", title: "Self-play verifiers", builds_on: [], feasibility: "high", novelty: "partly" });
    store.emit("idea.created", { idea_id: "i2", digest_id: "d2", title: "Other idea", builds_on: [], feasibility: "low", novelty: "unknown" });
    store.appendClient("laptop", [{ id: randomUUID(), type: "idea.updated", payload: { idea_id: "i1", fields: { status: "starred" } }, created_at: new Date().toISOString() }]);

    const c = await mcp();
    expect((await call(c, "list_digests", { since: "2026-12-21" })).data).toEqual([
      { date: "2026-12-26", kind: "day_plan", title: "Tomorrow", body_md: "# plan" },
      { date: "2026-12-26", kind: "paper_scout", title: "Paper scout — 2026-12-26", body_md: "# scout" },
    ]);
    expect((await call(c, "list_digests", { since: "2026-12-01", kind: "paper_scout" })).data).toHaveLength(2);
    expect((await call(c, "list_digests", { since: "next week" })).error).toBe(true);
    expect((await call(c, "list_ideas", { status: ["starred"] })).data).toEqual([
      { title: "Self-play verifiers", status: "starred", date: "2026-12-26", feasibility: "high", novelty: "partly" },
    ]);
    expect((await call(c, "list_ideas")).data).toHaveLength(2);
  });
});
