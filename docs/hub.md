# Hub

The hub (`apps/hub`) is the source of truth for every device. It owns what Hermes
does not: the event log, todos, pet profile, the notification outbox and device
sync. Hermes (the brain) is called by the hub; clients never talk to Hermes.

## Run

```sh
pnpm install
pnpm hub device add laptop      # prints a device token once
pnpm hub dev                    # http://127.0.0.1:8700, reloads on change
pnpm test                       # all packages
```

Environment: `HUB_HOST` (default `127.0.0.1`; on the VPS the tailnet IP, or keep
loopback behind `tailscale serve`), `HUB_PORT` (8700), `HUB_DB` (`data/hub.db`),
`HUB_LOG=0` to silence logs, `HUB_TZ` (schedules' time zone, `Europe/London`),
`HERMES_URL` (`http://127.0.0.1:8642`) and `HERMES_API_KEY`. The npm scripts load the
repo-root `.env`. Device admin: `pnpm hub device list | revoke <id-or-name>`.

## Model

Everything that changes state is an **event** (`packages/protocol`):

- The client makes the event `id` (UUID). Re-sending the same id is a no-op that
  returns the original `seq`, so retries after a flaky connection are safe.
- The hub assigns `seq` (strictly increasing). That is the sync cursor.
- Each event is applied to projection tables (todos, pet_profile, outbox) in the
  same transaction it is stored in; subscribers hear about it after commit.
- Client events: `todo.created|updated|completed|reopened|deleted`,
  `pet_profile.updated` (last writer wins per field), `outbox.acked` (first ack wins
  and clears the item on every device), `outbox.snoozed`, `user.focus_started|ended`.
- Hub-only events: `outbox.created`, `job.started|progress|finished`, `digest.ready`.
  Clients posting these are rejected.

## API (all `/v1` routes need `Authorization: Bearer <device token>`)

| Route | Purpose |
|---|---|
| `GET /health` | Public liveness: `{status, seq, protocol}` |
| `POST /v1/events` | `{events:[{id,type,payload,created_at}]}` → per-event `accepted / duplicate / rejected` |
| `GET /v1/events?after=N&limit=M` | Catch-up page: `{events, last_seq, has_more}` |
| `GET /v1/snapshot` | Current todos, pet profile, open outbox, and the `seq` to sync from |
| `GET /v1/me` | The calling device |
| `GET /v1/jobs` | Schedules with `next_at` and their last run |
| `POST /v1/jobs/:name/run` | Run a schedule now (202, `{job_run_id}`) |
| `GET /v1/digests?limit=N` | Digests, newest first (no body) |
| `GET /v1/digests/:id` | One digest with `body_md` |
| `GET /v1/ws` | Live sync. First frame `{type:"hello", token, after}`; hub replies `welcome`, every event after the cursor, `caught_up`, then live events. `ping` → `pong`. |

A new device: `GET /v1/snapshot`, then open the WebSocket with `after = snapshot.seq`.
A returning device: open the WebSocket with its last seen `seq` (or page `GET /v1/events`).

## Scheduler

Schedules live in `apps/hub/src/schedules.ts` (cron + time zone, so 07:30 stays 07:30
across UK summer time). Only `paper_scout` is enabled; `evening_plan` and
`weekly_review` wait for their skills.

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

## Next

- Notifier: escalation (pet bubble → toast → ntfy push), quiet hours, daily cap.
- `ideas` table (structured research directions from digests).
