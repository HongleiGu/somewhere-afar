import Fastify, { type FastifyInstance } from "fastify";
import { existsSync } from "node:fs";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import type { WebSocket } from "ws";
import {
  PROTOCOL_VERSION,
  PostEventsBody,
  WsClientFrame,
  type StoredEvent,
  type WsHubFrame,
} from "@afar/protocol";
import { authenticate, bearer, markActive, type Device } from "./devices.ts";
import type { Bus } from "./bus.ts";
import { registerMcpRoute, type McpOptions } from "./mcp.ts";
import type { Notifier } from "./notifier.ts";
import type { Scheduler } from "./scheduler.ts";
import type { Store } from "./store.ts";

/** A posted event this recent counts as the user being at that device. */
const FRESH_MS = 5 * 60_000;

declare module "fastify" {
  interface FastifyRequest {
    device: Device;
  }
}

export type ServerOptions = {
  logger?: boolean;
  helloTimeoutMs?: number;
  scheduler?: Scheduler;
  notifier?: Notifier;
  /** Live frames (chat.delta) for connected devices. */
  bus?: Bus;
  /** Cherry's tools for Hermes at POST /mcp (agent tokens only). */
  mcp?: McpOptions;
  /** The built PWA, served at / (same origin as the API: no CORS, and the tailnet URL is the app URL). */
  clientDir?: string | null;
  /** A pet pack (docs/pet-pack.md), served at /pet-set/. Public like the app shell: it's only art. */
  petSetDir?: string | null;
};

export async function buildServer(store: Store, opts: ServerOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 2 * 1024 * 1024 });
  await app.register(websocket, { options: { maxPayload: 64 * 1024 } });

  if (opts.mcp) registerMcpRoute(app, store, opts.mcp);

  if (opts.clientDir && existsSync(opts.clientDir)) {
    await app.register(fastifyStatic, {
      root: opts.clientDir,
      prefix: "/",
      // Hashed build assets can be cached for good; the page and service worker must revalidate so updates land.
      setHeaders: (res, path) =>
        res.header("Cache-Control", /[\\/]assets[\\/]/.test(path) ? "public, max-age=31536000, immutable" : "no-cache"),
    });
  }
  if (opts.petSetDir && existsSync(opts.petSetDir)) {
    await app.register(fastifyStatic, { root: opts.petSetDir, prefix: "/pet-set/", decorateReply: false });
  }

  app.get("/health", async () => ({ status: "ok", seq: store.lastSeq(), protocol: PROTOCOL_VERSION }));

  // Everything under /v1 needs a device token (except the WS, which sends it in `hello`,
  // because browsers cannot set headers on a WebSocket).
  app.register(async (v1) => {
    v1.addHook("onRequest", async (req, reply) => {
      if (req.url.startsWith("/v1/ws")) return;
      const device = authenticate(store.db, bearer(req.headers.authorization));
      if (!device) return reply.code(401).send({ error: "invalid or missing device token" });
      req.device = device;
    });

    v1.post("/events", async (req, reply) => {
      const body = PostEventsBody.safeParse(req.body);
      if (!body.success) return reply.code(400).send({ error: body.error.issues });
      const result = store.appendClient(req.device.device_id, body.data.events);
      // Something the user just did here (sent a message, ticked a todo) is presence too.
      // Changes queued offline and flushed later aren't: only events made in the last few minutes.
      const fresh = body.data.events.some(
        (e, i) => result.results[i]?.status === "accepted" && Date.now() - Date.parse(e.created_at) < FRESH_MS,
      );
      if (fresh) markActive(store.db, req.device.device_id);
      return result;
    });

    v1.get<{ Querystring: { after?: string; limit?: string } }>("/events", async (req, reply) => {
      const after = Number(req.query.after ?? 0);
      const limit = Math.min(Number(req.query.limit ?? 500), 1000);
      if (!Number.isInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1) {
        return reply.code(400).send({ error: "after and limit must be non-negative integers" });
      }
      return store.eventsAfter(after, limit);
    });

    v1.get("/snapshot", async () => store.snapshot());

    v1.get("/me", async (req) => req.device);

    v1.get<{ Querystring: { status?: string; limit?: string } }>("/ideas", async (req) => ({
      ideas: store.ideas({
        status: req.query.status?.split(",").map((s) => s.trim()).filter(Boolean),
        limit: Math.min(Number(req.query.limit ?? 100) || 100, 500),
      }),
    }));

    // Presence heartbeat (same as the WS `active` frame): first input after idle, then every <= 5 min.
    v1.post("/presence", async (req, reply) => {
      markActive(store.db, req.device.device_id);
      return reply.code(204).send();
    });

    v1.get<{ Querystring: { limit?: string } }>("/chat", async (req) =>
      store.chat(Math.min(Number(req.query.limit ?? 50) || 50, 200)),
    );
    v1.get<{ Params: { id: string }; Querystring: { before_seq?: string; limit?: string } }>(
      "/chat/:id/messages",
      async (req, reply) => {
        if (!store.thread(req.params.id)) return reply.code(404).send({ error: "no such thread" });
        const before = Number(req.query.before_seq);
        return {
          messages: store.messages(req.params.id, {
            ...(Number.isInteger(before) && before > 0 && { beforeSeq: before }),
            limit: Math.min(Number(req.query.limit ?? 50) || 50, 200),
          }),
        };
      },
    );

    const notifier = opts.notifier;
    if (notifier) {
      v1.get("/notifier", async () => notifier.status());
      v1.post("/notifier/test", async (_req, reply) => {
        try {
          await notifier.test();
          return reply.code(204).send();
        } catch (e) {
          return reply.code(502).send({ error: String(e instanceof Error ? e.message : e) });
        }
      });
    }

    const scheduler = opts.scheduler;
    if (scheduler) {
      v1.get("/jobs", async () => ({ jobs: scheduler.jobs() }));
      v1.post<{ Params: { name: string } }>("/jobs/:name/run", async (req, reply) => {
        if (!scheduler.schedules.some((s) => s.name === req.params.name)) {
          return reply.code(404).send({ error: "unknown job" });
        }
        return reply.code(202).send({ job_run_id: scheduler.runNow(req.params.name) });
      });
      v1.get<{ Querystring: { limit?: string } }>("/digests", async (req) => ({
        digests: scheduler.digests(Math.min(Number(req.query.limit ?? 30) || 30, 200)),
      }));
      v1.get<{ Params: { id: string } }>("/digests/:id", async (req, reply) => {
        const d = scheduler.digest(req.params.id);
        return d ?? reply.code(404).send({ error: "no such digest" });
      });
    }

    v1.get("/ws", { websocket: true }, (socket) => liveSync(socket, store, opts.helloTimeoutMs ?? 5000, opts.bus));
  }, { prefix: "/v1" });

  return app;
}

/**
 * Live sync over one WebSocket:
 *   client: {type:"hello", token, after}
 *   hub:    welcome, every event with seq > after, caught_up, then live events.
 * Live events that arrive while the backlog is being sent are buffered so the
 * client sees each seq exactly once and in order.
 */
function liveSync(socket: WebSocket, store: Store, helloTimeoutMs: number, bus?: Bus) {
  const send = (f: WsHubFrame) => socket.readyState === socket.OPEN && socket.send(JSON.stringify(f));
  let device: Device | null = null;
  let unsubscribe: (() => void) | null = null;
  const timer = setTimeout(() => {
    if (!device) {
      send({ type: "error", error: "hello timeout" });
      socket.close(4001, "hello timeout");
    }
  }, helloTimeoutMs);

  socket.on("message", (raw) => {
    let frame: WsClientFrame;
    try {
      frame = WsClientFrame.parse(JSON.parse(String(raw)));
    } catch {
      send({ type: "error", error: "bad frame" });
      return;
    }
    if (frame.type === "ping") return send({ type: "pong" });
    if (frame.type === "active") {
      if (device) markActive(store.db, device.device_id);
      else send({ type: "error", error: "say hello first" });
      return;
    }
    if (device) return send({ type: "error", error: "already said hello" });

    device = authenticate(store.db, frame.token);
    if (!device) {
      send({ type: "error", error: "invalid token" });
      socket.close(4003, "invalid token");
      return;
    }
    clearTimeout(timer);
    send({ type: "welcome", device_id: device.device_id, protocol: PROTOCOL_VERSION });

    let sent = frame.after;
    let catchingUp = true;
    const buffered: StoredEvent[] = [];
    unsubscribe = store.subscribe((e) => {
      if (catchingUp) buffered.push(e);
      else if (e.seq > sent) {
        send({ type: "event", event: e });
        sent = e.seq;
      }
    });
    for (;;) {
      const page = store.eventsAfter(sent, 500);
      for (const e of page.events) send({ type: "event", event: e });
      sent = page.last_seq;
      if (!page.has_more) break;
    }
    for (const e of buffered) if (e.seq > sent) {
      send({ type: "event", event: e });
      sent = e.seq;
    }
    catchingUp = false;
    send({ type: "caught_up", seq: sent });
    // Live-only frames start after catch-up: a reply being typed now, never replayed.
    const offBus = bus?.on((f) => send(f));
    if (offBus) {
      const prev = unsubscribe;
      unsubscribe = () => {
        prev?.();
        offBus();
      };
    }
  });

  socket.on("close", () => {
    clearTimeout(timer);
    unsubscribe?.();
  });
}
