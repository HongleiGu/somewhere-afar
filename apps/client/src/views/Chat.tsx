// Chat with Cherry: the everyday thread (she sees your todos, notices and recent chat)
// and topic threads (one Hermes session each, for going deep on one question).
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { EVERYDAY_THREAD, type ChatMessage, type ChatThread } from "@afar/protocol";
import { clock, status, streaming, sync, view } from "../store.ts";
import { when } from "../time.ts";

const NEW = "new";
const PAGE = 50;

/** `id`: a thread id, "new" for a new topic, or nothing for the everyday thread. */
export function Chat({ id }: { id?: string }) {
  const s = view.value;
  const threadId = id ?? EVERYDAY_THREAD;
  const thread = threadId === NEW ? null : s.threads[threadId];
  const [showArchived, setShowArchived] = useState(false);

  const topics = Object.values(s.threads)
    .filter((t) => t.kind === "topic")
    .sort((a, b) => (b.last_at ?? b.created_at).localeCompare(a.last_at ?? a.created_at));
  const open = topics.filter((t) => !t.archived);
  const archived = topics.filter((t) => t.archived);

  // Opening a thread clears its "Cherry replied" notices.
  useEffect(() => {
    for (const o of Object.values(view.value.outbox)) {
      if (o.ref === `chat:${threadId}`) sync.emit("outbox.acked", { outbox_id: o.outbox_id });
    }
  }, [threadId, Object.keys(s.outbox).length]);

  return (
    <section class="chat">
      <nav class="threads">
        <ThreadLink t={s.threads[EVERYDAY_THREAD]!} on={threadId === EVERYDAY_THREAD} />
        <a href="#/chat/new" class={`new${threadId === NEW ? " on" : ""}`}>
          + New topic
        </a>
        {open.map((t) => (
          <ThreadLink key={t.thread_id} t={t} on={t.thread_id === threadId} />
        ))}
        {archived.length > 0 && (
          <button class="link small" onClick={() => setShowArchived(!showArchived)}>
            {showArchived ? "Hide" : "Show"} {archived.length} archived
          </button>
        )}
        {showArchived && archived.map((t) => <ThreadLink key={t.thread_id} t={t} on={t.thread_id === threadId} />)}
      </nav>
      {threadId === NEW ? (
        <NewTopic />
      ) : thread ? (
        <Thread key={thread.thread_id} thread={thread} messages={s.messages[thread.thread_id] ?? []} />
      ) : (
        <p class="muted">This thread isn't on this device yet.</p>
      )}
    </section>
  );
}

function ThreadLink({ t, on }: { t: ChatThread; on: boolean }) {
  return (
    <a href={t.kind === "everyday" ? "#/chat" : `#/chat/${encodeURIComponent(t.thread_id)}`} class={on ? "on" : ""}>
      {t.kind === "everyday" ? "☀ Everyday" : t.title}
    </a>
  );
}

function NewTopic() {
  return (
    <div class="thread">
      <header class="thread-head">
        <h2>New topic</h2>
      </header>
      <p class="muted small">
        A topic gets its own conversation that Cherry keeps in mind as it goes: good for one question you'll dig into. Everyday
        things (what's on, quick asks) belong in Everyday, where she sees your todos and notices.
      </p>
      <Composer
        placeholder="What do you want to dig into?"
        onSend={(text) => {
          const thread_id = crypto.randomUUID();
          const title = text.split("\n")[0]!.trim().slice(0, 60) || "Topic";
          sync.emit("chat.thread_created", { thread_id, title });
          sync.emit("chat.sent", { thread_id, message_id: crypto.randomUUID(), text });
          location.hash = `#/chat/${encodeURIComponent(thread_id)}`;
        }}
      />
    </div>
  );
}

function Thread({ thread, messages }: { thread: ChatThread; messages: ChatMessage[] }) {
  const now = clock.value;
  const live = streaming.value;
  const unsent = new Set(
    sync.pending.filter((p) => p.type === "chat.sent").map((p) => (p.payload as { message_id: string }).message_id),
  );
  const answered = new Set(messages.filter((m) => m.reply_to).map((m) => m.reply_to!));
  const waiting = messages.filter((m) => m.role === "user" && !answered.has(m.message_id));
  const list = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState(messages.length >= PAGE);
  const [loading, setLoading] = useState(false);

  // Keep the newest message in view as the conversation grows (and as a reply streams in).
  const streamLen = waiting.reduce((n, m) => n + (live[m.message_id]?.length ?? 0), 0);
  useLayoutEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streamLen]);

  const rename = () => {
    const title = prompt("Rename this topic", thread.title)?.trim();
    if (title && title !== thread.title) sync.emit("chat.thread_updated", { thread_id: thread.thread_id, fields: { title: title.slice(0, 200) } });
  };
  const send = (text: string) => sync.emit("chat.sent", { thread_id: thread.thread_id, message_id: crypto.randomUUID(), text });

  return (
    <div class="thread">
      <header class="thread-head">
        <h2>{thread.kind === "everyday" ? "Everyday" : thread.title}</h2>
        {thread.kind === "topic" && (
          <div class="actions">
            <button class="quiet" onClick={rename}>
              Rename
            </button>
            <button
              class="quiet"
              onClick={() => sync.emit("chat.thread_updated", { thread_id: thread.thread_id, fields: { archived: !thread.archived } })}
            >
              {thread.archived ? "Unarchive" : "Archive"}
            </button>
          </div>
        )}
      </header>
      <div class="messages" ref={list}>
        {more && (
          <button
            class="link small"
            disabled={loading || status.value !== "live"}
            onClick={async () => {
              setLoading(true);
              try {
                setMore((await sync.olderMessages(thread.thread_id)) >= PAGE);
              } finally {
                setLoading(false);
              }
            }}
          >
            {loading ? "Loading…" : "Earlier messages"}
          </button>
        )}
        {messages.length === 0 && (
          <p class="muted small">
            {thread.kind === "everyday" ? "Ask Cherry anything about your day." : "Say what you'd like to explore."}
          </p>
        )}
        {messages.map((m) => (
          <Message key={m.message_id} m={m} now={now} unsent={unsent.has(m.message_id)} onRetry={send} messages={messages} />
        ))}
        {waiting.map((m) =>
          live[m.message_id] ? (
            <div key={`live-${m.message_id}`} class="msg cherry streaming">
              <Markdown text={live[m.message_id]!} />
            </div>
          ) : unsent.has(m.message_id) ? null : (
            <div key={`wait-${m.message_id}`} class="msg cherry thinking" aria-label="Cherry is thinking">
              <span />
              <span />
              <span />
            </div>
          ),
        )}
      </div>
      <Composer placeholder={`Message ${view.value.profile.name ?? "Cherry"}`} onSend={send} />
    </div>
  );
}

function Message(props: { m: ChatMessage; now: number; unsent: boolean; onRetry: (text: string) => void; messages: ChatMessage[] }) {
  const { m, now, unsent } = props;
  if (m.role === "user") {
    return (
      <div class="msg user">
        <p>{m.text}</p>
        <span class="meta">{unsent ? (status.value === "live" ? "sending…" : "waiting for the hub") : when(m.created_at, now)}</span>
      </div>
    );
  }
  if (m.action) return <ActionCard m={m} />;
  if (m.error) {
    const asked = props.messages.find((x) => x.message_id === m.reply_to);
    return (
      <div class="msg cherry failed">
        <p>Couldn't answer: {m.error}</p>
        {asked && (
          <button class="small-btn" onClick={() => props.onRetry(asked.text)}>
            Ask again
          </button>
        )}
      </div>
    );
  }
  return (
    <div class="msg cherry">
      <Markdown text={m.text} />
      <span class="meta">{when(m.created_at, now)}</span>
    </div>
  );
}

/** Something Cherry wants to do that needs a yes. Confirm makes the change from this device. */
function ActionCard({ m }: { m: ChatMessage }) {
  const a = m.action!;
  const exists = !!view.value.todos[a.todo_id];
  const decide = (decision: "confirmed" | "cancelled") => {
    if (decision === "confirmed" && exists) sync.emit("todo.deleted", { todo_id: a.todo_id });
    sync.emit("chat.action_decided", { action_id: a.action_id, decision });
  };
  return (
    <div class={`msg cherry action ${a.decision ?? "open"}`}>
      <p>
        Delete the todo <strong>{a.title}</strong>?
      </p>
      {a.decision === "confirmed" ? (
        <span class="meta">Deleted</span>
      ) : a.decision === "cancelled" ? (
        <span class="meta">Kept</span>
      ) : !exists ? (
        <span class="meta">Already gone</span>
      ) : (
        <div class="actions">
          <button class="danger" onClick={() => decide("confirmed")}>
            Delete
          </button>
          <button class="quiet" onClick={() => decide("cancelled")}>
            Keep it
          </button>
        </div>
      )}
    </div>
  );
}

function Markdown({ text }: { text: string }) {
  const html = useMemo(() => DOMPurify.sanitize(marked.parse(text, { async: false })), [text]);
  return <div class="markdown-inline" dangerouslySetInnerHTML={{ __html: html }} />;
}

function Composer({ placeholder, onSend }: { placeholder: string; onSend: (text: string) => void }) {
  const [text, setText] = useState("");
  const area = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
    el.style.overflowY = el.scrollHeight > 200 ? "auto" : "hidden";
  }, [text]);
  const submit = () => {
    const t = text.trim();
    if (!t) return;
    onSend(t.slice(0, 20_000));
    setText("");
  };
  return (
    <form
      class="composer"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <textarea
        ref={area}
        rows={1}
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        onInput={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
            e.preventDefault();
            submit();
          }
        }}
      />
      <button type="submit" disabled={!text.trim()}>
        Send
      </button>
    </form>
  );
}
