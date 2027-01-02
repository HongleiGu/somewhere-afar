// From what the pet *is* (PetView) to what it *plays* (a clip and a frame), for a pet pack
// (manifest.json, see docs/pet-pack.md and pack.ts). It asks for roles ("idle", "alert") and
// the pack picks the clip: a mood variant, a random variant, or a fallback.
//
// Postures need their in-between clips when the pack has them: ground -> sit is sit_down,
// sit -> ground is stand_up, ground -> sleep is lie_down, sleep -> ground is wake. One-shots
// (alert, emotes, poke, triggered clips, one cycle of a loop) only play standing, and every
// one returns to the posture's loop. Pure and clocked by the caller, like the engine.
//
// The window owns position: it calls walk(true/false) as it slides the sprite, grab() when
// the pointer lifts the pet (pickup -> dangle, pinned by the scruff), release() when it lets
// go (fall, moved down by the caller) and land() when the feet reach the floor.
import type { PetView } from "./index.ts";
import type { Activity, MoodBand } from "./machine.ts";
import { ROLES, loadPack, type Dir, type Pack, type PetSet } from "./pack.ts";

export type { Dir, PetSet, PetSetClip, Trigger } from "./pack.ts";

type Posture = "ground" | "sit" | "sleep";
export type Mode = "free" | "held" | "falling";

const POSTURE_LOOP: Record<Posture, string> = { ground: "idle", sit: "sit", sleep: "sleep" };
const ENTER: Record<Posture, string | null> = { ground: null, sit: "sit_down", sleep: "lie_down" };
const LEAVE: Record<Posture, string | null> = { ground: null, sit: "stand_up", sleep: "wake" };

/** Which posture and standing loop each activity wants. */
const WANTS: Record<Activity, { posture: Posture; loop: string }> = {
  sleep: { posture: "sleep", loop: "sleep" },
  focus: { posture: "sit", loop: "sit" }, // quiet, out of the way
  thinking: { posture: "ground", loop: "talk" }, // head bob while the brain works
  alert: { posture: "ground", loop: "idle" }, // the `alert` one-shot comes from the nudge
  idle: { posture: "ground", loop: "idle" },
};

export type Frame = {
  clip: string;
  frame: number;
  dir: Dir;
  sheet: string;
  /** Top-left of the frame within the sheet, and its size. */
  src: { x: number; y: number; w: number; h: number };
  /** Draw the frame flipped left-right (a facing made from the other side). */
  flip: boolean;
  /** Pin this pixel of the (drawn) frame to the pet's position on screen: the feet, or the scruff while held. */
  anchor: [number, number];
  /** The feet, always (turns a held pet's cursor position into where its feet are). */
  ground: [number, number];
  /** Events whose frame was reached since the previous call (e.g. "notice", "land"). */
  events: string[];
};

export type DirectorOptions = {
  at: number;
  dir?: Dir;
  onClip?: (clip: string, at: number) => void;
  /** Picks variants and trigger chances. Default Math.random. */
  random?: () => number;
};

/** Throws when the pack has errors (see `loadPack(set).report`). */
export function createDirector(input: PetSet | Pack, opts: DirectorOptions) {
  const pack: Pack = "report" in input ? input : loadPack(input);
  if (pack.report.errors.length) throw new Error(`pet pack "${pack.set.set ?? "?"}": ${pack.report.errors.join("; ")}`);
  const set = pack.set;
  const random = opts.random ?? Math.random;
  const ms = (clip: string) => (set.clips[clip]!.frames * 1000) / set.fps;

  let dir: Dir = opts.dir ?? "s";
  let mood: MoodBand | null = null;
  let posture: Posture = "ground";
  let loop = "idle"; // the standing loop the state wants (a role)
  let role = "idle"; // the role playing now...
  let roleMood: MoodBand | null = null; // ...in which mood variant...
  let current = pack.pick("idle", null, 0)!; // ...and the clip
  let started = opts.at;
  let queue: string[] = []; // roles (one-shots and transitions) to play before settling into `loop`
  let lastFrame = -1;
  let deferred: string | null = null; // an alert that came while sitting, asleep or in the air
  let once = false; // a looping clip played as a one-shot: one cycle, then on
  let mode: Mode = "free";
  let walking = false;

  /** A posture the pack can't show is shown standing. */
  const can = (p: Posture) => pack.has(POSTURE_LOOP[p]);

  function start(r: string, at: number, asOneShot = false) {
    const clip = pack.pick(r, mood, random());
    if (!clip) return false;
    role = r;
    roleMood = pack.moodOf(r, mood);
    current = clip;
    started = at;
    lastFrame = -1;
    once = asOneShot && set.clips[clip]!.loop;
    opts.onClip?.(clip, at);
    return true;
  }

  const settled = () => set.clips[current]!.loop && !once;
  const restLoop = () =>
    mode === "held" ? "dangle"
    : mode === "falling" ? "fall"
    : posture !== "ground" ? POSTURE_LOOP[posture]
    : walking && loop === "idle" ? "walk"
    : loop;
  /** Playing something other than the loop it should (another role, or the mood moved on)? */
  const offLoop = () => {
    const r = restLoop();
    return role !== r || roleMood !== pack.moodOf(r, mood);
  };

  /** Follow the pet's state: queue whatever gets us to the wanted posture and loop. */
  function follow(view: PetView, at: number) {
    advance(at);
    mood = view.mood.band;
    const want = WANTS[view.activity];
    const wanted: Posture = can(want.posture) ? want.posture : "ground";
    loop = wanted === want.posture ? want.loop : "idle";
    if (mode !== "free") return; // in the air: catch up after landing
    if (wanted === posture) {
      // Same posture: a loop can cut straight over (idle/talk/walk stay near rest).
      if (!queue.length && settled() && offLoop()) start(restLoop(), at);
      return;
    }
    // Change posture: drop pending one-shots, leave the old posture, enter the new one.
    walking = false;
    queue = [LEAVE[posture], ENTER[wanted]].filter((c): c is string => !!c && pack.has(c));
    posture = wanted;
    if (posture === "ground" && deferred) queue.push(deferred);
    deferred = null;
    if (settled()) start(queue.shift() ?? restLoop(), at); // cut a loop; let a one-shot finish
  }

  /** A one-shot: "alert" for a nudge, "poke" for a click, an emote or any clip of the pack.
   *  Plays standing only; an alert while sitting, asleep or held waits until the pet is up. */
  function play(clip: string, at: number) {
    advance(at);
    if (!pack.pick(clip, mood, 0)) return false;
    if (posture !== "ground" || mode !== "free") {
      if (clip === "alert") deferred = clip; // plays once the pet is up; the rest just don't happen
      return clip === "alert";
    }
    if (settled()) start(clip, at, true);
    else if (!queue.includes(clip) && queue.length < 3) queue.push(clip);
    return true;
  }

  /** A random idle emote (the engine's `emote` event carries the roll). */
  function emote(roll: number, at: number) {
    const e = pack.emotes[Math.floor(roll * pack.emotes.length)];
    return e ? play(e, at) : false;
  }

  /** Something happened (a hub event type, "click", "drop", "start"): play a clip the pack
   *  ties to it, if any fires. The first one that fires wins. */
  function trigger(on: string, at: number) {
    for (const t of pack.triggers) {
      if (t.on !== on || (t.chance !== undefined && random() >= t.chance)) continue;
      return play(t.play, at);
    }
    return false;
  }

  /** Walking in place while the caller slides the sprite (only instead of the idle loop). */
  function walk(on: boolean, at: number) {
    advance(at);
    walking = on;
    if (mode === "free" && posture === "ground" && !queue.length && settled() && offLoop()) start(restLoop(), at);
  }

  /** Lifted by the pointer: pickup, then dangle. From sitting or asleep it just snaps up. */
  function grab(at: number) {
    advance(at);
    if (mode !== "free") return true;
    mode = "held";
    posture = "ground";
    queue = [];
    walking = false;
    if (pack.has("pickup")) start("pickup", at, true);
    else start("dangle", at);
    return true;
  }

  /** Let go: falls until the caller says it landed. */
  function release(at: number) {
    advance(at);
    if (mode !== "held") return;
    mode = "falling";
    start("fall", at);
  }

  /** Feet on the floor: land, then whatever the pet's state wants (the next follow queues it). */
  function land(at: number) {
    advance(at);
    if (mode !== "falling") return;
    mode = "free";
    queue = deferred ? [deferred] : [];
    deferred = null;
    if (pack.has("land")) return void start("land", at, true);
    const next = queue.shift();
    if (next) start(next, at, true);
    else start(restLoop(), at);
  }

  /** Move time on: finished one-shots hand over to the queue, then to the loop. */
  function advance(at: number) {
    for (let guard = 0; guard < 16; guard++) {
      if (settled() || at - started < ms(current)) return;
      const end = started + ms(current);
      const next = queue.shift();
      const after = set.clips[current]!.next;
      if (next !== undefined) start(next, end, true);
      // A custom clip's own "next" chains to another custom clip (cheer_start -> cheer); the
      // app's roles hand over by state instead.
      else if (after && !ROLES[after] && after !== current && posture === "ground" && mode === "free") startExact(after, end);
      else start(restLoop(), end);
    }
  }

  /** A clip's own `next` (a custom chain): played as named. */
  function startExact(clip: string, at: number) {
    role = clip;
    roleMood = null;
    current = clip;
    started = at;
    lastFrame = -1;
    once = set.clips[clip]!.loop;
    opts.onClip?.(clip, at);
  }

  function frame(at: number): Frame {
    advance(at);
    const c = set.clips[current]!;
    const n = Math.floor(((at - started) * set.fps) / 1000);
    const i = c.loop ? n % c.frames : Math.min(n, c.frames - 1);
    const events: string[] = [];
    for (const [name, f] of Object.entries(c.events ?? {})) if (f > lastFrame && f <= i) events.push(name);
    lastFrame = c.loop && i < lastFrame ? i : Math.max(lastFrame, i);
    const d = c.dirs[dir] ?? c.dirs.s ?? c.dirs.e ?? Object.values(c.dirs)[0]!;
    const [w, h] = d.frame_size;
    return {
      clip: current,
      frame: i,
      dir,
      sheet: d.sheet,
      src: { x: (i % d.columns) * w, y: Math.floor(i / d.columns) * h, w, h },
      flip: !!d.mirror,
      anchor: c.anchor === "grab" && d.grab?.[i] ? d.grab[i]! : d.ground,
      ground: d.ground,
      events,
    };
  }

  return {
    follow,
    play,
    emote,
    trigger,
    walk,
    grab,
    release,
    land,
    frame,
    face: (d: Dir) => void (dir = d),
    pack,
    /** The clip playing. */
    get clip() {
      return current;
    },
    /** The role it plays ("idle" even when the clip is "idle@happy#2"). */
    get role() {
      return role;
    },
    get posture() {
      return posture;
    },
    /** "free" on the floor, "held" by the pointer, "falling" after release. */
    get mode() {
      return mode;
    },
  };
}

export type Director = ReturnType<typeof createDirector>;
