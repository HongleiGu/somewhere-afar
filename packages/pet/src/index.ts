// The pet engine clients use: feed it hub events and clock ticks, render `view()`,
// animate on `nudge` / `emote`. It owns no timers; the client calls `tick()` (say every
// 30 s) and tests call it with a fake clock.
import { createActor } from "xstate";
import { inQuietHours, type PayloadOf, type QuietHours, type Snapshot, type StoredEvent } from "@afar/protocol";
import {
  activityOf,
  attentionOf,
  moodOf,
  petMachine,
  type Activity,
  type Attention,
  type MoodBand,
  type PetConfig,
  type PetEmitted,
  type PetEvent,
} from "./machine.ts";

export * from "./machine.ts";
export * from "./director.ts";
export { CLIENT_TRIGGERS, PACK_VERSION, ROLES, loadPack, parseClip, type Pack, type Report } from "./pack.ts";
export type { NudgeKind } from "./lines.ts";

export type PetView = {
  activity: Activity;
  mood: { value: number; band: MoodBand };
  attention: Attention;
  /** What the pet is saying right now, if anything. */
  bubble: { kind: string; text: string; ref?: string; urgent: boolean } | null;
  /** Open hub notices (un-acked outbox items): a badge, not a nudge. */
  notices: number;
  nudgesToday: number;
};

export type PetOptions = {
  at: number;
  seed?: number;
  quietHours?: QuietHours | null;
  dueSoonMinutes?: number;
  config?: Partial<PetConfig>;
};

type TodoIdx = { title: string; due: number | null; done: boolean; soonSent: boolean; overdueSent: boolean };

export function createPet(opts: PetOptions) {
  const actor = createActor(petMachine, {
    input: { at: opts.at, ...(opts.seed !== undefined && { seed: opts.seed }), ...(opts.config && { config: opts.config }) },
  }).start();
  const tz = actor.getSnapshot().context.config.timezone;
  const quietHours = opts.quietHours ?? null;
  const dueSoonMs = (opts.dueSoonMinutes ?? 30) * 60_000;

  const todos = new Map<string, TodoIdx>();
  const outbox = new Map<string, { title: string; urgent: boolean }>();
  let quiet: boolean | null = null;

  const send = (e: PetEvent) => actor.send(e);

  /** Clock: derives due-soon / overdue and quiet-hours edges, then lets the pet live a moment. */
  function tick(at: number) {
    const q = quietHours ? inQuietHours(new Date(at), tz, quietHours.start, quietHours.end) : false;
    if (q !== quiet) {
      if (q) send({ type: "quiet_hours.enter", at });
      else if (quiet !== null) send({ type: "quiet_hours.exit", at });
      quiet = q;
    }
    for (const [todo_id, t] of todos) {
      if (t.done || t.due === null) continue;
      if (!t.overdueSent && at >= t.due) {
        t.overdueSent = t.soonSent = true;
        send({ type: "todo.overdue", todo_id, title: t.title, at });
      } else if (!t.soonSent && at >= t.due - dueSoonMs) {
        t.soonSent = true;
        send({ type: "todo.due_soon", todo_id, title: t.title, at });
      }
    }
    send({ type: "tick", at });
  }

  /** When the next todo comes due soon or due, after `at` (ms), or null: so a caller can tick
   * right then instead of on its next round. */
  function nextEdge(at: number): number | null {
    let next: number | null = null;
    for (const t of todos.values()) {
      if (t.done || t.due === null) continue;
      const edge = !t.soonSent && t.due - dueSoonMs > at ? t.due - dueSoonMs : !t.overdueSent ? t.due : null;
      if (edge !== null && edge > at && (next === null || edge < next)) next = edge;
    }
    return next;
  }

  function upsertTodo(id: string, title: string | undefined, due: string | null | undefined, at: number) {
    const prev = todos.get(id);
    const dueMs = due === undefined ? (prev?.due ?? null) : due === null ? null : Date.parse(due);
    const moved = !prev || dueMs !== prev.due;
    // A todo that was already late when we first heard of it doesn't get a fresh "overdue" scolding.
    const late = !prev && dueMs !== null && dueMs <= at;
    todos.set(id, {
      title: title ?? prev?.title ?? "todo",
      due: dueMs,
      done: prev?.done ?? false,
      soonSent: moved ? late : prev!.soonSent,
      overdueSent: moved ? late : prev!.overdueSent,
    });
  }

  /** Map one hub event (live or replayed) onto the pet. */
  function hub(e: StoredEvent) {
    const at = Date.parse(e.received_at);
    switch (e.type) {
      case "todo.created": {
        const p = e.payload as PayloadOf<"todo.created">;
        upsertTodo(p.todo_id, p.title, p.due_at ?? null, at);
        break;
      }
      case "todo.updated": {
        const p = e.payload as PayloadOf<"todo.updated">;
        if (todos.has(p.todo_id)) upsertTodo(p.todo_id, p.fields.title, p.fields.due_at, at);
        break;
      }
      case "todo.completed": {
        const { todo_id } = e.payload as PayloadOf<"todo.completed">;
        const t = todos.get(todo_id);
        if (t && !t.done) {
          t.done = true;
          send({ type: "todo.done", todo_id, at });
        }
        break;
      }
      case "todo.reopened": {
        const t = todos.get((e.payload as PayloadOf<"todo.reopened">).todo_id);
        if (t) t.done = false;
        break;
      }
      case "todo.deleted":
        todos.delete((e.payload as PayloadOf<"todo.deleted">).todo_id);
        break;
      case "outbox.created": {
        const p = e.payload as PayloadOf<"outbox.created">;
        outbox.set(p.outbox_id, { title: p.title, urgent: p.priority === "urgent" });
        break;
      }
      case "outbox.delivered": {
        const p = e.payload as PayloadOf<"outbox.delivered">;
        const item = outbox.get(p.outbox_id);
        if (p.channel === "device" && item) send({ type: "notice", outbox_id: p.outbox_id, ...item, at });
        break;
      }
      case "outbox.acked":
      case "outbox.snoozed": {
        const { outbox_id } = e.payload as { outbox_id: string };
        outbox.delete(outbox_id);
        send({ type: "user.ack", outbox_id, at });
        break;
      }
      case "job.started": {
        const p = e.payload as PayloadOf<"job.started">;
        send({ type: "job.started", job_id: p.job_id, title: p.title, at });
        break;
      }
      case "job.finished": {
        const p = e.payload as PayloadOf<"job.finished">;
        send({ type: "job.finished", job_id: p.job_id, ok: p.status === "completed", at });
        break;
      }
      case "digest.ready":
        send({ type: "digest.ready", title: (e.payload as PayloadOf<"digest.ready">).title, at });
        break;
      case "user.focus_started": {
        const { minutes } = e.payload as PayloadOf<"user.focus_started">;
        send({ type: "user.focus_start", until: at + minutes * 60_000, at });
        break;
      }
      case "user.focus_ended":
        send({ type: "user.focus_end", at });
        break;
      default:
        break; // pet_profile, ideas, ...: nothing for the pet to feel
    }
  }

  /** Start from GET /v1/snapshot (todos + open notices), without alerts for old things. */
  function load(s: Snapshot, at: number) {
    for (const t of s.todos) {
      upsertTodo(t.todo_id, t.title, t.due_at ?? null, at);
      if (t.done) todos.get(t.todo_id)!.done = true;
    }
    for (const o of s.outbox) outbox.set(o.outbox_id, { title: o.title, urgent: o.priority === "urgent" });
  }

  function view(): PetView {
    const c = actor.getSnapshot().context;
    const a = c.alert;
    return {
      activity: activityOf(c),
      mood: { value: Math.round(c.mood), band: moodOf(c) },
      attention: attentionOf(c),
      bubble: a ? { kind: a.kind, text: a.text, ...(a.ref && { ref: a.ref }), urgent: a.urgent } : null,
      notices: outbox.size,
      nudgesToday: c.nudgesToday,
    };
  }

  return {
    hub,
    load,
    tick,
    nextEdge,
    view,
    /** Direct UI input: the user poked, acked the bubble, or shushed the pet. */
    active: (at: number) => send({ type: "user.active", at }),
    ack: (at: number) => send({ type: "user.ack", at }),
    snooze: (until: number, at: number) => send({ type: "user.snooze", until, at }),
    on<T extends PetEmitted["type"]>(type: T, fn: (e: Extract<PetEmitted, { type: T }>) => void) {
      return actor.on(type, fn as never).unsubscribe;
    },
    /** The raw actor state (for devtools and tests). */
    state: () => actor.getSnapshot().value as { activity: Activity; mood: MoodBand; attention: Attention },
    stop: () => actor.stop(),
  };
}

export type Pet = ReturnType<typeof createPet>;
