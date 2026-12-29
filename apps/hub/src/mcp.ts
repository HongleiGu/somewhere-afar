// Cherry's hands: an MCP server (Streamable HTTP, stateless) that Hermes connects to with
// an *agent* token (`pnpm hub device add hermes --agent`), valid here and nowhere else.
// Every change goes through the event log as that agent device, so it syncs, shows on every
// device and is validated like any client event. Deleting never happens here: it puts a
// Delete / Keep it card in the chat, and only the user's tap deletes (docs/chat.md).
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { IdeaStatus, type ClientEventType, type PayloadOf } from "@afar/protocol";
import { authenticate, bearer, type Device } from "./devices.ts";
import type { Store } from "./store.ts";

export type McpOptions = {
  timezone: string;
  /** The chat thread a tool call belongs to (the one being answered). */
  activeThread: () => string;
};

type Result = { content: Array<{ type: "text"; text: string }>; isError?: boolean };
const ok = (data: unknown): Result => ({ content: [{ type: "text", text: typeof data === "string" ? data : JSON.stringify(data) }] });
const err = (text: string): Result => ({ content: [{ type: "text", text }], isError: true });

const isoTime = z.iso.datetime({ offset: true });
const priority = z.enum(["low", "normal", "high"]);

export function buildMcp(store: Store, agent: Device, opts: McpOptions): McpServer {
  const server = new McpServer({ name: "cherry", version: "1.0.0" });

  const post = <T extends ClientEventType>(type: T, payload: PayloadOf<T>): string | null => {
    const r = store.appendClient(agent.device_id, [{ id: randomUUID(), type, payload, created_at: new Date().toISOString() }]);
    const res = r.results[0]!;
    return res.status === "rejected" ? res.error : null;
  };
  const todo = (id: string) =>
    store.snapshot().todos.find((t) => t.todo_id === id) ?? null;
  const brief = (t: NonNullable<ReturnType<typeof todo>>) => ({
    todo_id: t.todo_id,
    title: t.title,
    ...(t.due_at && { due_at: t.due_at }),
    ...(t.priority && t.priority !== "normal" && { priority: t.priority }),
    ...(t.notes && { notes: t.notes }),
    ...(t.done && { done: true, done_at: t.updated_at }),
  });

  server.registerTool(
    "list_todos",
    {
      description: `The user's todos: open ones, plus done ones if include_done, or only those done since done_since. Times are ISO 8601; their time zone is ${opts.timezone}.`,
      inputSchema: { include_done: z.boolean().optional(), done_since: isoTime.optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ include_done, done_since }) => {
      const since = done_since ? Date.parse(done_since) : null;
      const keep = (t: { done: boolean; updated_at: string }) =>
        !t.done || (since !== null ? Date.parse(t.updated_at) >= since : !!include_done);
      return ok(store.snapshot().todos.filter(keep).map(brief));
    },
  );

  server.registerTool(
    "list_digests",
    {
      description: `Digests Cherry delivered (paper scout, evening plans, weekly reviews), newest first, in full. since is a date, YYYY-MM-DD, in ${opts.timezone}.`,
      inputSchema: { since: z.iso.date(), kind: z.enum(["paper_scout", "day_plan", "weekly_review"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ since, kind }) =>
      ok(
        store.db
          .prepare(
            `SELECT date, kind, title, body_md FROM digests WHERE date >= ? ${kind ? "AND kind = ?" : ""}
             ORDER BY date DESC, created_at DESC LIMIT 14`,
          )
          .all(...[since, ...(kind ? [kind] : [])]),
      ),
  );

  server.registerTool(
    "list_ideas",
    {
      description: "Research directions from paper-scout digests, newest first, with the user's status for each (new, starred, doing, done, dismissed).",
      inputSchema: { status: z.array(IdeaStatus).optional(), limit: z.number().int().min(1).max(100).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ status, limit }) =>
      ok(
        store.ideas({ status, limit: limit ?? 30 }).map((i) => ({
          title: i.title,
          status: i.status,
          date: i.date,
          feasibility: i.feasibility,
          novelty: i.novelty,
          ...(i.notes && { notes: i.notes }),
        })),
      ),
  );

  server.registerTool(
    "add_todo",
    {
      description: `Add a todo for the user. due_at is ISO 8601 with an offset (their time zone is ${opts.timezone}); omit it for no deadline.`,
      inputSchema: {
        title: z.string().min(1).max(500),
        due_at: isoTime.optional(),
        priority: priority.optional(),
        notes: z.string().max(10_000).optional(),
      },
    },
    async (a) => {
      const todo_id = randomUUID();
      const e = post("todo.created", { todo_id, ...a });
      return e ? err(e) : ok({ added: { todo_id, ...a } });
    },
  );

  server.registerTool(
    "update_todo",
    {
      description: "Change a todo's title, deadline (null clears it), priority or notes.",
      inputSchema: {
        todo_id: z.string(),
        title: z.string().min(1).max(500).optional(),
        due_at: isoTime.nullable().optional(),
        priority: priority.optional(),
        notes: z.string().max(10_000).optional(),
      },
    },
    async ({ todo_id, ...fields }) => {
      if (!todo(todo_id)) return err(`No todo ${todo_id}. Call list_todos for the ids.`);
      const e = post("todo.updated", { todo_id, fields });
      return e ? err(e) : ok({ updated: brief(todo(todo_id)!) });
    },
  );

  for (const [name, type, verb] of [
    ["complete_todo", "todo.completed", "Mark a todo done."],
    ["reopen_todo", "todo.reopened", "Mark a done todo as not done."],
  ] as const) {
    server.registerTool(name, { description: verb, inputSchema: { todo_id: z.string() } }, async ({ todo_id }) => {
      const t = todo(todo_id);
      if (!t) return err(`No todo ${todo_id}. Call list_todos for the ids.`);
      const e = post(type, { todo_id });
      return e ? err(e) : ok(`${type === "todo.completed" ? "Done" : "Reopened"}: ${t.title}`);
    });
  }

  server.registerTool(
    "delete_todo",
    {
      description:
        "Ask to delete a todo. This does NOT delete it: a card with Delete / Keep it buttons appears in the chat, and only the user's tap deletes. Tell them to tap Delete on the card.",
      inputSchema: { todo_id: z.string() },
    },
    async ({ todo_id }) => {
      const t = todo(todo_id);
      if (!t) return err(`No todo ${todo_id}. Call list_todos for the ids.`);
      store.emit("chat.action_proposed", {
        action_id: randomUUID(),
        thread_id: opts.activeThread(),
        action: { kind: "todo.delete", todo_id, title: t.title.slice(0, 500) },
      });
      return ok(`A card asking to delete "${t.title}" is in the chat. It is not deleted unless the user taps Delete there.`);
    },
  );

  server.registerTool(
    "list_notices",
    { description: "Notices waiting for the user (digests, reminders, job results).", annotations: { readOnlyHint: true } },
    async () =>
      ok(
        store.snapshot().outbox.map((o) => ({
          outbox_id: o.outbox_id,
          kind: o.kind,
          title: o.title,
          priority: o.priority,
          ...(o.snoozed_until && { snoozed_until: o.snoozed_until }),
        })),
      ),
  );

  server.registerTool(
    "dismiss_notice",
    { description: "Mark a notice as dealt with (clears it on every device).", inputSchema: { outbox_id: z.string() } },
    async ({ outbox_id }) => {
      if (!store.snapshot().outbox.some((o) => o.outbox_id === outbox_id)) return err(`No open notice ${outbox_id}.`);
      const e = post("outbox.acked", { outbox_id });
      return e ? err(e) : ok("Dismissed.");
    },
  );

  server.registerTool(
    "snooze_notice",
    {
      description: "Hide a notice for a while; it comes back afterwards.",
      inputSchema: { outbox_id: z.string(), minutes: z.number().int().min(1).max(7 * 24 * 60) },
    },
    async ({ outbox_id, minutes }) => {
      if (!store.snapshot().outbox.some((o) => o.outbox_id === outbox_id)) return err(`No open notice ${outbox_id}.`);
      const until = new Date(Date.now() + minutes * 60_000).toISOString();
      const e = post("outbox.snoozed", { outbox_id, until });
      return e ? err(e) : ok(`Snoozed until ${until}.`);
    },
  );

  return server;
}

/** POST /mcp: one stateless MCP exchange per request, for agent tokens only. */
export function registerMcpRoute(app: FastifyInstance, store: Store, opts: McpOptions) {
  app.post("/mcp", async (req, reply) => {
    const agent = authenticate(store.db, bearer(req.headers.authorization), "agent");
    if (!agent) return reply.code(401).send({ error: "invalid or missing agent token" });
    const server = buildMcp(store, agent, opts);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });
  // Stateless: no server-initiated stream, no sessions to end.
  for (const method of ["GET", "DELETE"] as const) {
    app.route({ method, url: "/mcp", handler: async (_req, reply) => reply.code(405).header("Allow", "POST").send() });
  }
}
