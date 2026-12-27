import { randomUUID } from "node:crypto";
import {
  HubPayloads,
  parseClientEvent,
  type EventType,
  type GetEventsResult,
  type HubEventType,
  type ChatMessage,
  type ChatOverview,
  type ChatThread,
  type Idea,
  type NewEvent,
  type OutboxItem,
  type PayloadOf,
  type PostEventsResult,
  type Snapshot,
  type StoredEvent,
  type Todo,
} from "@afar/protocol";
import { tx, type Db } from "./db.ts";

type Listener = (e: StoredEvent) => void;
type Row = Record<string, unknown>;

export const HUB_DEVICE = "hub";

/**
 * The event log plus its projections. Every write goes through here so the
 * log and the tables can never disagree: an event and its projection commit
 * in the same transaction, and listeners hear about it only after commit.
 */
export class Store {
  private listeners = new Set<Listener>();
  constructor(
    readonly db: Db,
    private now: () => Date = () => new Date(),
  ) {}

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Append client events. Each is accepted, a duplicate (same id), or rejected. */
  appendClient(deviceId: string, events: NewEvent[]): PostEventsResult {
    const stored: StoredEvent[] = [];
    const results = tx(this.db, () =>
      events.map((e): PostEventsResult["results"][number] => {
        const dup = this.db.prepare("SELECT seq FROM events WHERE id = ?").get(e.id) as Row | undefined;
        if (dup) return { id: e.id, status: "duplicate", seq: Number(dup.seq) };
        const parsed = parseClientEvent(e);
        if (!parsed.ok) return { id: e.id, status: "rejected", error: parsed.error };
        const s = this.insert(e.id, parsed.type, parsed.payload, deviceId, e.created_at);
        stored.push(s);
        return { id: e.id, status: "accepted", seq: s.seq };
      }),
    );
    this.notify(stored);
    return { results };
  }

  /** Emit a hub-originated event (outbox, jobs, digests). */
  emit<T extends HubEventType>(type: T, payload: PayloadOf<T>): StoredEvent {
    const parsed = HubPayloads[type].parse(payload);
    const at = this.now().toISOString();
    const s = tx(this.db, () => this.insert(randomUUID(), type, parsed, HUB_DEVICE, at));
    this.notify([s]);
    return s;
  }

  eventsAfter(after: number, limit = 500): GetEventsResult {
    const rows = this.db
      .prepare("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?")
      .all(after, limit + 1) as Row[];
    const has_more = rows.length > limit;
    const events = rows.slice(0, limit).map(toEvent);
    return { events, last_seq: events.at(-1)?.seq ?? after, has_more };
  }

  lastSeq(): number {
    const r = this.db.prepare("SELECT MAX(seq) AS s FROM events").get() as Row;
    return Number(r.s ?? 0);
  }

  snapshot(): Snapshot {
    return tx(this.db, () => ({
      seq: this.lastSeq(),
      todos: (this.db.prepare("SELECT * FROM todos WHERE deleted = 0 ORDER BY created_at").all() as Row[]).map(toTodo),
      pet_profile: Object.fromEntries(
        (this.db.prepare("SELECT key, value FROM pet_profile").all() as Row[]).map((r) => [
          r.key,
          JSON.parse(String(r.value)),
        ]),
      ),
      outbox: (this.db.prepare("SELECT * FROM outbox WHERE acked_at IS NULL ORDER BY created_at").all() as Row[]).map(
        toOutbox,
      ),
    }));
  }

  /** Ideas, newest first; `status` filters to those statuses. */
  ideas(opts: { status?: string[]; limit?: number } = {}): Idea[] {
    const status = opts.status?.length ? opts.status : null;
    const rows = this.db
      .prepare(
        `SELECT i.*, d.date FROM ideas i LEFT JOIN digests d ON d.digest_id = i.digest_id
         ${status ? `WHERE i.status IN (${status.map(() => "?").join(", ")})` : ""}
         ORDER BY i.created_at DESC, i.rowid LIMIT ?`,
      )
      .all(...(status ?? []), opts.limit ?? 100) as Row[];
    return rows.map(toIdea);
  }

  /** Every thread (everyday first, then by latest message) and the last `perThread` messages of each unarchived one. */
  chat(perThread = 50): ChatOverview {
    return tx(this.db, () => {
      const threads = (
        this.db
          .prepare("SELECT * FROM chat_threads ORDER BY kind = 'everyday' DESC, COALESCE(last_at, created_at) DESC")
          .all() as Row[]
      ).map(toThread);
      const messages = threads
        .filter((t) => !t.archived)
        .flatMap((t) => this.messages(t.thread_id, { limit: perThread }));
      return { threads, messages };
    });
  }

  thread(threadId: string): (ChatThread & { hermes_session: string | null }) | null {
    const r = this.db.prepare("SELECT * FROM chat_threads WHERE thread_id = ?").get(threadId) as Row | undefined;
    return r ? { ...toThread(r), hermes_session: (r.hermes_session as string | null) ?? null } : null;
  }

  /** A thread's messages, oldest first: the latest `limit`, or those before `beforeSeq`. */
  messages(threadId: string, opts: { beforeSeq?: number; limit?: number } = {}): ChatMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM chat_messages WHERE thread_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?")
      .all(threadId, opts.beforeSeq ?? Number.MAX_SAFE_INTEGER, opts.limit ?? 50) as Row[];
    return rows.reverse().map(toMessage);
  }

  /** Remember the Hermes session a topic thread continues. Hub-internal, not an event. */
  setHermesSession(threadId: string, session: string) {
    this.db.prepare("UPDATE chat_threads SET hermes_session = ? WHERE thread_id = ?").run(session, threadId);
  }

  // ------------------------------------------------------------ internals

  private insert(id: string, type: EventType, payload: unknown, deviceId: string, createdAt: string): StoredEvent {
    const received = this.now().toISOString();
    const r = this.db
      .prepare(
        "INSERT INTO events (id, type, payload, device_id, created_at, received_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(id, type, JSON.stringify(payload), deviceId, createdAt, received);
    const event: StoredEvent = {
      seq: Number(r.lastInsertRowid),
      id,
      type,
      payload,
      device_id: deviceId,
      created_at: createdAt,
      received_at: received,
    };
    this.project(event);
    return event;
  }

  /** Apply one event to the projection tables. Order of application = seq order. */
  private project(e: StoredEvent) {
    const db = this.db;
    const at = e.received_at;
    switch (e.type) {
      case "todo.created": {
        const p = e.payload as PayloadOf<"todo.created">;
        db.prepare(
          `INSERT OR IGNORE INTO todos (todo_id, title, notes, due_at, priority, tags, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(p.todo_id, p.title, p.notes ?? null, p.due_at ?? null, p.priority ?? "normal",
          JSON.stringify(p.tags ?? []), at, at);
        break;
      }
      case "todo.updated": {
        const { todo_id, fields } = e.payload as PayloadOf<"todo.updated">;
        const cols = Object.entries(fields).filter(([, v]) => v !== undefined);
        if (!cols.length) break;
        const sets = cols.map(([k]) => `${k} = ?`).join(", ");
        const vals = cols.map(([k, v]) => (k === "tags" ? JSON.stringify(v) : (v as string | null)));
        db.prepare(`UPDATE todos SET ${sets}, updated_at = ? WHERE todo_id = ? AND deleted = 0`).run(
          ...vals, at, todo_id,
        );
        break;
      }
      case "todo.completed":
      case "todo.reopened": {
        const { todo_id } = e.payload as { todo_id: string };
        db.prepare("UPDATE todos SET done = ?, updated_at = ? WHERE todo_id = ? AND deleted = 0").run(
          e.type === "todo.completed" ? 1 : 0, at, todo_id,
        );
        break;
      }
      case "todo.deleted": {
        const { todo_id } = e.payload as PayloadOf<"todo.deleted">;
        db.prepare("UPDATE todos SET deleted = 1, updated_at = ? WHERE todo_id = ?").run(at, todo_id);
        break;
      }
      case "pet_profile.updated": {
        // Last writer wins per field, by seq.
        const { fields } = e.payload as PayloadOf<"pet_profile.updated">;
        const up = db.prepare(
          `INSERT INTO pet_profile (key, value, updated_seq) VALUES (?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_seq = excluded.updated_seq`,
        );
        for (const [k, v] of Object.entries(fields)) if (v !== undefined) up.run(k, JSON.stringify(v), e.seq);
        break;
      }
      case "outbox.created": {
        const p = e.payload as PayloadOf<"outbox.created">;
        db.prepare(
          `INSERT OR IGNORE INTO outbox (outbox_id, kind, title, body, priority, ref, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        ).run(p.outbox_id, p.kind, p.title, p.body ?? null, p.priority, p.ref ?? null, at);
        break;
      }
      case "outbox.acked": {
        // First ack wins; an ack on one device cancels the item everywhere.
        const { outbox_id } = e.payload as PayloadOf<"outbox.acked">;
        db.prepare("UPDATE outbox SET acked_at = ?, acked_by = ? WHERE outbox_id = ? AND acked_at IS NULL").run(
          at, e.device_id, outbox_id,
        );
        break;
      }
      case "outbox.snoozed": {
        const { outbox_id, until } = e.payload as PayloadOf<"outbox.snoozed">;
        db.prepare(
          "UPDATE outbox SET snoozed_until = ?, notified_at = NULL, pushed_at = NULL WHERE outbox_id = ? AND acked_at IS NULL",
        ).run(until, outbox_id);
        break;
      }
      case "outbox.delivered": {
        const { outbox_id, channel } = e.payload as PayloadOf<"outbox.delivered">;
        if (channel === "device") db.prepare("UPDATE outbox SET notified_at = ? WHERE outbox_id = ?").run(at, outbox_id);
        else if (channel === "wechat") db.prepare("UPDATE outbox SET wechat_at = ? WHERE outbox_id = ?").run(at, outbox_id);
        else db.prepare("UPDATE outbox SET pushed_at = ?, push_count = push_count + 1 WHERE outbox_id = ?").run(at, outbox_id);
        break;
      }
      case "idea.created": {
        const p = e.payload as PayloadOf<"idea.created">;
        db.prepare(
          `INSERT OR IGNORE INTO ideas (idea_id, digest_id, title, builds_on, feasibility, feasibility_note,
             novelty, novelty_note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(p.idea_id, p.digest_id, p.title, JSON.stringify(p.builds_on), p.feasibility, p.feasibility_note ?? null,
          p.novelty, p.novelty_note ?? null, at, at);
        break;
      }
      case "idea.updated": {
        const { idea_id, fields } = e.payload as PayloadOf<"idea.updated">;
        const cols = Object.entries(fields).filter(([, v]) => v !== undefined);
        if (!cols.length) break;
        db.prepare(`UPDATE ideas SET ${cols.map(([k]) => `${k} = ?`).join(", ")}, updated_at = ? WHERE idea_id = ?`).run(
          ...cols.map(([, v]) => v as string), at, idea_id,
        );
        break;
      }
      case "chat.thread_created": {
        const p = e.payload as PayloadOf<"chat.thread_created">;
        db.prepare(
          "INSERT OR IGNORE INTO chat_threads (thread_id, kind, title, created_at, updated_at) VALUES (?, 'topic', ?, ?, ?)",
        ).run(p.thread_id, p.title, at, at);
        break;
      }
      case "chat.thread_updated": {
        const { thread_id, fields } = e.payload as PayloadOf<"chat.thread_updated">;
        if (fields.title !== undefined) db.prepare("UPDATE chat_threads SET title = ?, updated_at = ? WHERE thread_id = ?").run(fields.title, at, thread_id);
        if (fields.archived !== undefined) {
          db.prepare("UPDATE chat_threads SET archived = ?, updated_at = ? WHERE thread_id = ? AND kind = 'topic'").run(
            fields.archived ? 1 : 0, at, thread_id,
          );
        }
        break;
      }
      case "chat.sent": {
        const p = e.payload as PayloadOf<"chat.sent">;
        const ins = db
          .prepare(
            "INSERT OR IGNORE INTO chat_messages (message_id, thread_id, role, text, seq, created_at) VALUES (?, ?, 'user', ?, ?, ?)",
          )
          .run(p.message_id, p.thread_id, p.text, e.seq, at);
        if (ins.changes) {
          db.prepare("INSERT OR IGNORE INTO chat_runs (message_id, thread_id, created_at, updated_at) VALUES (?, ?, ?, ?)").run(
            p.message_id, p.thread_id, at, at,
          );
          db.prepare("UPDATE chat_threads SET last_at = ? WHERE thread_id = ?").run(at, p.thread_id);
        }
        break;
      }
      case "chat.replied":
      case "chat.failed": {
        const p = e.payload as { thread_id: string; reply_to: string; message_id?: string; text?: string; error?: string };
        db.prepare(
          `INSERT OR IGNORE INTO chat_messages (message_id, thread_id, role, text, reply_to, error, seq, created_at)
           VALUES (?, ?, 'cherry', ?, ?, ?, ?, ?)`,
        ).run(p.message_id ?? e.id, p.thread_id, p.text ?? "", p.reply_to, p.error ?? null, e.seq, at);
        db.prepare("UPDATE chat_runs SET status = ?, updated_at = ? WHERE message_id = ?").run(
          e.type === "chat.replied" ? "done" : "failed", at, p.reply_to,
        );
        db.prepare("UPDATE chat_threads SET last_at = ? WHERE thread_id = ?").run(at, p.thread_id);
        break;
      }
      case "chat.action_proposed": {
        const p = e.payload as PayloadOf<"chat.action_proposed">;
        const card = { action_id: p.action_id, ...p.action, decision: null };
        db.prepare(
          `INSERT OR IGNORE INTO chat_messages (message_id, thread_id, role, text, action, seq, created_at)
           VALUES (?, ?, 'cherry', ?, ?, ?, ?)`,
        ).run(p.action_id, p.thread_id, `Delete "${p.action.title}"?`, JSON.stringify(card), e.seq, at);
        db.prepare("UPDATE chat_threads SET last_at = ? WHERE thread_id = ?").run(at, p.thread_id);
        break;
      }
      case "chat.action_decided": {
        // First answer wins (two devices tapping at once).
        const { action_id, decision } = e.payload as PayloadOf<"chat.action_decided">;
        const row = db.prepare("SELECT action FROM chat_messages WHERE message_id = ?").get(action_id) as Row | undefined;
        if (!row?.action) break;
        const card = JSON.parse(String(row.action));
        if (card.decision) break;
        db.prepare("UPDATE chat_messages SET action = ? WHERE message_id = ?").run(JSON.stringify({ ...card, decision }), action_id);
        break;
      }
      default:
        // user.focus_*, job.*, digest.ready: log-only events, consumed by clients.
        break;
    }
  }

  private notify(events: StoredEvent[]) {
    for (const e of events) for (const fn of this.listeners) fn(e);
  }
}

function toEvent(r: Row): StoredEvent {
  return {
    seq: Number(r.seq),
    id: String(r.id),
    type: r.type as EventType,
    payload: JSON.parse(String(r.payload)),
    device_id: String(r.device_id),
    created_at: String(r.created_at),
    received_at: String(r.received_at),
  };
}

function toTodo(r: Row): Todo {
  return {
    todo_id: String(r.todo_id),
    title: String(r.title),
    ...(r.notes != null && { notes: String(r.notes) }),
    due_at: (r.due_at as string | null) ?? null,
    priority: r.priority as Todo["priority"],
    tags: JSON.parse(String(r.tags)),
    done: Boolean(r.done),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

function toIdea(r: Row): Idea {
  return {
    idea_id: String(r.idea_id),
    digest_id: String(r.digest_id),
    title: String(r.title),
    builds_on: JSON.parse(String(r.builds_on)),
    feasibility: r.feasibility as Idea["feasibility"],
    ...(r.feasibility_note != null && { feasibility_note: String(r.feasibility_note) }),
    novelty: r.novelty as Idea["novelty"],
    ...(r.novelty_note != null && { novelty_note: String(r.novelty_note) }),
    status: r.status as Idea["status"],
    notes: (r.notes as string | null) ?? null,
    date: String(r.date ?? ""),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

function toOutbox(r: Row): OutboxItem {
  return {
    outbox_id: String(r.outbox_id),
    kind: r.kind as OutboxItem["kind"],
    title: String(r.title),
    ...(r.body != null && { body: String(r.body) }),
    priority: r.priority as OutboxItem["priority"],
    ...(r.ref != null && { ref: String(r.ref) }),
    created_at: String(r.created_at),
    acked_at: (r.acked_at as string | null) ?? null,
    acked_by: (r.acked_by as string | null) ?? null,
    snoozed_until: (r.snoozed_until as string | null) ?? null,
    notified_at: (r.notified_at as string | null) ?? null,
    pushed_at: (r.pushed_at as string | null) ?? null,
  };
}

function toThread(r: Row): ChatThread {
  return {
    thread_id: String(r.thread_id),
    kind: r.kind === "everyday" ? "everyday" : "topic",
    title: String(r.title),
    archived: Number(r.archived) === 1,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    last_at: (r.last_at as string | null) ?? null,
  };
}

function toMessage(r: Row): ChatMessage {
  return {
    message_id: String(r.message_id),
    thread_id: String(r.thread_id),
    role: r.role === "user" ? "user" : "cherry",
    text: String(r.text),
    reply_to: (r.reply_to as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    action: r.action ? (JSON.parse(String(r.action)) as ChatMessage["action"]) : null,
    seq: Number(r.seq),
    created_at: String(r.created_at),
  };
}
