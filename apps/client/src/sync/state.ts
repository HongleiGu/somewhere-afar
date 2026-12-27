// The client's copy of the hub's state, rebuilt from events with the same rules as the
// hub's projections (apps/hub/src/store.ts). `confirmed` is what the hub has acknowledged
// (up to `seq`); the UI shows `confirmed` plus the events still waiting to be sent.
import {
  EVERYDAY_THREAD,
  type ChatMessage,
  type ChatOverview,
  type ChatThread,
  type Digest,
  type Idea,
  type NewEvent,
  type OutboxItem,
  type PayloadOf,
  type Snapshot,
  type StoredEvent,
  type Todo,
} from "@afar/protocol";

export type Job = { job_id: string; kind: string; title: string; started_at: string; tool?: string };

/**
 * Bump when the reducer learns new event types or fields. A device whose cache was built by
 * an older version skipped those events (and moved its cursor past them), so it rebuilds
 * from the hub's snapshot once.
 */
export const STATE_VERSION = 2;

export type State = {
  /** The STATE_VERSION that built this state. */
  version: number;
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
  threads: Record<string, ChatThread>;
  /** Each thread's messages, oldest first (the latest MAX_MESSAGES kept on the device). */
  messages: Record<string, ChatMessage[]>;
  /** False until the chat overview was fetched once (also true of caches from before chat). */
  chatLoaded: boolean;
};

export const MAX_MESSAGES = 500;

const EVERYDAY: ChatThread = {
  thread_id: EVERYDAY_THREAD, kind: "everyday", title: "Everyday", archived: false,
  created_at: "1970-01-01T00:00:00.000Z", updated_at: "1970-01-01T00:00:00.000Z", last_at: null,
};

export const EMPTY: State = {
  version: STATE_VERSION,
  seq: 0, todos: {}, outbox: {}, profile: {}, ideas: {}, digests: {}, jobs: {}, focusUntil: null,
  threads: { [EVERYDAY_THREAD]: EVERYDAY }, messages: {}, chatLoaded: false,
};

/** Add (or fill in) the chat overview from GET /v1/chat, keeping anything already here. */
export function withChat(s: State, chat: ChatOverview): State {
  const threads = { ...s.threads };
  for (const t of chat.threads) threads[t.thread_id] = { ...t, ...pickNewer(s.threads[t.thread_id], t) };
  let messages = s.messages;
  for (const m of chat.messages) messages = addMessage(messages, m);
  return { ...s, threads, messages, chatLoaded: true };
}
const pickNewer = (a: ChatThread | undefined, b: ChatThread) => (a && a.updated_at > b.updated_at ? a : b);

/** Insert a message into its thread, by seq, once. */
export function addMessage(all: State["messages"], m: ChatMessage): State["messages"] {
  const list = all[m.thread_id] ?? [];
  if (list.some((x) => x.message_id === m.message_id)) return all;
  const next = [...list, m].sort((a, b) => a.seq - b.seq);
  return { ...all, [m.thread_id]: next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next };
}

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

const touched = (s: State, threadId: string, at: string): State => {
  const t = s.threads[threadId];
  return t ? { ...s, threads: { ...s.threads, [threadId]: { ...t, last_at: at } } } : s;
};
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
    case "chat.thread_created": {
      const p = e.payload as PayloadOf<"chat.thread_created">;
      if (s.threads[p.thread_id]) return s;
      const t: ChatThread = { thread_id: p.thread_id, kind: "topic", title: p.title, archived: false, created_at: at, updated_at: at, last_at: null };
      return { ...s, threads: set(s.threads, p.thread_id, t) };
    }
    case "chat.thread_updated": {
      const { thread_id, fields } = e.payload as PayloadOf<"chat.thread_updated">;
      const t = s.threads[thread_id];
      if (!t) return s;
      const archived = t.kind === "topic" && fields.archived !== undefined ? fields.archived : t.archived;
      return { ...s, threads: set(s.threads, thread_id, { ...t, ...(fields.title && { title: fields.title }), archived, updated_at: at }) };
    }
    case "chat.sent": {
      const p = e.payload as PayloadOf<"chat.sent">;
      const m: ChatMessage = { message_id: p.message_id, thread_id: p.thread_id, role: "user", text: p.text, reply_to: null, error: null, action: null, seq: e.seq, created_at: at };
      return touched({ ...s, messages: addMessage(s.messages, m) }, p.thread_id, at);
    }
    case "chat.action_proposed": {
      const p = e.payload as PayloadOf<"chat.action_proposed">;
      const m: ChatMessage = {
        message_id: p.action_id, thread_id: p.thread_id, role: "cherry", text: `Delete "${p.action.title}"?`,
        reply_to: null, error: null, action: { action_id: p.action_id, ...p.action, decision: null }, seq: e.seq, created_at: at,
      };
      return touched({ ...s, messages: addMessage(s.messages, m) }, p.thread_id, at);
    }
    case "chat.action_decided": {
      // First answer wins, as on the hub.
      const { action_id, decision } = e.payload as PayloadOf<"chat.action_decided">;
      for (const [tid, list] of Object.entries(s.messages)) {
        const i = list.findIndex((m) => m.action?.action_id === action_id);
        if (i < 0) continue;
        const m = list[i]!;
        if (m.action!.decision) return s;
        const next = [...list];
        next[i] = { ...m, action: { ...m.action!, decision } };
        return { ...s, messages: { ...s.messages, [tid]: next } };
      }
      return s;
    }
    case "chat.replied":
    case "chat.failed": {
      const p = e.payload as { thread_id: string; reply_to: string; message_id?: string; text?: string; error?: string };
      const m: ChatMessage = {
        message_id: p.message_id ?? e.id, thread_id: p.thread_id, role: "cherry", text: p.text ?? "",
        reply_to: p.reply_to, error: p.error ?? null, action: null, seq: e.seq, created_at: at,
      };
      return touched({ ...s, messages: addMessage(s.messages, m) }, p.thread_id, at);
    }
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
      if (!o || channel === "wechat") return s; // a WeChat copy changes nothing on the devices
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
