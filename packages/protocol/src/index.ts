// Shared contract between the hub and every client (Windows, Android, web).
//
// Everything that changes state is an event. Clients generate the event id
// (UUID), so retrying a POST is safe: the hub ignores ids it already has.
// The hub assigns `seq`, a strictly increasing number; devices sync by asking
// for "events after seq N" and then listening on the WebSocket.
import { z } from "zod";

export const PROTOCOL_VERSION = 1;

const id = z.string().min(1).max(64);
const isoTime = z.iso.datetime({ offset: true });
const title = z.string().min(1).max(500);

// ---------------------------------------------------------------- payloads

export const TodoFields = z.object({
  title,
  notes: z.string().max(10_000).optional(),
  due_at: isoTime.nullable().optional(),
  priority: z.enum(["low", "normal", "high"]).optional(),
  tags: z.array(z.string().max(50)).max(20).optional(),
});

// Notification settings (quiet hours etc.) live in the hub's .env, not here.
export const PetProfileFields = z
  .object({
    name: z.string().min(1).max(50),
  })
  .partial();

/** The permanent everyday thread. Every other thread is a topic, created by a client. */
export const EVERYDAY_THREAD = "everyday";
const chatText = z.string().trim().min(1).max(20_000);
export const ChatThreadFields = z
  .object({ title: z.string().trim().min(1).max(200), archived: z.boolean() })
  .partial();

export const IdeaStatus = z.enum(["new", "starred", "doing", "done", "dismissed"]);
export const IdeaFields = z.object({ status: IdeaStatus, notes: z.string().max(10_000) }).partial();

/** Events a client may send. */
export const ClientPayloads = {
  "todo.created": TodoFields.extend({ todo_id: id }),
  "todo.updated": z.object({ todo_id: id, fields: TodoFields.partial() }),
  "todo.completed": z.object({ todo_id: id }),
  "todo.reopened": z.object({ todo_id: id }),
  "todo.deleted": z.object({ todo_id: id }),
  "pet_profile.updated": z.object({ fields: PetProfileFields }),
  "outbox.acked": z.object({ outbox_id: id }),
  "outbox.snoozed": z.object({ outbox_id: id, until: isoTime }),
  "user.focus_started": z.object({ minutes: z.number().int().min(1).max(600) }),
  "user.focus_ended": z.object({}),
  "idea.updated": z.object({ idea_id: id, fields: IdeaFields }),
  /** A topic thread (its own Hermes session). The everyday thread always exists. */
  "chat.thread_created": z.object({ thread_id: id, title: z.string().trim().min(1).max(200) }),
  "chat.thread_updated": z.object({ thread_id: id, fields: ChatThreadFields }),
  /** A message from the user; the hub answers with chat.replied or chat.failed. */
  "chat.sent": z.object({ thread_id: id, message_id: id, text: chatText }),
  /** The user's answer to a chat.action_proposed card. On "confirmed" the same device also posts the change itself. */
  "chat.action_decided": z.object({ action_id: id, decision: z.enum(["confirmed", "cancelled"]) }),
} as const;

/** Events only the hub emits (clients posting these are rejected). */
export const HubPayloads = {
  "outbox.created": z.object({
    outbox_id: id,
    kind: z.enum(["digest", "reminder", "job", "info"]),
    title,
    body: z.string().max(4_000).optional(),
    priority: z.enum(["low", "normal", "urgent"]),
    ref: z.string().max(200).optional(), // e.g. "digest:2026-12-23"
  }),
  /** The notifier showed an outbox item: "device" = toast on an active client, "push" = phone (ntfy). */
  "outbox.delivered": z.object({ outbox_id: id, channel: z.enum(["device", "push", "wechat"]) }),
  "job.started": z.object({ job_id: id, kind: z.string().max(50), title }),
  "job.progress": z.object({ job_id: id, tool: z.string().max(100), preview: z.string().max(300).optional() }),
  "job.finished": z.object({
    job_id: id,
    status: z.enum(["completed", "failed", "cancelled"]),
    summary: z.string().max(2_000).optional(),
  }),
  "digest.ready": z.object({ digest_id: id, date: z.string(), title }),
  /** A research direction parsed from a digest. */
  "idea.created": z.object({
    idea_id: id,
    digest_id: id,
    title: z.string().min(1).max(1_000),
    builds_on: z.array(z.object({ arxiv_id: z.string().max(30), title: z.string().max(500) })).max(10),
    feasibility: z.enum(["high", "medium", "low", "unknown"]),
    feasibility_note: z.string().max(1_000).optional(),
    novelty: z.enum(["none_found", "partly", "done", "unknown"]),
    novelty_note: z.string().max(2_000).optional(),
  }),
  /** Cherry's answer to a chat.sent (streamed live as chat.delta frames first). */
  "chat.replied": z.object({ thread_id: id, message_id: id, reply_to: id, text: z.string().max(100_000) }),
  "chat.failed": z.object({ thread_id: id, reply_to: id, error: z.string().max(1_000) }),
  /** Cherry asked to do something that needs a yes (deleting a todo): a card with Confirm / Cancel. */
  "chat.action_proposed": z.object({
    action_id: id,
    thread_id: id,
    action: z.object({ kind: z.literal("todo.delete"), todo_id: id, title: z.string().max(500) }),
  }),
} as const;

export type ClientEventType = keyof typeof ClientPayloads;
export type HubEventType = keyof typeof HubPayloads;
export type EventType = ClientEventType | HubEventType;
export const CLIENT_EVENT_TYPES = Object.keys(ClientPayloads) as ClientEventType[];
export const HUB_EVENT_TYPES = Object.keys(HubPayloads) as HubEventType[];

export type PayloadOf<T extends EventType> = T extends ClientEventType
  ? z.infer<(typeof ClientPayloads)[T]>
  : T extends HubEventType
    ? z.infer<(typeof HubPayloads)[T]>
    : never;

// ---------------------------------------------------------------- envelopes

/** What a client sends. */
export const NewEvent = z.object({
  id: z.uuid(),
  type: z.string(),
  payload: z.unknown(),
  created_at: isoTime, // device clock, informational only; order is by seq
});
export type NewEvent = z.infer<typeof NewEvent>;

/** What the hub stores and sends back. */
export type StoredEvent = {
  seq: number;
  id: string;
  type: EventType;
  payload: unknown;
  device_id: string; // "hub" for hub-emitted events
  created_at: string;
  received_at: string;
};

/** Validate a client event's payload. Returns an error string or the parsed payload. */
export function parseClientEvent(e: NewEvent):
  | { ok: true; type: ClientEventType; payload: unknown }
  | { ok: false; error: string } {
  if ((HUB_EVENT_TYPES as string[]).includes(e.type)) {
    return { ok: false, error: `type ${e.type} is hub-only` };
  }
  const schema = (ClientPayloads as Record<string, z.ZodType>)[e.type];
  if (!schema) return { ok: false, error: `unknown type ${e.type}` };
  const r = schema.safeParse(e.payload);
  if (!r.success) return { ok: false, error: z.prettifyError(r.error) };
  return { ok: true, type: e.type as ClientEventType, payload: r.data };
}

// ---------------------------------------------------------------- HTTP API

/** POST /v1/events */
export const PostEventsBody = z.object({ events: z.array(NewEvent).min(1).max(500) });
export type PostEventsResult = {
  results: Array<
    | { id: string; status: "accepted" | "duplicate"; seq: number }
    | { id: string; status: "rejected"; error: string }
  >;
};

/** GET /v1/events?after=<seq>&limit=<n> */
export type GetEventsResult = { events: StoredEvent[]; last_seq: number; has_more: boolean };

/** GET /v1/snapshot: current state, for a fresh device; then sync from `seq`. */
export type Todo = z.infer<typeof TodoFields> & {
  todo_id: string;
  done: boolean;
  created_at: string;
  updated_at: string;
};
export type OutboxItem = z.infer<(typeof HubPayloads)["outbox.created"]> & {
  created_at: string;
  acked_at: string | null;
  acked_by: string | null;
  snoozed_until: string | null;
  notified_at: string | null; // toasted on an active device
  pushed_at: string | null; // pushed to the phone
};
export type Snapshot = {
  seq: number;
  todos: Todo[];
  pet_profile: z.infer<typeof PetProfileFields>;
  outbox: OutboxItem[]; // un-acked items only
};

// ---------------------------------------------------------------- jobs & digests

/** GET /v1/ideas?status=new,starred&limit=N (newest first) */
export type Idea = z.infer<(typeof HubPayloads)["idea.created"]> & {
  status: z.infer<typeof IdeaStatus>;
  notes: string | null;
  date: string; // the digest's date
  created_at: string;
  updated_at: string;
};

/** GET /v1/notifier: what the notifier currently thinks, plus the quiet window clients' pets use. */
export type NotifierStatus = {
  quiet_hours: QuietHours | null;
  timezone: string;
  present: boolean;
  last_active_at: string | null;
  focus: boolean;
  quiet: boolean;
  push: "ntfy" | "off";
};

/** GET /v1/digests (list, newest first; body omitted) and GET /v1/digests/:id */
export type Digest = {
  digest_id: string;
  kind: string;
  date: string;
  title: string;
  body_md?: string;
  created_at: string;
};

// ---------------------------------------------------------------- chat

export type ChatThread = {
  thread_id: string;
  kind: "everyday" | "topic";
  title: string;
  archived: boolean;
  created_at: string;
  updated_at: string;
  /** Time of the latest message, for ordering. */
  last_at: string | null;
};

export type ChatMessage = {
  message_id: string;
  thread_id: string;
  role: "user" | "cherry";
  text: string;
  /** For Cherry's messages: the user message answered. */
  reply_to: string | null;
  /** Set when Cherry couldn't answer (text is then empty). */
  error: string | null;
  /** A proposed action card (text is its summary). */
  action: ChatAction | null;
  seq: number;
  created_at: string;
};

export type ChatAction = {
  action_id: string;
  kind: "todo.delete";
  todo_id: string;
  title: string;
  decision: "confirmed" | "cancelled" | null;
};

/** GET /v1/chat: every thread, and the latest messages of each unarchived one (oldest first). */
export type ChatOverview = { threads: ChatThread[]; messages: ChatMessage[] };

export type JobRunStatus = "pending" | "running" | "completed" | "silent" | "failed" | "missed";

/** GET /v1/jobs: each schedule with its next slot and last run. POST /v1/jobs/:name/run starts one now. */
export type JobInfo = {
  name: string;
  kind: string;
  title: string;
  cron: string;
  timezone: string;
  enabled: boolean;
  next_at: string | null;
  last_run: {
    job_run_id: string;
    slot_at: string;
    trigger: string;
    status: JobRunStatus;
    started_at: string | null;
    finished_at: string | null;
    error: string | null;
  } | null;
};

// ---------------------------------------------------------------- time helpers (hub + pet)

export type QuietHours = { start: string; end: string }; // "HH:MM" each, may wrap midnight

/** Local "HH:MM" of `d` in `timeZone`. */
export function localHM(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);
}

/** Local YYYY-MM-DD of `d` in `timeZone`. */
export function localDay(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

/** Is `now` inside [start, end) in `timeZone`? Handles windows that wrap midnight. */
export function inQuietHours(now: Date, timeZone: string, start: string, end: string): boolean {
  if (start === end) return false;
  const t = localHM(now, timeZone);
  return start < end ? t >= start && t < end : t >= start || t < end;
}

// ---------------------------------------------------------------- WebSocket

/** Client -> hub frames. First frame must be `hello`. */
export const WsClientFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), token: z.string(), after: z.number().int().min(0) }),
  z.object({ type: z.literal("ping") }),
  /** Presence heartbeat: send on the first input after idle, then at most every 5 min while the user is active. */
  z.object({ type: z.literal("active") }),
]);
export type WsClientFrame = z.infer<typeof WsClientFrame>;

/** Hub -> client frames. */
export type WsHubFrame =
  | { type: "welcome"; device_id: string; protocol: number }
  | { type: "event"; event: StoredEvent }
  | { type: "caught_up"; seq: number }
  /** Live text of a reply being written. Not stored: the finished reply arrives as chat.replied. */
  | { type: "chat.delta"; thread_id: string; reply_to: string; delta: string }
  | { type: "pong" }
  | { type: "error"; error: string };
