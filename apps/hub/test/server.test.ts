import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { FastifyInstance } from "fastify";
import type { WsHubFrame } from "@afar/protocol";
import { openDb } from "../src/db.ts";
import { addDevice, revokeDevice } from "../src/devices.ts";
import { buildServer } from "../src/server.ts";
import { Store } from "../src/store.ts";

let store: Store;
let app: FastifyInstance;
let token: string;
let url: string;

const ev = (type: string, payload: unknown) => ({ id: randomUUID(), type, payload, created_at: new Date().toISOString() });

beforeEach(async () => {
  store = new Store(openDb(":memory:"));
  token = addDevice(store.db, "laptop").token;
  app = await buildServer(store, { helloTimeoutMs: 300 });
  await app.listen({ host: "127.0.0.1", port: 0 });
  url = `127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await app.close();
});

const auth = () => ({ authorization: `Bearer ${token}` });

describe("HTTP", () => {
  it("health is public, /v1 needs a valid token", async () => {
    expect((await app.inject({ url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ url: "/v1/snapshot" })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/snapshot", headers: { authorization: "Bearer nope" } })).statusCode).toBe(401);
    expect((await app.inject({ url: "/v1/snapshot", headers: auth() })).statusCode).toBe(200);
    revokeDevice(store.db, "laptop");
    expect((await app.inject({ url: "/v1/snapshot", headers: auth() })).statusCode).toBe(401);
  });

  it("posts events, then catches up and snapshots", async () => {
    const post = await app.inject({
      method: "POST", url: "/v1/events", headers: auth(),
      payload: { events: [ev("todo.created", { todo_id: "t1", title: "Hub tests" })] },
    });
    expect(post.statusCode).toBe(200);
    expect(post.json().results[0]).toMatchObject({ status: "accepted", seq: 1 });

    const events = (await app.inject({ url: "/v1/events?after=0", headers: auth() })).json();
    expect(events.events[0]).toMatchObject({ seq: 1, type: "todo.created" });
    expect(events.events[0].device_id).toBe((await app.inject({ url: "/v1/me", headers: auth() })).json().device_id);

    const snap = (await app.inject({ url: "/v1/snapshot", headers: auth() })).json();
    expect(snap.seq).toBe(1);
    expect(snap.todos[0].title).toBe("Hub tests");
  });

  it("rejects malformed bodies and queries", async () => {
    const bad = await app.inject({ method: "POST", url: "/v1/events", headers: auth(), payload: { events: [{ id: "x" }] } });
    expect(bad.statusCode).toBe(400);
    expect((await app.inject({ url: "/v1/events?after=-1", headers: auth() })).statusCode).toBe(400);
  });
});

/** Open a socket and collect frames; resolves helpers to wait for frames. */
function connect() {
  const ws = new WebSocket(`ws://${url}/v1/ws`);
  const frames: WsHubFrame[] = [];
  const waiters: Array<() => void> = [];
  ws.on("message", (raw) => {
    frames.push(JSON.parse(String(raw)));
    waiters.splice(0).forEach((w) => w());
  });
  const until = (pred: (f: WsHubFrame[]) => boolean, ms = 2000) =>
    new Promise<WsHubFrame[]>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(frames)}`)), ms);
      const check = () => (pred(frames) ? (clearTimeout(t), resolve(frames)) : waiters.push(check));
      check();
    });
  const open = new Promise<void>((r) => ws.on("open", () => r()));
  const closed = new Promise<number>((r) => ws.on("close", (code) => r(code)));
  return { ws, frames, until, open, closed };
}

describe("WebSocket live sync", () => {
  it("sends backlog after the cursor, caught_up, then live events once each", async () => {
    store.appendClient("x", [
      ev("todo.created", { todo_id: "a", title: "1" }),
      ev("todo.created", { todo_id: "b", title: "2" }),
    ]);
    const c = connect();
    await c.open;
    c.ws.send(JSON.stringify({ type: "hello", token, after: 1 }));
    await c.until((f) => f.some((x) => x.type === "caught_up"));
    store.emit("digest.ready", { digest_id: "d1", date: "2026-12-23", title: "Paper scout" });
    await c.until((f) => f.filter((x) => x.type === "event").length === 2);

    expect(c.frames.map((f) => (f.type === "event" ? `event:${f.event.seq}` : f.type))).toEqual([
      "welcome", "event:2", "caught_up", "event:3",
    ]);
    c.ws.close();
  });

  it("closes on a bad token or no hello", async () => {
    const bad = connect();
    await bad.open;
    bad.ws.send(JSON.stringify({ type: "hello", token: "nope", after: 0 }));
    expect(await bad.closed).toBe(4003);

    const silent = connect();
    await silent.open;
    expect(await silent.closed).toBe(4001);
  });

  it("answers ping", async () => {
    const c = connect();
    await c.open;
    c.ws.send(JSON.stringify({ type: "hello", token, after: 0 }));
    c.ws.send(JSON.stringify({ type: "ping" }));
    await c.until((f) => f.some((x) => x.type === "pong"));
    c.ws.close();
  });
});

describe("presence", () => {
  const lastActive = () =>
    (store.db.prepare("SELECT last_active_at FROM devices WHERE name = 'laptop'").get() as { last_active_at: string | null })
      .last_active_at;

  it("POST /v1/presence records activity", async () => {
    expect(lastActive()).toBeNull();
    const r = await app.inject({ method: "POST", url: "/v1/presence", headers: auth() });
    expect(r.statusCode).toBe(204);
    expect(lastActive()).toBeTruthy();
  });

  it("the WS active frame records activity after hello", async () => {
    const ws = new WebSocket(`ws://${url}/v1/ws`);
    await new Promise((ok) => ws.on("open", ok));
    const frames: WsHubFrame[] = [];
    ws.on("message", (m) => frames.push(JSON.parse(String(m))));
    ws.send(JSON.stringify({ type: "active" }));
    ws.send(JSON.stringify({ type: "hello", token, after: 0 }));
    ws.send(JSON.stringify({ type: "active" }));
    ws.send(JSON.stringify({ type: "ping" }));
    await new Promise<void>((ok) => {
      const iv = setInterval(() => frames.some((f) => f.type === "pong") && (clearInterval(iv), ok()), 10);
    });
    ws.close();
    expect(frames[0]).toEqual({ type: "error", error: "say hello first" });
    expect(lastActive()).toBeTruthy();
  });
});

describe("static", () => {
  it("serves the PWA at / and the pet set at /pet-set/, without shadowing the API", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const client = mkdtempSync(join(tmpdir(), "afar-client-"));
    const outside = mkdtempSync(join(tmpdir(), "afar-"));
    const pet = join(outside, "pet");
    mkdirSync(pet);
    writeFileSync(join(outside, "secret.txt"), "nope");
    writeFileSync(join(client, "index.html"), "<!doctype html><title>Cherry</title>");
    mkdirSync(join(client, "assets"));
    writeFileSync(join(client, "assets", "app-abc123.js"), "1");
    writeFileSync(join(pet, "manifest.json"), '{"set":"pet"}');
    const s = await buildServer(store, { clientDir: client, petSetDir: pet });
    const page = await s.inject({ url: "/" });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain("Cherry");
    expect(page.headers["cache-control"]).toBe("no-cache");
    expect((await s.inject({ url: "/assets/app-abc123.js" })).headers["cache-control"]).toContain("immutable");
    expect((await s.inject({ url: "/pet-set/manifest.json" })).json()).toEqual({ set: "pet" });
    expect((await s.inject({ url: "/health" })).json().status).toBe("ok");
    expect((await s.inject({ url: "/v1/snapshot" })).statusCode).toBe(401);
    for (const url of ["/pet-set/..%2fsecret.txt", "/pet-set/%2e%2e/secret.txt", "/pet-set/..%5csecret.txt"]) {
      const res = await s.inject({ url });
      expect(res.body, url).not.toContain("nope");
    }
    await s.close();
  });

  it("runs API-only when the directories don't exist", async () => {
    const s = await buildServer(store, { clientDir: "/nope/dist", petSetDir: null });
    expect((await s.inject({ url: "/" })).statusCode).toBe(404);
    expect((await s.inject({ url: "/health" })).statusCode).toBe(200);
    await s.close();
  });
});

describe("chat over HTTP and the socket", () => {
  it("forwards live chat.delta frames after caught_up, and serves the transcript", async () => {
    const { Bus } = await import("../src/bus.ts");
    const bus = new Bus();
    const s = await buildServer(store, { bus });
    await s.listen({ host: "127.0.0.1", port: 0 });
    const at = `127.0.0.1:${(s.server.address() as AddressInfo).port}`;
    bus.send({ type: "chat.delta", thread_id: "everyday", reply_to: "m0", delta: "before anyone listened" });

    const ws = new WebSocket(`ws://${at}/v1/ws`);
    const frames: WsHubFrame[] = [];
    ws.on("message", (raw) => frames.push(JSON.parse(String(raw))));
    await new Promise<void>((r) => ws.on("open", () => r()));
    ws.send(JSON.stringify({ type: "hello", token, after: 0 }));
    for (let i = 0; i < 100 && !frames.some((f) => f.type === "caught_up"); i++) await new Promise((r) => setTimeout(r, 10));
    bus.send({ type: "chat.delta", thread_id: "everyday", reply_to: "m1", delta: "Hel" });
    for (let i = 0; i < 100 && !frames.some((f) => f.type === "chat.delta"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(frames.filter((f) => f.type === "chat.delta")).toEqual([
      { type: "chat.delta", thread_id: "everyday", reply_to: "m1", delta: "Hel" },
    ]);
    ws.close();

    store.appendClient("laptop", [ev("chat.sent", { thread_id: "everyday", message_id: "m1", text: "hi" })]);
    const overview = (await s.inject({ url: "/v1/chat", headers: auth() })).json();
    expect(overview.threads.map((t: { thread_id: string }) => t.thread_id)).toEqual(["everyday"]);
    expect(overview.messages).toMatchObject([{ message_id: "m1", role: "user", text: "hi" }]);
    const page = (await s.inject({ url: "/v1/chat/everyday/messages?before_seq=999", headers: auth() })).json();
    expect(page.messages).toHaveLength(1);
    expect((await s.inject({ url: "/v1/chat/nope/messages", headers: auth() })).statusCode).toBe(404);
    await s.close();
  });
});

describe("presence from posted events", () => {
  const lastActive = () =>
    (store.db.prepare("SELECT last_active_at AS t FROM devices WHERE name = 'laptop'").get() as { t: string | null }).t;
  it("a fresh event marks the device active; one queued offline doesn't", async () => {
    const old = { ...ev("todo.created", { todo_id: "a", title: "queued" }), created_at: new Date(Date.now() - 3_600_000).toISOString() };
    await app.inject({ method: "POST", url: "/v1/events", headers: auth(), payload: { events: [old] } });
    expect(lastActive()).toBeNull();
    await app.inject({ method: "POST", url: "/v1/events", headers: auth(), payload: { events: [ev("chat.sent", { thread_id: "everyday", message_id: "m1", text: "hi" })] } });
    expect(lastActive()).not.toBeNull();
  });
});
