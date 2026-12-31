import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// Each entry runs once, in order; the index is the schema version.
const MIGRATIONS: string[] = [
  `
  CREATE TABLE devices (
    device_id    TEXT PRIMARY KEY,
    name         TEXT NOT NULL,
    token_hash   TEXT NOT NULL UNIQUE,
    created_at   TEXT NOT NULL,
    last_seen_at TEXT,
    revoked_at   TEXT
  );

  -- Append-only log. seq is the sync cursor; id is the client's idempotency key.
  CREATE TABLE events (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    id          TEXT NOT NULL UNIQUE,
    type        TEXT NOT NULL,
    payload     TEXT NOT NULL,
    device_id   TEXT NOT NULL,
    created_at  TEXT NOT NULL,
    received_at TEXT NOT NULL
  );
  CREATE INDEX events_type ON events(type, seq);

  -- Projections, rebuilt from events if ever needed.
  CREATE TABLE todos (
    todo_id    TEXT PRIMARY KEY,
    title      TEXT NOT NULL,
    notes      TEXT,
    due_at     TEXT,
    priority   TEXT NOT NULL DEFAULT 'normal',
    tags       TEXT NOT NULL DEFAULT '[]',
    done       INTEGER NOT NULL DEFAULT 0,
    deleted    INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE pet_profile (
    key         TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_seq INTEGER NOT NULL
  );

  CREATE TABLE outbox (
    outbox_id     TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,
    title         TEXT NOT NULL,
    body          TEXT,
    priority      TEXT NOT NULL,
    ref           TEXT,
    created_at    TEXT NOT NULL,
    acked_at      TEXT,
    acked_by      TEXT,
    snoozed_until TEXT
  );
  `,
  `
  -- One row per (schedule, planned slot): the UNIQUE key is what stops double firing.
  -- Manual runs use their request time as the slot.
  CREATE TABLE job_runs (
    job_run_id    TEXT PRIMARY KEY,
    schedule      TEXT NOT NULL,
    kind          TEXT NOT NULL,
    slot_at       TEXT NOT NULL,
    trigger       TEXT NOT NULL,            -- scheduled | catch_up | manual | retry
    status        TEXT NOT NULL,            -- pending | running | completed | silent | failed | missed
    attempt       INTEGER NOT NULL DEFAULT 1,
    hermes_run_id TEXT,
    started_at    TEXT,
    finished_at   TEXT,
    output        TEXT,
    usage         TEXT,
    error         TEXT,
    retry_at      TEXT,
    UNIQUE (schedule, slot_at, attempt)
  );
  CREATE INDEX job_runs_status ON job_runs(status);

  CREATE TABLE digests (
    digest_id  TEXT PRIMARY KEY,
    kind       TEXT NOT NULL,
    date       TEXT NOT NULL,              -- hub-local date, YYYY-MM-DD
    title      TEXT NOT NULL,
    body_md    TEXT NOT NULL,
    job_run_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX digests_date ON digests(date DESC);
  `,
  `
  -- Notifier state. notified_at/pushed_at come from outbox.delivered events and are
  -- cleared by a snooze, so a snoozed item is delivered again when the snooze ends.
  ALTER TABLE outbox ADD COLUMN notified_at TEXT;
  ALTER TABLE outbox ADD COLUMN pushed_at TEXT;
  ALTER TABLE outbox ADD COLUMN push_count INTEGER NOT NULL DEFAULT 0;
  -- Last presence heartbeat (real user activity, not just a connection).
  ALTER TABLE devices ADD COLUMN last_active_at TEXT;
  `,
  `
  -- Research directions parsed from digests (idea.created), triaged by the user (idea.updated).
  CREATE TABLE ideas (
    idea_id          TEXT PRIMARY KEY,
    digest_id        TEXT NOT NULL,
    title            TEXT NOT NULL,
    builds_on        TEXT NOT NULL DEFAULT '[]', -- [{arxiv_id, title}]
    feasibility      TEXT NOT NULL,              -- high | medium | low | unknown
    feasibility_note TEXT,
    novelty          TEXT NOT NULL,              -- none_found | partly | done | unknown
    novelty_note     TEXT,
    status           TEXT NOT NULL DEFAULT 'new',-- new | starred | doing | done | dismissed
    notes            TEXT,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
  );
  CREATE INDEX ideas_status ON ideas(status, created_at DESC);
  `,
  `
  -- Chat. The transcript of every thread is in the event log (chat.sent / replied / failed);
  -- these tables are its projection. What the brain is given differs by kind:
  -- "everyday" (one, permanent) gets a fresh run with context built from the hub,
  -- each "topic" continues its own Hermes session (hermes_session).
  CREATE TABLE chat_threads (
    thread_id      TEXT PRIMARY KEY,
    kind           TEXT NOT NULL,              -- everyday | topic
    title          TEXT NOT NULL,
    archived       INTEGER NOT NULL DEFAULT 0,
    hermes_session TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    last_at        TEXT
  );
  INSERT INTO chat_threads (thread_id, kind, title, created_at, updated_at)
    VALUES ('everyday', 'everyday', 'Everyday', strftime('%Y-%m-%dT%H:%M:%fZ'), strftime('%Y-%m-%dT%H:%M:%fZ'));
  CREATE TABLE chat_messages (
    message_id TEXT PRIMARY KEY,
    thread_id  TEXT NOT NULL,
    role       TEXT NOT NULL,                  -- user | cherry
    text       TEXT NOT NULL,
    reply_to   TEXT,
    error      TEXT,
    seq        INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX chat_messages_thread ON chat_messages(thread_id, seq);
  -- One brain run per user message; written with the chat.sent projection, so a crash
  -- between "received" and "asked Hermes" can't lose a question.
  CREATE TABLE chat_runs (
    message_id TEXT PRIMARY KEY,              -- the user message being answered
    thread_id  TEXT NOT NULL,
    run_id     TEXT,
    status     TEXT NOT NULL DEFAULT 'pending',-- pending | running | done | failed
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX chat_runs_open ON chat_runs(status);
  `,
  `
  -- The brain gets its own kind of token: valid on /mcp only, never on the client API.
  ALTER TABLE devices ADD COLUMN scope TEXT NOT NULL DEFAULT 'device';
  -- Something Cherry wants to do that needs the user's yes (chat.action_proposed / decided),
  -- shown as a card in the thread: JSON {action_id, kind, todo_id, title, decision}.
  ALTER TABLE chat_messages ADD COLUMN action TEXT;
  `,
  `
  -- A digest's WeChat copy was sent (outbox.delivered channel "wechat"); see wechat.ts.
  ALTER TABLE outbox ADD COLUMN wechat_at TEXT;
  `,
  `
  -- Todo reminders pushed to the phone (reminders.ts): one row per todo, kind (soon | due) and
  -- deadline, so moving a deadline re-arms them.
  CREATE TABLE todo_reminders (
    todo_id TEXT NOT NULL,
    kind    TEXT NOT NULL,
    due_at  TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (todo_id, kind, due_at)
  );
  -- What came due before there were phone reminders is not news: count it as sent.
  INSERT INTO todo_reminders (todo_id, kind, due_at, sent_at)
    SELECT todo_id, k.kind, due_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    FROM todos, (SELECT 'soon' AS kind, '+5 minutes' AS ahead UNION ALL SELECT 'due', '+0 minutes') k
    WHERE due_at IS NOT NULL AND done = 0 AND deleted = 0 AND julianday(due_at) <= julianday('now', k.ahead);
  `,
];

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

function migrate(db: Db) {
  const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let v = current; v < MIGRATIONS.length; v++) {
    tx(db, () => {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
    });
  }
}

/** Run fn in a transaction (node:sqlite has no helper for this). */
export function tx<T>(db: Db, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
