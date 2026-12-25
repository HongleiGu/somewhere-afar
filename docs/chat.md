# Chat

Talking to Cherry. The hub (`apps/hub/src/chat.ts`) runs the conversation and Hermes writes
the replies. Clients never talk to Hermes directly.

## Two kinds of thread, two kinds of memory

| | Everyday | Topic |
|---|---|---|
| How many | one, always there (`thread_id: "everyday"`) | one per subject you start ("+ New topic") |
| For | what's on, quick asks, the day's small things | one question you'll dig into over several messages |
| What the brain is given | a **fresh run** each message, with context the hub builds: the time, open todos, waiting notices, the latest digest, and the last 30 everyday messages | the thread's **own Hermes session**, continued with `session_id`. Hermes remembers the discussion; the hub sends only the new message |
| Instructions | brief and practical | go as deep as needed, use tools |

Both share Hermes's own long-term memory (its user profile and notes), which it keeps across
all sessions.

**Every message, in both kinds, is in the event log.** That's the transcript every device
shows, so it syncs to the phone, works offline, and survives a Hermes reset. Hermes's
sessions are only the brain's working memory for topics.

## Flow

1. A client posts `chat.sent {thread_id, message_id, text}`, or `chat.thread_created`
   first for a new topic, titled from the first line.
2. The projection stores the message and a `chat_runs` row in the same transaction, so a
   crash can't lose a question. On start, the hub answers anything left open.
3. The hub starts a Hermes run, using the message id as the idempotency key.
   - It emits `job.started {kind: "chat"}`, so the pet plays `talk`, and `job.progress` for tool calls.
   - The reply's text goes out live as WebSocket `chat.delta` frames. They aren't stored or replayed.
4. When the run finishes, the hub emits `chat.replied` (or `chat.failed` with the reason) and
   `job.finished`. For a topic, it records the Hermes session the run used.
5. If nobody is at a device by then, the reply also becomes a normal `info` notice
   (`ref: "chat:<thread>"`), so it reaches the phone. Opening that thread acks it.

- **One reply at a time per thread.** A second message waits for the first answer. Different
  threads run side by side.
- **Focus mode** doesn't hold back replies. You asked, so you get the answer. The notifier still
  holds any notice made from it.
- **Threads** can be renamed and archived. The everyday thread can't be archived.
- Each device keeps the last 500 messages per thread. "Earlier messages" pages older ones from
  `GET /v1/chat/:id/messages`.

## Next: Cherry acts (step 2)

In the everyday thread, Cherry can't change anything yet, and her instructions tell her to say
so. Step 2 gives Hermes an MCP server on the hub with todo and notice tools. She'll add and
complete todos directly and tell you she did; deleting will need your confirmation.
