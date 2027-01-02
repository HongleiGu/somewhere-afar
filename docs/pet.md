# Pet engine

`packages/pet`: Cherry's behaviour, with no AI. One XState statechart, shared by every
client (Windows, Android, web). The **hub decides what reaches you and where**
(see the Notifier section in [hub.md](hub.md)); the **pet decides how it reacts on screen**.

## Using it

```ts
import { createPet } from "@afar/pet";

const pet = createPet({ at: Date.now(), quietHours: status.quiet_hours, config: { timezone: status.timezone } });
pet.load(snapshot, Date.now());          // GET /v1/snapshot; old things don't make it jump
ws.onEvent((e) => pet.hub(e));           // every hub event, live
setInterval(() => pet.tick(Date.now()), 30_000);
onUserInput(() => pet.active(Date.now()));

pet.on("nudge", (n) => showBubble(n.text, n.urgent));   // kind: notice | todo_due_soon | todo_overdue
pet.on("emote", (e) => director.emote(e.roll, e.at));     // the pack picks which emote
render(pet.view()); // { activity, mood: {value, band}, attention, bubble, notices, nudgesToday }
```

`quiet_hours` and `timezone` come from `GET /v1/notifier`, so the pet sleeps when the
hub holds pushes.

## Looks: a pet pack

The pet's body is a **pet pack**: a `manifest.json` and sprite sheets, defined in
[pet-pack.md](pet-pack.md). That doc covers the roles, what stands in for a missing clip,
mood and random variants, emotes and triggers. `pnpm pet check <folder>` checks a pack.
Today's pack is a **CharacterForge pet set**: 20 clips rendered from a rigged 3D model
(`python -m forge creature pack <creature> --set pet`, see `CharacterForge/docs/pet_set.md`). The current look is `cherry_chimera`
(`CharacterForge/characters/cherry_chimera/default/sprites/pet/`, 5 MB). It is used by
path, never copied into this repo, and any creature packed with the same set is a drop-in
replacement. We play the pre-rendered sheets rather than live 3D: cheap enough to sit on
screen all day, the same on Android, and hit-testable by alpha.

The **director** (`src/director.ts`) turns the pet's state into clips and frames:

```ts
import { createDirector } from "@afar/pet";
const director = createDirector(manifest, { at: Date.now() });
pet.on("nudge", (n) => director.play("alert", n.at));
pet.on("emote", (e) => director.emote(e.roll, e.at));
sync.onEvent((e) => director.trigger(e.type, Date.now()));  // the pack's triggers
// each animation frame:
director.follow(pet.view(), now);
const f = director.frame(now); // {clip, frame, dir, sheet, src: {x,y,w,h}, flip, anchor, ground, events}
// flip: a facing mirrored from the other side; draw the frame flipped left-right.
ctx.drawImage(sheets[f.sheet], f.src.x, f.src.y, f.src.w, f.src.h, x - f.anchor[0], y - f.anchor[1], f.src.w, f.src.h);
```

| Pet state | Clips |
|---|---|
| sleep | `lie_down` → `sleep` (loop) → `wake` |
| focus | `sit_down` → `sit` (loop) → `stand_up` |
| thinking | `talk` (loop) |
| idle / alert | `idle` (loop); a nudge plays `alert`, emotes play the pack's emotes (a looping one for one cycle) |

The table names roles: the pack picks the clip (a mood or random variant) and stands in
for missing ones, for example no `sit` means focus stays standing. Postures change through
their in-between clips when the pack has them; a one-shot always finishes first;
an alert while sitting or asleep plays once the pet is up; emotes only happen standing.

The window owns position; the director owns the clip:

| Window does | Call | Clips |
|---|---|---|
| slides the sprite at ~31 px/s | `walk(true / false, at)` | `walk` instead of `idle` |
| click | `trigger("click", at) \|\| play("poke", at)` | the pack's click trigger, else `poke` |
| pointer lifts her | `grab(at)` | `pickup` → `dangle`; `frame().anchor` is the scruff (`grab[frame]`), pin it to the cursor |
| lets go | `release(at)` | `fall`; move her down yourself (`frame().ground` gives the feet) |
| feet reach the floor | `land(at)`, then `trigger("drop", at)` | `land` → whatever the state wants (e.g. `lie_down` again) |

Grabbed while sitting or asleep, she snaps straight to `pickup`; state changes and alerts
in the air wait until she has landed. `mode` is `free | held | falling`. The PWA's stage
(`apps/client/src/pet/Stage.tsx`) is the reference: it also wanders along the floor when idle.

## Rules

Three parallel regions, each a pure function of the context:

- **Activity**: `alert` for an urgent bubble, then `sleep` (quiet hours, unless you're
  active, which keeps it awake 10 min), then `focus`, then `alert` (a 2-min pose after a
  nudge; the bubble stays until you dismiss it), then `thinking` (a job is running),
  otherwise `idle`.
- **Mood** 0–100, starting at 60: overdue −8, todo done +6, digest +3, job done +1,
  job failed −4, ack +2, and a drift of 1 point per 10 min back towards 60.
  `happy` from 70, `worried` below 35.
- **Attention**: `quiet`, `focus`, `snoozed` (the user shushed the pet), or `open`.

The pet's own reminders (a todo due within 30 min, or overdue):

- They're spoken only while attention is `open`. While it isn't, they wait and come
  out when it opens, for example when focus ends.
- Each todo is nudged at most once for "due soon" and once for "overdue". Changing a
  todo's deadline re-arms it.
- Reminders that come due together become one nudge ("3 things are due soon: …").
- Cooldown between two nudges of the same kind: 15 min for due-soon, 30 min for overdue.
- Daily cap of 5 (`dailyCap`, 0 = none). It counts the pet's own reminders only; hub
  notices are never capped.

Hub notices (`outbox.delivered` to `device`) always show, because the hub has already
decided they matter. A notice more than 15 min old, for example one replayed after a
sync, doesn't make the pet jump. Dismissing a notice on any device clears the bubble
everywhere.

## Deterministic

- No timers, `Date.now` or `Math.random` inside. Every event carries `at`, the clock
  never runs backwards, and emotes and wording come from a seeded RNG (mulberry32)
  kept in context.
- `test/replay.ts` replays the recorded day in `test/fixtures-day.json` (sleep, a
  scout run, todos, focus, a failed job, notices, an urgent alert, a snooze, a late
  night) and pins the full state timeline and everything the pet said.
- The same seed always gives the same day. A different seed changes only emotes and
  wording, never the states.
