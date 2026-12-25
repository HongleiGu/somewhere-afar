// Keeps this device in step with the hub (docs/hub.md, "A new device / A returning device"):
//
//   launch  -> cached state + unsent events from IndexedDB, usable offline straight away
//   connect -> GET /health (is the hub there, was it reset?), snapshot on first run,
//              WS hello {after: seq}, backlog, caught_up, then live events
//   welcome -> POST the unsent events; each is dropped once it comes back over the WS
//   close   -> reconnect with backoff, and at once when the network or the tab comes back
//
// Browser APIs come in as `deps` so tests run it against fakes.
import type {
  ChatMessage,
  ChatOverview,
  Digest,
  GetEventsResult,
  Idea,
  NewEvent,
  NotifierStatus,
  PayloadOf,
  PostEventsResult,
  Snapshot,
  StoredEvent,
  WsHubFrame,
  ClientEventType,
} from "@afar/protocol";
import { EMPTY, STATE_VERSION, addMessage, apply, fromSnapshot, withChat, withPending, type State } from "./state.ts";

export type KV = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
};

type WsLike = {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

export type SyncDeps = {
  /** Hub origin, e.g. location.origin. */
  base: string;
  fetch: typeof fetch;
  WebSocket: new (url: string) => WsLike;
  kv: KV;
  now?: () => number;
  uuid?: () => string;
  /** Timer hooks (tests pass fakes). */
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
};

export type Status =
  | "signed_out" // no token yet
  | "offline" // can't reach the hub; working from the cache
  | "connecting"
  | "live" // caught up and listening
  | "bad_token";

export type EventMeta = { live: boolean };
export type ChatDelta = { thread_id: string; reply_to: string; delta: string };

const PRESENCE_EVERY_MS = 5 * 60_000;
const PING_EVERY_MS = 30_000;

export class Sync {
  confirmed: State = EMPTY;
  pending: NewEvent[] = [];
  status: Status = "signed_out";
  deviceId: string | null = null;
  notifier: NotifierStatus | null = null;
  lastError: string | null = null;

  private token: string | null = null;
  private ws: WsLike | null = null;
  private live = false;
  private sent = new Set<string>(); // pending ids posted and accepted, waiting to come back
  private posting = false;
  private retryMs = 1_000;
  private retryTimer: unknown = null;
  private pingTimer: unknown = null;
  private saveTimer: unknown = null;
  private lastPresence = 0;
  private gen = 0; // bumps on every (re)connect / sign-out so stale sockets are ignored
  private changeFns = new Set<() => void>();
  private eventFns = new Set<(e: StoredEvent, m: EventMeta) => void>();
  private readyFns = new Set<(s: State) => void>();
  private deltaFns = new Set<(d: ChatDelta) => void>();

  constructor(private deps: SyncDeps) {}

  private get now() {
    return this.deps.now?.() ?? Date.now();
  }
  private later(fn: () => void, ms: number) {
    return (this.deps.setTimeout ?? setTimeout)(fn, ms);
  }
  private cancel(h: unknown) {
    if (h !== null) (this.deps.clearTimeout ?? ((x: unknown) => clearTimeout(x as never)))(h);
  }

  /** The state the UI shows: confirmed plus unsent events. */
  get view(): State {
    return withPending(this.confirmed, this.pending);
  }
  get signedIn() {
    return this.token !== null;
  }

  onChange(fn: () => void) {
    this.changeFns.add(fn);
    return () => this.changeFns.delete(fn);
  }
  /** Every hub event, in seq order, once. `live` = after catch-up (worth a toast). */
  onEvent(fn: (e: StoredEvent, m: EventMeta) => void) {
    this.eventFns.add(fn);
    return () => this.eventFns.delete(fn);
  }
  /** The state was (re)loaded wholesale: from the cache at launch, or a fresh snapshot. */
  onReset(fn: (s: State) => void) {
    this.readyFns.add(fn);
    return () => this.readyFns.delete(fn);
  }
  /** Live text of a reply being written (never replayed; the finished reply is an event). */
  onDelta(fn: (d: ChatDelta) => void) {
    this.deltaFns.add(fn);
    return () => this.deltaFns.delete(fn);
  }
  private changed() {
    for (const fn of this.changeFns) fn();
  }
  private reset() {
    for (const fn of this.readyFns) fn(this.confirmed);
    this.changed();
  }

  // ------------------------------------------------------------ lifecycle

  /** Load the cache and, with a token, start syncing. */
  async open() {
    const kv = this.deps.kv;
    this.token = (await kv.get<string>("token")) ?? null;
    // Caches from older versions lack newer fields: fill them in from EMPTY.
    const cached = await kv.get<State>("state");
    this.confirmed = cached ? { ...EMPTY, ...cached, threads: { ...EMPTY.threads, ...cached.threads } } : EMPTY;
    // Built by an older version: keep showing it, but rebuild from the hub on connect (seq 0).
    if (cached && cached.version !== STATE_VERSION) this.confirmed = { ...this.confirmed, version: STATE_VERSION, seq: 0, chatLoaded: false };
    this.pending = (await kv.get<NewEvent[]>("pending")) ?? [];
    this.notifier = (await kv.get<NotifierStatus>("notifier")) ?? null;
    this.status = this.token ? "offline" : "signed_out";
    this.reset();
    if (this.token) void this.connect();
  }

  /** Check a device token against the hub and start fresh with it. */
  async signIn(token: string) {
    const res = await this.deps.fetch(`${this.deps.base}/v1/me`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401) throw new Error("The hub doesn't know that token.");
    if (!res.ok) throw new Error(`The hub said ${res.status}.`);
    if (token !== this.token) {
      this.confirmed = EMPTY;
      this.pending = [];
      await this.deps.kv.set("state", EMPTY);
      await this.deps.kv.set("pending", []);
    }
    this.token = token;
    await this.deps.kv.set("token", token);
    this.reset();
    await this.connect();
  }

  async signOut() {
    this.disconnect();
    this.token = null;
    this.confirmed = EMPTY;
    this.pending = [];
    this.status = "signed_out";
    for (const k of ["token", "state", "pending", "notifier"]) await this.deps.kv.del(k);
    this.reset();
  }

  /** Reconnect now (network back, tab visible again). No-op while connected. */
  wake() {
    if (this.token && (this.status === "offline" || this.status === "connecting") && !this.ws) void this.connect();
  }

  private disconnect() {
    this.gen++;
    this.cancel(this.retryTimer);
    this.cancel(this.pingTimer);
    this.retryTimer = this.pingTimer = null;
    const ws = this.ws;
    this.ws = null;
    this.live = false;
    ws?.close(1000, "bye");
  }

  private async connect() {
    this.disconnect();
    const gen = this.gen;
    this.status = "connecting";
    this.changed();
    try {
      const health = (await this.json<{ seq: number }>("/health", false));
      if (gen !== this.gen) return;
      if (health.seq < this.confirmed.seq || this.confirmed.seq === 0) await this.bootstrap(gen);
      if (gen !== this.gen) return;
      if (!this.confirmed.chatLoaded) await this.loadChat(gen);
      if (gen !== this.gen) return;
      void this.refreshNotifier();
    } catch (e) {
      if (gen !== this.gen) return;
      if (e instanceof HttpError && e.status === 401) return this.badToken();
      return this.retry(gen, e);
    }
    this.openSocket(gen);
  }

  /** First run, or the hub was reset: take its snapshot (plus ideas and the digest list). */
  private async bootstrap(gen: number) {
    const snap = await this.json<Snapshot>("/v1/snapshot");
    const [ideas, digests] = await Promise.all([
      this.json<{ ideas: Idea[] }>("/v1/ideas?limit=500").then((r) => r.ideas).catch(() => []),
      this.json<{ digests: Digest[] }>("/v1/digests?limit=200").then((r) => r.digests).catch(() => []),
    ]);
    if (gen !== this.gen) return;
    this.confirmed = fromSnapshot(snap, ideas, digests);
    await this.loadChat(gen);
    await this.deps.kv.set("state", this.confirmed);
    this.reset();
  }

  private async loadChat(gen: number) {
    const chat = await this.json<ChatOverview>("/v1/chat").catch(() => null);
    if (!chat || gen !== this.gen) return;
    this.confirmed = withChat(this.confirmed, chat);
    await this.deps.kv.set("state", this.confirmed);
    this.changed();
  }

  /** Older messages of a thread, before the oldest one on this device. Returns how many came. */
  async olderMessages(threadId: string): Promise<number> {
    const oldest = this.confirmed.messages[threadId]?.[0]?.seq;
    const q = oldest ? `?before_seq=${oldest}&limit=50` : "?limit=50";
    const { messages } = await this.json<{ messages: ChatMessage[] }>(`/v1/chat/${encodeURIComponent(threadId)}/messages${q}`);
    let all = this.confirmed.messages;
    for (const m of messages) all = addMessage(all, m);
    // addMessage keeps the newest MAX_MESSAGES; history beyond that stays on the hub.
    this.confirmed = { ...this.confirmed, messages: all };
    this.save();
    this.changed();
    return messages.length;
  }

  private openSocket(gen: number) {
    const url = this.deps.base.replace(/^http/, "ws") + "/v1/ws";
    const ws = new this.deps.WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      if (gen !== this.gen) return;
      ws.send(JSON.stringify({ type: "hello", token: this.token, after: this.confirmed.seq }));
    };
    ws.onmessage = (m) => {
      if (gen !== this.gen) return;
      let f: WsHubFrame;
      try {
        f = JSON.parse(String(m.data)) as WsHubFrame;
      } catch {
        return;
      }
      this.frame(f, gen);
    };
    ws.onclose = (ev) => {
      if (gen !== this.gen) return;
      this.ws = null;
      this.live = false;
      if (ev.code === 4003) return this.badToken();
      this.retry(gen, new Error(`socket closed (${ev.code})`));
    };
    ws.onerror = () => {}; // onclose follows
  }

  private frame(f: WsHubFrame, gen: number) {
    switch (f.type) {
      case "welcome":
        this.deviceId = f.device_id;
        this.retryMs = 1_000;
        this.lastError = null;
        this.schedulePing(gen);
        void this.flush();
        return;
      case "event":
        return this.receive(f.event);
      case "caught_up":
        this.live = true;
        this.status = "live";
        this.save();
        this.changed();
        void this.flush();
        return;
      case "pong":
        return;
      case "chat.delta":
        for (const fn of this.deltaFns) fn(f);
        return;
      case "error":
        this.lastError = f.error;
        this.changed();
        return;
    }
  }

  private receive(e: StoredEvent) {
    if (e.seq <= this.confirmed.seq) return; // already have it
    this.confirmed = apply(this.confirmed, e);
    const before = this.pending.length;
    this.pending = this.pending.filter((p) => p.id !== e.id);
    this.sent.delete(e.id);
    if (this.pending.length !== before) void this.deps.kv.set("pending", this.pending);
    for (const fn of this.eventFns) fn(e, { live: this.live });
    this.save();
    this.changed();
  }

  private retry(gen: number, e: unknown) {
    if (gen !== this.gen) return;
    this.lastError = e instanceof Error ? e.message : String(e);
    this.status = "offline";
    this.changed();
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 30_000);
    this.retryTimer = this.later(() => {
      if (gen === this.gen) void this.connect();
    }, wait);
  }

  private badToken() {
    this.disconnect();
    this.status = "bad_token";
    this.lastError = "The hub no longer accepts this device's token.";
    this.changed();
  }

  private schedulePing(gen: number) {
    this.pingTimer = this.later(() => {
      if (gen !== this.gen || !this.ws) return;
      this.ws.send(JSON.stringify({ type: "ping" }));
      this.schedulePing(gen);
    }, PING_EVERY_MS);
  }

  private save() {
    if (this.saveTimer !== null) return;
    this.saveTimer = this.later(() => {
      this.saveTimer = null;
      void this.deps.kv.set("state", this.confirmed);
    }, 300);
  }

  // ------------------------------------------------------------ writing

  /** Record a change. It shows at once, is kept across restarts, and is sent when the hub is reachable. */
  emit<T extends ClientEventType>(type: T, payload: PayloadOf<T>) {
    const e: NewEvent = {
      id: this.deps.uuid?.() ?? crypto.randomUUID(),
      type,
      payload,
      created_at: new Date(this.now).toISOString(),
    };
    this.pending = [...this.pending, e];
    void this.deps.kv.set("pending", this.pending);
    this.changed();
    void this.flush();
    return e.id;
  }

  /** POST the unsent events (only once the socket said welcome, so their echoes can't be missed). */
  async flush(): Promise<void> {
    if (this.posting || !this.ws || this.deviceId === null) return;
    const batch = this.pending.filter((p) => !this.sent.has(p.id)).slice(0, 500);
    if (!batch.length) return;
    this.posting = true;
    try {
      const res = await this.json<PostEventsResult>("/v1/events", true, { events: batch });
      const rejected = new Set<string>();
      for (const r of res.results) {
        if (r.status === "rejected") {
          rejected.add(r.id);
          this.lastError = `The hub rejected a change: ${r.error}`;
        } else if (r.seq <= this.confirmed.seq) rejected.add(r.id); // already seen come back
        else this.sent.add(r.id);
      }
      if (rejected.size) {
        this.pending = this.pending.filter((p) => !rejected.has(p.id));
        await this.deps.kv.set("pending", this.pending);
        this.changed();
      }
    } catch (e) {
      this.lastError = e instanceof Error ? e.message : String(e);
      this.changed();
      return; // stays pending; the next welcome retries
    } finally {
      this.posting = false;
    }
    if (this.pending.some((p) => !this.sent.has(p.id))) return this.flush();
  }

  /** The user did something here. Tells the hub's notifier at most every 5 minutes. */
  active() {
    if (!this.token || this.now - this.lastPresence < PRESENCE_EVERY_MS) return;
    this.lastPresence = this.now;
    if (this.ws && this.deviceId !== null) this.ws.send(JSON.stringify({ type: "active" }));
    else void this.json("/v1/presence", true, undefined, "POST").catch(() => (this.lastPresence = 0));
  }

  // ------------------------------------------------------------ reads that aren't events

  async refreshNotifier() {
    try {
      this.notifier = await this.json<NotifierStatus>("/v1/notifier");
      await this.deps.kv.set("notifier", this.notifier);
      this.changed();
    } catch {
      // keep the cached one
    }
    return this.notifier;
  }

  /** A digest's markdown: cached forever once fetched (digests don't change). */
  async digestBody(id: string): Promise<string | null> {
    const key = `digest:${id}`;
    const cached = await this.deps.kv.get<string>(key);
    if (cached !== undefined) return cached;
    try {
      const d = await this.json<Digest>(`/v1/digests/${encodeURIComponent(id)}`);
      if (d.body_md !== undefined) await this.deps.kv.set(key, d.body_md);
      return d.body_md ?? null;
    } catch {
      return null;
    }
  }

  /** Page the log from a cursor (devtools / repair). */
  events(after: number) {
    return this.json<GetEventsResult>(`/v1/events?after=${after}`);
  }

  async testPush() {
    await this.json("/v1/notifier/test", true, undefined, "POST");
  }

  private async json<T>(path: string, auth = true, body?: unknown, method?: string): Promise<T> {
    const headers: Record<string, string> = {};
    if (auth && this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await this.deps.fetch(`${this.deps.base}${path}`, {
      method: method ?? (body !== undefined ? "POST" : "GET"),
      headers,
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      const msg = await res.json().then((b: { error?: unknown }) => String(b.error ?? "")).catch(() => "");
      throw new HttpError(res.status, `${path}: ${res.status}${msg ? ` ${msg}` : ""}`);
    }
    return (res.status === 204 ? undefined : await res.json()) as T;
  }
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
