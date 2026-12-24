// The client's copy of the hub's state, rebuilt from events with the same rules as the
// hub's projections (apps/hub/src/store.ts). `confirmed` is what the hub has acknowledged
// (up to `seq`); the UI shows `confirmed` plus the events still waiting to be sent.
import type { Digest, Idea, NewEvent, OutboxItem, PayloadOf, Snapshot, StoredEvent, Todo } from "@afar/protocol";

export type Job = { job_id: string; kind: string; title: string; started_at: string; tool?: string };

export type State = {
  seq: number;
  todos: Record<string, Todo>;
  /** Un-acked hub notices. */
  outbox: Record<string, OutboxItem>;
  profile: { name?: string };
  ideas: Record<string, Idea>;
  /** Digest list entries (no body). */
  digests: Record<string, Digest>;
  jobs: Record<string, Job>;
  /** Focus mode end, as an ISO time, or null. */
  focusUntil: string | null;
};

export const EMPTY: State = { seq: 0, todos: {}, outbox: {}, profile: {}, ideas: {}, digests: {}, jobs: {}, focusUntil: null };

export function fromSnapshot(s: Snapshot, ideas: Idea[] = [], digests: Digest[] = []): State {
  return {
    ...EMPTY,
    seq: s.seq,
    todos: Object.fromEntries(s.todos.map((t) => [t.todo_id, t])),
    outbox: Object.fromEntries(s.outbox.map((o) => [o.outbox_id, o])),
    profile: { ...s.pet_profile },
    ideas: Object.fromEntries(ideas.map((i) => [i.idea_id, i])),
    digests: Object.fromEntries(digests.map((d) => [d.digest_id, d])),
  };
}

/** Back to the hub's snapshot shape (for the pet's `load`). */
export function toSnapshot(s: State): Snapshot {
  return { seq: s.seq, todos: Object.values(s.todos), pet_profile: s.profile, outbox: Object.values(s.outbox) };
}

const set = <T>(rec: Record<string, T>, k: string, v: T) => ({ ...rec, [k]: v });
const drop = <T>(rec: Record<string, T>, k: string) => {
  const { [k]: _, ...rest } = rec;
  return rest;
};
const defined = <T extends object>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Apply one event. Pure; unknown or irrelevant events return the same state object. */
export function apply(s: State, e: StoredEvent): State {
  const at = e.received_at;
  const next = reduce(s, e, at);
  return e.seq > next.seq ? { ...next, seq: e.seq } : next;
}

function reduce(s: State, e: StoredEvent, at: string): State {
  switch (e.type) {
    case "todo.created": {
      const p = e.payload as PayloadOf<"todo.created">;
      if (s.todos[p.todo_id]) return s;
      const { todo_id, ...fields } = p;
      const todo: Todo = { priority: "normal", tags: [], due_at: null, ...fields, todo_id, done: false, created_at: at, updated_at: at };
      return { ...s, todos: set(s.todos, todo_id, todo) };
    }
    case "todo.updated": {
      const { todo_id, fields } = e.payload as PayloadOf<"todo.updated">;
      const t = s.todos[todo_id];
      if (!t) return s;
      return { ...s, todos: set(s.todos, todo_id, { ...t, ...defined(fields), updated_at: at }) };
    }
    case "todo.completed":
    case "todo.reopened": {
      const { todo_id } = e.payload as { todo_id: string };
      const t = s.todos[todo_id];
      if (!t) return s;
      return { ...s, todos: set(s.todos, todo_id, { ...t, done: e.type === "todo.completed", updated_at: at }) };
    }
    case "todo.deleted":
      return { ...s, todos: drop(s.todos, (e.payload as PayloadOf<"todo.deleted">).todo_id) };
    case "pet_profile.updated":
      return { ...s, profile: { ...s.profile, ...defined((e.payload as PayloadOf<"pet_profile.updated">).fields) } };
    case "outbox.created": {
      const p = e.payload as PayloadOf<"outbox.created">;
      if (s.outbox[p.outbox_id]) return s;
      const item: OutboxItem = {
        ...p, created_at: at, acked_at: null, acked_by: null, snoozed_until: null, notified_at: null, pushed_at: null,
      };
      return { ...s, outbox: set(s.outbox, p.outbox_id, item) };
    }
    case "outbox.acked":
      return { ...s, outbox: drop(s.outbox, (e.payload as PayloadOf<"outbox.acked">).outbox_id) };
    case "outbox.snoozed": {
      const { outbox_id, until } = e.payload as PayloadOf<"outbox.snoozed">;
      const o = s.outbox[outbox_id];
      if (!o) return s;
      return { ...s, outbox: set(s.outbox, outbox_id, { ...o, snoozed_until: until, notified_at: null, pushed_at: null }) };
    }
    case "outbox.delivered": {
      const { outbox_id, channel } = e.payload as PayloadOf<"outbox.delivered">;
      const o = s.outbox[outbox_id];
      if (!o) return s;
      const mark = channel === "device" ? { notified_at: at } : { pushed_at: at };
      return { ...s, outbox: set(s.outbox, outbox_id, { ...o, ...mark }) };
    }
    case "idea.created": {
      const p = e.payload as PayloadOf<"idea.created">;
      if (s.ideas[p.idea_id]) return s;
      const date = s.digests[p.digest_id]?.date ?? at.slice(0, 10);
      const idea: Idea = { ...p, status: "new", notes: null, date, created_at: at, updated_at: at };
      return { ...s, ideas: set(s.ideas, p.idea_id, idea) };
    }
    case "idea.updated": {
      const { idea_id, fields } = e.payload as PayloadOf<"idea.updated">;
      const i = s.ideas[idea_id];
      if (!i) return s;
      return { ...s, ideas: set(s.ideas, idea_id, { ...i, ...defined(fields), updated_at: at }) };
    }
    case "digest.ready": {
      const p = e.payload as PayloadOf<"digest.ready">;
      if (s.digests[p.digest_id]) return s;
      const d: Digest = { digest_id: p.digest_id, kind: "paper_scout", date: p.date, title: p.title, created_at: at };
      return { ...s, digests: set(s.digests, p.digest_id, d) };
    }
    case "job.started": {
      const p = e.payload as PayloadOf<"job.started">;
      return { ...s, jobs: set(s.jobs, p.job_id, { job_id: p.job_id, kind: p.kind, title: p.title, started_at: at }) };
    }
    case "job.progress": {
      const p = e.payload as PayloadOf<"job.progress">;
      const j = s.jobs[p.job_id];
      return j ? { ...s, jobs: set(s.jobs, p.job_id, { ...j, tool: p.tool }) } : s;
    }
    case "job.finished":
      return { ...s, jobs: drop(s.jobs, (e.payload as PayloadOf<"job.finished">).job_id) };
    case "user.focus_started": {
      const { minutes } = e.payload as PayloadOf<"user.focus_started">;
      return { ...s, focusUntil: new Date(Date.parse(at) + minutes * 60_000).toISOString() };
    }
    case "user.focus_ended":
      return { ...s, focusUntil: null };
    default:
      return s;
  }
}

/** An event this device made and hasn't seen come back from the hub yet, as if stored. */
export function asLocal(e: NewEvent, seq: number): StoredEvent {
  return { ...e, type: e.type as StoredEvent["type"], seq, device_id: "me", received_at: e.created_at };
}

/** What the UI shows: confirmed state with the unsent events on top (seq unchanged). */
export function withPending(s: State, pending: NewEvent[]): State {
  let out = s;
  for (const e of pending) out = apply(out, asLocal(e, s.seq));
  return { ...out, seq: s.seq };
}
