---
name: weekly-review
description: "Cherry's weekly review: runs the bundled weekly-review-planning procedure over the user's Cherry todos, digests and research ideas, and sends a short review to their phone. Use for 'weekly review', 'review my week'."
version: 0.1.0
author: somewhere-afar
license: MIT
platforms: [linux]
metadata:
  hermes:
    tags: [Weekly-Review, Planning, Tasks, Productivity]
    related_skills: [weekly-review-planning, evening-plan]
---

# Weekly Review (Cherry)

This skill adds nothing to the method. Load the bundled `weekly-review-planning` skill
(`skill_view`) and follow its procedure, pitfalls and verification, with the settings
below. This page only says where the user's data is and how the answer must look.

## Settings for its step 1 ("Set systems and window")

- **Window.** The prompt says when this run was scheduled and the user's time zone; use
  that, never the server clock. Review the 7 days up to then; plan the next 7.
- **Task store (authoritative):** Cherry, via the `cherry` MCP server.
  - `list_todos` — open todos (due dates, priority, notes).
  - `list_todos` with `done_since` = 7 days ago — this week's wins (`done_at`).
- **Capture inbox:** `list_notices` — notices the user hasn't dealt with.
- **Projects:** research ideas. `list_ideas` — `doing` and `starred` are active
  projects; `new` ones are the inbox of directions.
- **Research this week:** `list_digests` with `since` = 7 days ago, `kind: "paper_scout"`
  — titles only matter; don't re-summarise papers.
- **Calendar, email, notes:** not connected. Skip steps 2 and the email part of 3; name
  this once under coverage gaps.
- **Allowed writes: none.** Step 7 becomes "proposed updates": the user approves them in
  chat later. Never mutate todos, notices or ideas in this run.
- **Waiting/commitments (step 5):** only what todo titles or notes say ("waiting for",
  "ask", "reply to"); there is no other source.

At most 8 tool calls. If nothing happened this week and nothing is open, your whole answer
is the single token `[SILENT]`, with no explanation: the hub matches it exactly and then
sends nothing.

## Output format

The bundled skill's seven-part shape, cut down for a phone: plain Markdown, no tables,
under ~300 words, empty sections left out. Nothing before or after it.

```
# Weekly review — week to <D Month>

## Wins
- <done todos, grouped if many; research ideas moved to doing/done>

## Overdue or at risk
- **<todo>** — <due when / why at risk>

## Waiting
- <item> — <who/what, follow up by <day>>

## Stalled
- <todo or idea with no movement and no next step> — <suggested next action or "pause?">

## Next week
1. **<outcome>** — <first step>
(2–3 outcomes; fits a normal week)
Deferred: <what is deliberately not on the list>

## Proposed updates
- <e.g. "set a deadline on X", "drop idea Y", "split Z"> (reply in chat to apply)

Not covered: calendar and email aren't connected.
```
