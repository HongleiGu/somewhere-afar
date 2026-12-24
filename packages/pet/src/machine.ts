// The pet's rules. Deterministic: no timers, no Math.random, no Date.now. Every event
// carries `at` (ms since epoch), time only moves when an event says so, and randomness
// comes from a seeded generator kept in context. Same seed + same events = same pet.
import { assign, enqueueActions, setup } from "xstate";
import { localDay } from "@afar/protocol";
import { line, type NudgeKind } from "./lines.ts";
import { next as rngNext } from "./rng.ts";

// ---------------------------------------------------------------- config

export type PetConfig = {
  timezone: string;
  /** Pet-initiated nudges (todo reminders) per local day. Hub notices never count. 0 = no cap. */
  dailyCap: number;
  /** Minimum gap between two pet nudges of the same kind (each todo is only ever nudged once per kind). */
  cooldownMinutes: Record<"todo_due_soon" | "todo_overdue", number>;
  /** Alert pose lasts this long without a reaction; the bubble stays until acked. */
  alertMinutes: number;
  /** Notices older than this (e.g. replayed after a sync) don't make the pet jump. */
  staleMinutes: number;
  /** User activity during quiet hours keeps the pet awake this long. */
  awakeMinutes: number;
  /** Chance per idle minute of a small emote (stretch, look around...). */
  emotePerMinute: number;
};

export const DEFAULT_CONFIG: PetConfig = {
  timezone: "Europe/London",
  dailyCap: 5,
  cooldownMinutes: { todo_due_soon: 15, todo_overdue: 30 },
  alertMinutes: 2,
  staleMinutes: 15,
  awakeMinutes: 10,
  emotePerMinute: 1 / 45,
};

// ---------------------------------------------------------------- events

type At = { at: number };
export type PetEvent =
  | ({ type: "tick" } & At)
  | ({ type: "todo.due_soon"; todo_id: string; title: string } & At)
  | ({ type: "todo.overdue"; todo_id: string; title: string } & At)
  | ({ type: "todo.done"; todo_id: string } & At)
  | ({ type: "digest.ready"; title: string } & At)
  | ({ type: "job.started"; job_id: string; title: string } & At)
  | ({ type: "job.finished"; job_id: string; ok: boolean } & At)
  | ({ type: "user.focus_start"; until: number } & At)
  | ({ type: "user.focus_end" } & At)
  | ({ type: "user.active" } & At)
  | ({ type: "quiet_hours.enter" } & At)
  | ({ type: "quiet_hours.exit" } & At)
  /** The hub delivered an outbox item to this device (outbox.delivered "device"). */
  | ({ type: "notice"; outbox_id: string; title: string; urgent: boolean } & At)
  /** Acked here or on another device; without outbox_id: whatever the pet is showing. */
  | ({ type: "user.ack"; outbox_id?: string } & At)
  | ({ type: "user.snooze"; until: number } & At);

/** What the pet asks the client to show. */
export type PetEmitted =
  | { type: "nudge"; kind: NudgeKind; text: string; ref?: string; urgent: boolean; at: number }
  | { type: "emote"; name: Emote; at: number };

// Named after the CharacterForge pet set's one-shot clips (happy plays one cycle).
export const EMOTES = ["stretch", "groom", "yawn", "happy"] as const;
export type Emote = (typeof EMOTES)[number];

// ---------------------------------------------------------------- context

type Alert = { kind: NudgeKind; ref?: string; text: string; urgent: boolean; since: number };
type Pending = { kind: "todo_due_soon" | "todo_overdue"; todo_id: string; title: string };

export type PetContext = {
  config: PetConfig;
  now: number;
  rng: number;
  mood: number; // 0..100
  quiet: boolean;
  awakeUntil: number;
  focusUntil: number;
  snoozeUntil: number;
  jobs: string[];
  alert: Alert | null;
  pending: Pending[];
  lastNudge: Partial<Record<Pending["kind"], number>>;
  day: string;
  nudgesToday: number;
};

export type PetInput = { config?: Partial<PetConfig>; seed?: number; at: number; mood?: number };

// ---------------------------------------------------------------- derived state

export type Activity = "sleep" | "focus" | "alert" | "thinking" | "idle";
export type MoodBand = "happy" | "neutral" | "worried";
export type Attention = "quiet" | "focus" | "snoozed" | "open";

const MIN = 60_000;
const BASELINE = 60;

const asleep = (c: PetContext) => c.quiet && c.now >= c.awakeUntil;
const focusing = (c: PetContext) => c.now < c.focusUntil;

export function activityOf(c: PetContext): Activity {
  if (c.alert?.urgent) return "alert"; // urgent wakes the pet and breaks focus
  if (asleep(c)) return "sleep";
  if (focusing(c)) return "focus";
  if (c.alert && c.now - c.alert.since < c.config.alertMinutes * MIN) return "alert";
  if (c.jobs.length) return "thinking";
  return "idle";
}

export function moodOf(c: PetContext): MoodBand {
  return c.mood >= 70 ? "happy" : c.mood < 35 ? "worried" : "neutral";
}

export function attentionOf(c: PetContext): Attention {
  if (asleep(c)) return "quiet";
  if (focusing(c)) return "focus";
  if (c.now < c.snoozeUntil) return "snoozed";
  return "open";
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

/** A region whose state is a pure function of context: each state jumps to the right one. */
function derived<S extends string>(names: readonly S[], of: (c: PetContext) => S, initial: S) {
  return {
    initial,
    states: Object.fromEntries(
      names.map((s) => [
        s,
        { always: names.filter((o) => o !== s).map((o) => ({ guard: ({ context }: { context: PetContext }) => of(context) === o, target: o })) },
      ]),
    ) as Record<S, object>,
  };
}

// ---------------------------------------------------------------- machine

export const petMachine = setup({
  types: {
    context: {} as PetContext,
    events: {} as PetEvent,
    input: {} as PetInput,
    emitted: {} as PetEmitted,
  },
}).createMachine({
  id: "pet",
  type: "parallel",
  context: ({ input }) => {
    const config = { ...DEFAULT_CONFIG, ...input.config };
    return {
      config,
      now: input.at,
      rng: (input.seed ?? 1) >>> 0 || 1,
      mood: input.mood ?? BASELINE,
      quiet: false,
      awakeUntil: 0,
      focusUntil: 0,
      snoozeUntil: 0,
      jobs: [],
      alert: null,
      pending: [],
      lastNudge: {},
      day: localDay(new Date(input.at), config.timezone),
      nudgesToday: 0,
    };
  },
  // Time first: every event moves the clock (never backwards), rolls the day, drifts mood.
  on: {
    "*": {
      actions: [
        assign(({ context: c, event }) => {
          const now = Math.max(c.now, event.at);
          const day = localDay(new Date(now), c.config.timezone);
          // Mood drifts 1 point per 10 minutes back towards the baseline.
          const drift = Math.min(Math.abs(c.mood - BASELINE), (now - c.now) / (10 * MIN));
          return {
            now,
            day,
            nudgesToday: day === c.day ? c.nudgesToday : 0,
            mood: c.mood + (c.mood > BASELINE ? -drift : drift),
          };
        }),
        enqueueActions(({ context: c, event, enqueue }) => {
          const mood = (d: number) => enqueue.assign({ mood: clamp(c.mood + d) });
          const show = (a: Alert) => {
            enqueue.assign({ alert: a });
            enqueue.emit({ type: "nudge", kind: a.kind, text: a.text, ...(a.ref && { ref: a.ref }), urgent: a.urgent, at: c.now });
          };
          switch (event.type) {
            case "todo.due_soon":
            case "todo.overdue": {
              const kind = event.type === "todo.due_soon" ? "todo_due_soon" : "todo_overdue";
              const pending = c.pending.filter((p) => p.todo_id !== event.todo_id);
              enqueue.assign({ pending: [...pending, { kind, todo_id: event.todo_id, title: event.title }] });
              if (kind === "todo_overdue") mood(-8);
              break;
            }
            case "todo.done":
              enqueue.assign({
                pending: c.pending.filter((p) => p.todo_id !== event.todo_id),
                ...(c.alert?.ref === `todo:${event.todo_id}` && { alert: null }),
              });
              mood(+6);
              break;
            case "digest.ready":
              mood(+3);
              break;
            case "job.started":
              if (!c.jobs.includes(event.job_id)) enqueue.assign({ jobs: [...c.jobs, event.job_id] });
              break;
            case "job.finished":
              enqueue.assign({ jobs: c.jobs.filter((j) => j !== event.job_id) });
              mood(event.ok ? +1 : -4);
              break;
            case "user.focus_start":
              enqueue.assign({ focusUntil: event.until });
              break;
            case "user.focus_end":
              enqueue.assign({ focusUntil: 0 });
              break;
            case "user.active":
              if (c.quiet) enqueue.assign({ awakeUntil: c.now + c.config.awakeMinutes * MIN });
              break;
            case "quiet_hours.enter":
              enqueue.assign({ quiet: true, awakeUntil: 0 });
              break;
            case "quiet_hours.exit":
              enqueue.assign({ quiet: false });
              break;
            case "notice": {
              // The hub already decided this deserves attention; no cap, no cooldown.
              if (c.now - event.at > c.config.staleMinutes * MIN) break;
              const r = line("notice", c.rng, { title: event.title });
              enqueue.assign({ rng: r.rng });
              show({ kind: "notice", ref: `outbox:${event.outbox_id}`, text: r.text, urgent: event.urgent, since: c.now });
              break;
            }
            case "user.ack":
              if (c.alert && (!event.outbox_id || c.alert.ref === `outbox:${event.outbox_id}`)) {
                enqueue.assign({ alert: null });
                mood(+2);
              }
              break;
            case "user.snooze":
              enqueue.assign({ snoozeUntil: event.until, ...(c.alert && !c.alert.urgent && { alert: null }) });
              break;
            case "tick":
              break;
          }
        }),
        // Pet-initiated nudges: only when attention is open, per-kind cooldown, daily cap.
        // Several pending of one kind become one nudge ("2 things are due soon"), so this
        // runs on ticks only: the engine sends everything that came due, then the tick.
        enqueueActions(({ context: c, event, enqueue }) => {
          if (event.type !== "tick" || !c.pending.length || attentionOf(c) !== "open") return;
          // Don't talk over the pet's own alert pose or an urgent bubble; an old bubble can be replaced.
          if (c.alert && (c.alert.urgent || c.now - c.alert.since < c.config.alertMinutes * MIN)) return;
          for (const kind of ["todo_overdue", "todo_due_soon"] as const) {
            const items = c.pending.filter((p) => p.kind === kind);
            if (!items.length) continue;
            const last = c.lastNudge[kind];
            if (last !== undefined && c.now - last < c.config.cooldownMinutes[kind] * MIN) continue;
            if (c.config.dailyCap > 0 && c.nudgesToday >= c.config.dailyCap) return;
            const r = line(kind, c.rng, { title: items[0]!.title, n: items.length, titles: items.map((i) => i.title) });
            const ref = items.length === 1 ? `todo:${items[0]!.todo_id}` : undefined;
            enqueue.assign({
              rng: r.rng,
              pending: c.pending.filter((p) => p.kind !== kind),
              lastNudge: { ...c.lastNudge, [kind]: c.now },
              nudgesToday: c.nudgesToday + 1,
              alert: { kind, ...(ref && { ref }), text: r.text, urgent: false, since: c.now },
            });
            enqueue.emit({ type: "nudge", kind, text: r.text, ...(ref && { ref }), urgent: false, at: c.now });
            return; // one nudge per event
          }
        }),
        // Idle life: once per tick-minute, maybe a small emote. Seeded, so replays match.
        enqueueActions(({ context: c, event, enqueue }) => {
          if (event.type !== "tick" || activityOf(c) !== "idle") return;
          const { value, rng } = rngNext(c.rng);
          enqueue.assign({ rng });
          if (value >= c.config.emotePerMinute) return;
          const pick = rngNext(rng);
          enqueue.assign({ rng: pick.rng });
          enqueue.emit({ type: "emote", name: EMOTES[Math.floor(pick.value * EMOTES.length)]!, at: c.now });
        }),
      ],
    },
  },
  states: {
    activity: derived(["sleep", "focus", "alert", "thinking", "idle"] as const, activityOf, "idle"),
    mood: derived(["happy", "neutral", "worried"] as const, moodOf, "neutral"),
    attention: derived(["quiet", "focus", "snoozed", "open"] as const, attentionOf, "open"),
  },
});
