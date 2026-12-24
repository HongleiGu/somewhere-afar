// From what the pet *is* (PetView) to what it *plays* (a clip and a frame), for a
// CharacterForge pet set (manifest.json, see CharacterForge/docs/pet_set.md).
//
// Postures need their in-between clips: ground -> sit is sit_down, sit -> ground is
// stand_up, ground -> sleep is lie_down, sleep -> ground is wake. One-shots (alert,
// yawn, groom, stretch, poke, one cycle of happy) only play standing, and every one
// returns to the posture's loop. Pure and clocked by the caller, like the engine.
import type { PetView } from "./index.ts";
import type { Activity, Emote } from "./machine.ts";

export type Dir = "e" | "w" | "s";

export type PetSetClip = {
  motion?: string;
  loop: boolean;
  next: string | null;
  frames: number;
  seconds: number;
  anchor: "ground" | "grab";
  events?: Record<string, number>;
  dirs: Partial<Record<Dir, { sheet: string; frame_size: [number, number]; columns: number; ground: [number, number] }>>;
};

export type PetSet = { set: string; character: string; fps: number; dirs: Dir[]; height: number; clips: Record<string, PetSetClip> };

type Posture = "ground" | "sit" | "sleep";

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
  /** Pin this pixel of the frame to the pet's position on screen. */
  anchor: [number, number];
  /** Events whose frame was reached since the previous call (e.g. "notice", "land"). */
  events: string[];
};

export function createDirector(set: PetSet, opts: { at: number; dir?: Dir; onClip?: (clip: string, at: number) => void }) {
  const ms = (clip: string) => (set.clips[clip]!.frames * 1000) / set.fps;
  let dir: Dir = opts.dir ?? "s";
  let posture: Posture = "ground";
  let loop = "idle";
  let current = "idle";
  let started = opts.at;
  let queue: string[] = []; // one-shots and transitions to play before settling into `loop`
  let lastFrame = -1;
  let deferred: string | null = null; // an alert that came while sitting or asleep
  let once = false; // a looping clip (happy) played as a one-shot: one cycle, then on

  for (const c of ["idle", "sit", "sleep", "talk", "alert", "sit_down", "stand_up", "lie_down", "wake"]) {
    if (!set.clips[c]) throw new Error(`pet set "${set.set}" has no clip "${c}"`);
  }

  function start(clip: string, at: number, asOneShot = false) {
    current = clip;
    started = at;
    lastFrame = -1;
    once = asOneShot && set.clips[clip]!.loop;
    opts.onClip?.(clip, at);
  }

  const settled = () => set.clips[current]!.loop && !once;
  const restLoop = () => (posture === "ground" ? loop : POSTURE_LOOP[posture]);

  /** Follow the pet's state: queue whatever gets us to the wanted posture and loop. */
  function follow(view: PetView, at: number) {
    advance(at);
    const want = WANTS[view.activity];
    loop = want.loop;
    if (want.posture === posture) {
      // Same posture: a standing loop can cut straight over (idle/talk/happy stay near rest).
      if (!queue.length && settled() && current !== loop && posture === "ground") start(loop, at);
      return;
    }
    // Change posture: drop pending one-shots, leave the old posture, enter the new one.
    queue = [LEAVE[posture], ENTER[want.posture]].filter((c): c is string => !!c);
    posture = want.posture;
    if (posture === "ground" && deferred) queue.push(deferred);
    deferred = null;
    if (settled()) start(queue.shift()!, at); // cut a loop; let a one-shot finish
  }

  /** A one-shot: "alert" for a nudge, an emote, "poke" for a click. Plays standing only;
   *  an alert while sitting or asleep waits until the pet is up. */
  function play(clip: "alert" | "poke" | Emote, at: number) {
    advance(at);
    if (!set.clips[clip]) return false;
    if (posture !== "ground") {
      if (clip === "alert") deferred = clip; // plays once the pet is up; emotes just don't happen
      return clip === "alert";
    }
    if (settled()) start(clip, at, true);
    else if (!queue.includes(clip) && queue.length < 3) queue.push(clip);
    return true;
  }

  /** Move time on: finished one-shots hand over to the queue, then to the loop. */
  function advance(at: number) {
    for (let guard = 0; guard < 16; guard++) {
      if (settled() || at - started < ms(current)) return;
      const next = queue.shift();
      start(next ?? restLoop(), started + ms(current), next !== undefined);
    }
  }

  function frame(at: number): Frame {
    advance(at);
    const c = set.clips[current]!;
    const n = Math.floor(((at - started) * set.fps) / 1000);
    const i = c.loop ? n % c.frames : Math.min(n, c.frames - 1);
    const events: string[] = [];
    for (const [name, f] of Object.entries(c.events ?? {})) if (f > lastFrame && f <= i) events.push(name);
    lastFrame = c.loop && i < lastFrame ? i : Math.max(lastFrame, i);
    const d = c.dirs[dir] ?? c.dirs.s ?? Object.values(c.dirs)[0]!;
    const [w, h] = d.frame_size;
    return {
      clip: current,
      frame: i,
      dir,
      sheet: d.sheet,
      src: { x: (i % d.columns) * w, y: Math.floor(i / d.columns) * h, w, h },
      anchor: d.ground,
      events,
    };
  }

  return {
    follow,
    play,
    frame,
    face: (d: Dir) => void (dir = d),
    get clip() {
      return current;
    },
    get posture() {
      return posture;
    },
  };
}

export type Director = ReturnType<typeof createDirector>;
