# Hub

The hub (`apps/hub`) is the source of truth for every device. It owns what Hermes
does not: the event log, todos, pet profile, the notification outbox and device
sync. Hermes (the brain) is called by the hub; clients never talk to Hermes.

## Run

```sh
pnpm install
pnpm client build               # the PWA, which the hub serves at /
pnpm hub device add laptop      # prints a device token once, and a connect link
pnpm hub dev                    # http://127.0.0.1:8700, reloads on change
pnpm hub push-test [message]    # one ntfy push with the .env settings (phone setup check)
pnpm test                       # all packages
```

Environment: `HUB_HOST` (default `127.0.0.1`; on the VPS the tailnet IP, or keep
loopback behind `tailscale serve`), `HUB_PORT` (8700), `HUB_DB` (`data/hub.db`),
`HUB_LOG=0` to silence logs, `HUB_TZ` (schedules' time zone, `Europe/London`),
`HERMES_URL` (`http://127.0.0.1:8642`) and `HERMES_API_KEY`. The npm scripts load the
repo-root `.env`. Device admin: `pnpm hub device list | revoke <id-or-name>`; `device add <name> --agent` makes
Hermes's token, which works on `/mcp` only.

The hub also serves the client (docs/client.md), so the app and the API share one origin:
`CLIENT_DIR` (default `apps/client/dist`) at `/`, and a CharacterForge pet set at
`/pet-set/` from `PET_SET_DIR` (default
`../CharacterForge/characters/cherry_chimera/default/sprites/pet`). Relative paths are from
the repo root; an empty value turns either off. `APP_URL` is the address `device add` puts
in its connect link (default `http://HUB_HOST:HUB_PORT`).

## Model

Everything that changes state is an **event** (`packages/protocol`):

- The client makes the event `id` (UUID). Re-sending the same id is a no-op that
  returns the original `seq`, so retries after a flaky connection are safe.
- The hub assigns `seq` (strictly increasing). That is the sync cursor.
- Each event is applied to projection tables (todos, pet_profile, outbox) in the
  same transaction it is stored in; subscribers hear about it after commit.
- Client events: `todo.created|updated|completed|reopened|deleted`,
  `pet_profile.updated` (last writer wins per field), `chat.thread_created|thread_updated`, `chat.sent`, `outbox.acked` (first ack wins
  and clears the item on every device), `outbox.snoozed`, `user.focus_started|ended`, `idea.updated` (status / notes).
- Hub-only events: `outbox.created`, `outbox.delivered`, `job.started|progress|finished`,
  `digest.ready`, `idea.created`, `chat.replied`, `chat.failed`.
  Clients posting these are rejected.

## API (all `/v1` routes need `Authorization: Bearer <device token>`)

| Route | Purpose |
|---|---|
| `GET /health` | Public liveness: `{status, seq, protocol}` |
| `POST /v1/events` | `{events:[{id,type,payload,created_at}]}` → per-event `accepted / duplicate / rejected` |
| `GET /v1/events?after=N&limit=M` | Catch-up page: `{events, last_seq, has_more}` |
| `GET /v1/snapshot` | Current todos, pet profile, open outbox, and the `seq` to sync from |
| `GET /v1/me` | The calling device |
| `POST /v1/presence` | Heartbeat: the user is active on this device (204) |
| `GET /v1/notifier` | `{present, last_active_at, focus, quiet, push}` |
| `POST /v1/notifier/test` | Send a test push now (204, or 502 with the reason) |
| `GET /v1/jobs` | Schedules with `next_at` and their last run |
| `POST /v1/jobs/:name/run` | Run a schedule now (202, `{job_run_id}`) |
| `GET /v1/digests?limit=N` | Digests, newest first (no body) |
| `GET /v1/digests/:id` | One digest with `body_md` |
| `GET /v1/ideas?status=new,starred&limit=N` | Research directions from digests, newest first |
| `POST /mcp` | Cherry's tools for Hermes (agent token only; docs/chat.md) |
| `GET /v1/chat?limit=N` | Every chat thread, and the last N messages of each unarchived one (docs/chat.md) |
| `GET /v1/chat/:id/messages?before_seq=S&limit=N` | Older messages of one thread |
| `GET /v1/ws` | Live sync. First frame `{type:"hello", token, after}`; hub replies `welcome`, every event after the cursor, `caught_up`, then live events. `ping` → `pong`; `active` = presence heartbeat. After `caught_up` the hub also sends live-only `chat.delta` frames (a reply being written). |

A new device: `GET /v1/snapshot`, then open the WebSocket with `after = snapshot.seq`.
A returning device: open the WebSocket with its last seen `seq` (or page `GET /v1/events`).

## Scheduler

Schedules live in `apps/hub/src/schedules.ts` (cron + time zone, so 07:30 stays 07:30
across UK summer time):

| Schedule | When (Europe/London) | Skill |
|---|---|---|
| `paper_scout` | daily 07:30 | `brain/skills/paper-scout` |
| `evening_plan` | daily 21:00 | `brain/skills/evening-plan`: up to 3 todos for tomorrow, read-only |
| `weekly_review` | Sunday 18:00 | `brain/skills/weekly-review`: Hermes's bundled `weekly-review-planning`, pointed at Cherry's todos, notices, ideas and digests |

- Each run's input ends with its scheduled time and the current time in the user's zone.
  Hermes's clock is the server's, which may be in another zone (the VPS is on China time).

- Every 30 s the hub looks at each schedule's most recent slot. A slot is stored once
  in `job_runs` (unique per schedule, slot and attempt), so restarts and overlapping
  ticks cannot fire it twice.
- Late but within `graceMinutes` (6 h for the scout): runs once as `catch_up`.
  Later than that: recorded as `missed`, nothing is sent. No pile-up of stale digests.
- A run goes to Hermes `POST /v1/runs` (the job_run_id is the idempotency key).
  Tool calls become `job.progress` events (max 50 per run) for the pet's Thinking state.
- Completed output → `digests` row, `digest.ready`, an `outbox.created` notice and
  `job.finished`. Output `[SILENT]` → `job.finished` only.
- Failure → one retry after 5 min; if that fails too (or a manual run fails), a
  low-priority `job` notice. On restart, runs left `running` are finished from
  Hermes's final state; runs that never reached Hermes are failed and retried.
- Missed notices need no extra store (no Redis): the outbox keeps every un-acked
  item, and devices get them on their next sync.

## Ideas

Each paper-scout digest's **Directions** section is parsed (`src/digest.ts`, following the
skill's fixed output format) into `idea.created` events: title, the arXiv papers it builds
on, feasibility (`high|medium|low`) and novelty (`none_found|partly|done`, plus the
skill's note). Lines that don't match are skipped, never guessed; the digest itself is
always stored whole. Triage from any device with `idea.updated`:
`new → starred | doing | done | dismissed`, plus free-form `notes`. The weekly review
reads them through `list_ideas`; the evening plan mentions ideas you're `doing`.

## Notifier

Decides how loudly to surface each open outbox item, like a chat app with a desktop client.
Settings are environment variables (repo-root `.env`):

| Variable | Default | Meaning |
|---|---|---|
| `NTFY_TOPIC` | (empty = push off) | ntfy topic. On ntfy.sh anyone who knows it can read it: make it long and random |
| `NTFY_URL` | `https://ntfy.sh` | Switch to the self-hosted server on the VPS later |
| `NTFY_TOKEN` | | Access token, for a self-hosted server with auth |
| `NOTIFY_QUIET` | `23:00-08:00` | Quiet hours in `HUB_TZ`, or `off` |
| `NOTIFY_PRESENCE_MINUTES` | 7 | How long after a heartbeat you count as "here" |
| `NOTIFY_BATCH_SECONDS` | 120 | Pushes in this window become one push |
| `NOTIFY_URGENT_ESCALATE_MINUTES` | 10 | Urgent toast not acked → push too |
| `NOTIFY_URGENT_REPEAT_MINUTES` | 30 | Urgent push not acked → once more |
| `NOTIFY_CLICK_URL` | | Opened when a push is tapped (the PWA, later) |
| `WECHAT_SEND_CMD` | (empty = off) | A command that sends its stdin to WeChat. Each digest goes there once, after quiet hours and focus (`apps/hub/src/wechat.ts`). Off on the VPS: iLink bots can't push (docs/deploy.md, WeChat) |
| `WECHAT_DIGESTS` | `paper_scout` | Which digests go to WeChat, comma-separated. `day_plan` and `weekly_review` contain your todos, which then pass through Tencent |

- **Presence**: clients send a heartbeat (`POST /v1/presence` or the WS `active` frame) on
  the first input after idle and then at most every 5 min while the user is active.
  Posting an event made in the last 5 minutes (sending a message, ticking a todo) counts too;
  changes queued offline and sent later don't. Being connected is not enough.
- **Here** → `outbox.delivered {channel:"device"}`: the client shows a toast; the phone
  stays quiet. **Away** → one ntfy push (bursts batched), then `outbox.delivered {channel:"push"}`.
  A toast with no heartbeat after it, once you're away, is pushed too (you'd already left).
- **Quiet hours** hold pushes until they end; a toast on a laptop you are using still shows.
  **Focus** holds everything but urgent. **Low** items are never toasted or pushed.
- **Urgent** skips batching and quiet hours, escalates from toast to push after 10 min
  and is pushed at most twice.
- An **ack** on any device stops delivery; a **snooze** clears the delivery marks, so the
  item is delivered again when the snooze ends.
- Pushes carry titles only (ntfy.sh can read them); bodies stay on the hub. No daily cap:
  ntfy is free, and batching keeps a chatty job from buzzing the phone repeatedly.
- A push is recorded after ntfy accepts it; a failed push retries a minute later.

### Todo reminders on the phone (`reminders.ts`)

The pet reminds you on a desktop; the hub, always on, pushes the same reminders to the phone,
whether or not you're at a device: "due in 5 minutes" 5 minutes before a todo's deadline and
"due now" at it, on a timer for the next deadline.

- Once per todo and deadline (`todo_reminders`); moving the deadline re-arms both. Nothing
  for done todos, or for a deadline already past when the todo was made.
- Quiet hours and focus hold them. What came due meanwhile is pushed when they end (only
  "due now" if both came due); one more than 12 hours stale is dropped.
- Several at once are one push. On whenever `NTFY_TOPIC` is set.

## Next

- Self-hosted ntfy on the VPS, reachable only over the tailnet.
