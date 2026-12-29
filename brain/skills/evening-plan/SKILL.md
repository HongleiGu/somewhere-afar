---
name: evening-plan
description: "Evening plan: look at the user's open todos in Cherry and pick a short, realistic plan for tomorrow, sent to their phone. Use for 'evening plan', 'plan tomorrow', 'what's on tomorrow'."
version: 0.1.0
author: somewhere-afar
license: MIT
platforms: [linux]
metadata:
  hermes:
    tags: [Planning, Tasks, Productivity]
    related_skills: [weekly-review-planning]
---

# Evening Plan

One short message the user reads on a phone in the evening: what tomorrow should hold.
The todo list lives in Cherry (the `cherry` MCP server). Steps follow the night-shift
"daily task prep" pattern (thecraighewitt/hermes-chief-of-staff), read-only here.

## Steps (keep to these; at most 6 tool calls)

1. **Dates.** The prompt says when this run was scheduled and the user's time zone. Use
   that, never the server clock. *Tomorrow* is the day after the scheduled date there.
2. **Read** (Cherry tools):
   - `list_todos` — the open todos.
   - `list_todos` with `done_since` = the start of today (00:00, user's zone, with offset)
     — what got done today.
   - `list_ideas` with `status: ["doing"]` — research the user is actively pursuing.
3. **Sort** the open todos into: overdue (due before tomorrow), due tomorrow, high
   priority without a date, and the rest. Recurring or weekday-only items in notes only
   count on the days they apply.
4. **Pick at most 3** for tomorrow: overdue first, then due tomorrow, then high
   priority, then whatever has waited longest. Do not fill the day: leave room, and say
   how many open todos are deferred.
5. **Stay quiet when there is nothing to plan**: no open todos and nothing done today →
   your whole answer is the single token `[SILENT]`. No explanation, no offer: the hub
   matches it exactly and then sends nothing.
6. **Answer** in the format below. Nothing else: no preamble, no tool narration.

## Output format

Plain Markdown, no tables, under ~150 words.

```
# Tomorrow — <Weekday D Month>

Done today: <n> — <up to 3 titles, or "nothing ticked off">

## Top 3
1. **<todo title>** — <why: overdue since <day> | due <time> | high priority | waiting <n> days>
...

## Also on the radar
- <other overdue or due-tomorrow items, if any; omit the section if none>

<n> other open todos can wait. <One plain sentence: a nudge, e.g. start with #1, or
pick up the research idea you're doing, by name.>
```

## Rules

- Read only. Never add, change, complete or delete a todo here; suggest instead
  ("move X to Friday?") and the user can answer in chat.
- Never invent todos, dates or deadlines; use only what the tools returned.
- Times in the user's zone, in words a phone reader gets at a glance ("by 5pm").
- If a tool fails, say so in one line at the top and plan from what you have.
