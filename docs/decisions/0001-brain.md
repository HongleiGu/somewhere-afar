# 0001 — Brain: Hermes Agent

- Status: **accepted** (spike 2026-12-23, issue #1)
- Date: 2026-12-22, updated 2026-12-23

## Context

Cherry's brain must do what OpenClaw / Hermes Agent already do (tool use, skills,
memory, scheduled jobs). We reuse one of them rather than write our own agent loop.
The pet stays deterministic; the hub (TypeScript, VPS in the tailnet) owns sync,
todos, the event log, the outbox and push.

## Decision

Use **Hermes Agent** (Nous Research, `nousresearch/hermes-agent` Docker image) behind
the hub, reached only over loopback / the tailnet with a bearer key.

Why over OpenClaw:

1. **API built for programs.** `/v1/runs` + SSE events (`tool.started`, `tool.completed`,
   `message.delta`, `run.completed`, `approval.request`) map straight onto the pet's
   Thinking state; `/api/sessions` and `/api/jobs` cover chat threads and schedules.
   OpenClaw's HTTP surface is OpenAI-compat endpoints + `/hooks/agent`, and its token
   is full operator access.
2. **Personal long-running agent** is Hermes's design target: persistent memory, session
   search, agent-maintained skills.
3. **Safer defaults** on an always-on box: smart approvals, docker/ssh sandboxes, keys kept
   out of the sandbox. OpenClaw ships sandboxing off, had 2026 CVEs up to CVSS 9.9, and
   ClawHub has had malicious skills. OpenClaw's strength (20+ channels, ClawHub) matters
   less because our own app is the main channel.
4. Set up fresh; nothing is carried over from the old OpenClaw setup.

Costs: smaller ecosystem; Python runtime beside the TS hub (HTTP only, so fine);
needs a 2 GB VPS (browser tools); facts so far from docs, not a live install.

## What the hub still builds

Sync API + event log, todos, outbox/notifier + push (ntfy), pet engine, clients.
Hermes provides: agent runs, chat sessions, memory, skills, and (maybe) scheduling.

## Open point: getting scheduled results into the hub

Hermes cron has no outbound webhook; outputs land in `~/.hermes/cron/output/{job_id}/*.md`.
Options:

- **A. Hub schedules, Hermes runs.** **Chosen (spike).** Hub cron fires `POST /v1/runs` (with the skill
  named in `instructions`/input), streams events, stores the output. One source of
  truth for schedules, live pet state, no file coupling. *Preferred if runs work.*
- **B. Hermes schedules, hub reads files.** Hub mounts `cron/output` read-only on the
  same VPS and watches it. Keeps Hermes's natural-language scheduling, couples to its
  disk layout.

## Spike results (2026-12-23, Hermes v1.0.8, local Docker)

Setup: `spikes/hermes/` (compose, `probe-runs.mjs`). Model for the spike:
`deepseek/deepseek-v4.1-flash-1214` via OpenRouter ($0.02 / $0.10 per M tokens).
The image's default model is `anthropic/claude-opus-4.6`: always set `model.default`.

- [x] **Image runs** with OpenRouter; `GET /health` ok; ~560 MB RAM idle, image 5.9 GB.
- [x] **`/v1/runs` streams progress.** `POST` returns 202 + `run_id`; SSE on
  `/v1/runs/{id}/events` sends `tool.started` / `tool.completed` (tool name, preview,
  `tool_call_id`), `message.delta`, `run.completed` (with output). The event name is in the
  JSON `event` field, not the SSE `event:` line. `GET /v1/runs/{id}` gives status, output,
  `session_id`, usage. A terminal run took ~25 s; ~24k input tokens of system prompt per
  fresh session (~$0.0005 at this price).
- [x] **Sessions.** `session_id` defaults to the run id; passing it to a new run continues
  the conversation (recall verified, input dropped to ~12k tokens).
- [x] **Jobs API.** `POST /api/jobs` `{name, schedule, prompt, deliver:"local"}` and
  `/run` work. Output is only on disk (`cron/output/<job>/<time>.md`); over HTTP only
  `last_status` / `last_error`. Schedules are evaluated in UTC (DST matters for the UK).
  → **Option A**: the hub owns schedules and starts work with `POST /v1/runs`.
- [x] **Approvals.** Smart mode flagged `rm -rf` and auto-approved it; no
  `approval.request` reached the client. The hub must still handle `approval.request`
  and we should add `approvals.deny` rules for commands never allowed.
- [x] **paper-scout skill.** Marketplace checked first: only the official `arxiv` search
  skill is worth using; community digest skills were trending-only, unfinished, or
  shipped code that routes papers to a third-party LLM; ARIS research skills depend on
  Claude Code/Codex plumbing. Wrote our own in `brain/skills/paper-scout/` (mounted
  read-only into Hermes): `fetch_candidates.py` (arXiv per interest + HF daily papers,
  whole-word matching, round-robin across interests, seen-list) and `novelty.py`
  (arXiv all-phrases search with relaxation, then OpenAlex). Full run via `/v1/runs`:
  ~3 min, ~13 tool calls, 195k in / 3.9k out tokens ≈ **$0.004 per digest**. Output
  quality good (5 papers, 3 directions with prior work). OpenAlex returned 429 on two
  checks without a key: add `OPENALEX_API_KEY` (free) or pace calls.

## Sources

Hermes docs: api-server, docker, cron, security, webhooks (hermesagent.com/docs);
OpenClaw docs: openai-http-api, cron delivery, webhooks, "OpenClaw and Hermes Agent";
Composio "OpenClaw vs Hermes Agent" (Sep 2026).
