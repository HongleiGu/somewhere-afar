// Pet pack v1: what any pet's animations must provide, and what stands in for what's missing.
// A pack is a manifest.json plus sprite sheets (CharacterForge's pet set is one; see
// docs/pet-pack.md). The app asks for *roles* ("idle", "alert"); a pack supplies clips named
//   <role>[@<mood>][#<n>]       idle, idle@happy, idle#2, walk@worried#3
// so one role can have mood variants (used while the pet's mood is in that band) and random
// variants (one picked each time the role starts). Anything the app doesn't know is a custom
// clip: an idle emote when tagged "emote", or played by a trigger.
import { ClientPayloads, HubPayloads } from "@afar/protocol";
import type { MoodBand } from "./machine.ts";

export const PACK_VERSION = 1;

export type Dir = "e" | "w" | "s";

export type ClipDir = {
  sheet: string;
  frame_size: [number, number];
  columns: number;
  /** The feet: the pixel on the ground under the body's centre, the same for every frame. */
  ground: [number, number];
  /** The scruff, per frame (where a held pet hangs from). Needed when `anchor` is "grab". */
  grab?: [number, number][];
  /** Drawn flipped left-right: filled in for a facing the pack doesn't have (w from e, e from w). */
  mirror?: boolean;
};

export type PetSetClip = {
  motion?: string;
  loop: boolean;
  next: string | null;
  frames: number;
  seconds: number;
  anchor: "ground" | "grab";
  events?: Record<string, number>;
  /** "emote": played at random while the pet idles. */
  tags?: string[];
  dirs: Partial<Record<Dir, ClipDir>>;
};

/** Play a clip when something happens: a hub event type, or "click" / "drop" / "start". */
export type Trigger = { on: string; play: string; chance?: number };

export type PetSet = {
  /** The pet pack version the manifest was made for. Absent: 1 (CharacterForge's pet set). */
  pack?: number;
  set: string;
  character: string;
  fps: number;
  dirs: Dir[];
  height: number;
  clips: Record<string, PetSetClip>;
  triggers?: Trigger[];
};

type Role = { required?: true; fallback?: string; use: string };

/** Every role the app plays. A missing optional role falls back, or the app does without. */
export const ROLES: Record<string, Role> = {
  idle: { required: true, use: "Standing, breathing (loop)" },
  walk: { required: true, use: "Walking in place while the app slides the sprite at ~31 px/s (loop)" },
  sleep: { required: true, use: "Asleep in quiet hours (loop)" },
  dangle: { required: true, use: "Held by the cursor, grab anchor (loop)" },
  fall: { required: true, use: "Dropped, moved down by the app (loop)" },
  run: { fallback: "walk", use: "Moving fast, ~140 px/s (loop)" },
  talk: { fallback: "idle", use: "While the assistant answers (loop)" },
  happy: { fallback: "idle", use: "Petted, task done (loop; one cycle as an emote)" },
  alert: { fallback: "happy", use: "A reminder or notice (one-shot)" },
  poke: { fallback: "alert", use: "Clicked (one-shot)" },
  sit: { use: "Focus time (loop); without it the pet stays standing" },
  sit_down: { use: "Standing to sitting; without it, a cut" },
  stand_up: { use: "Sitting to standing; without it, a cut" },
  lie_down: { use: "Standing to asleep; without it, a cut" },
  wake: { use: "Asleep to standing; without it, a cut" },
  pickup: { fallback: "dangle", use: "Grabbed, grab anchor (one-shot)" },
  land: { use: "Feet hit the floor (one-shot); without it, a cut" },
};

/** Emotes when no clip is tagged "emote" (CharacterForge's pet set). */
const DEFAULT_EMOTES = ["stretch", "groom", "yawn", "happy"];
const MOODS: MoodBand[] = ["happy", "neutral", "worried"];
export const CLIENT_TRIGGERS = ["click", "drop", "start"] as const;
const EVENT_TYPES = new Set<string>([...Object.keys(ClientPayloads), ...Object.keys(HubPayloads), ...CLIENT_TRIGGERS]);

const NAME = /^([a-z0-9_]+)(?:@([a-z]+))?(?:#(\d+))?$/;
export function parseClip(name: string): { role: string; mood: string | null; variant: number } | null {
  const m = NAME.exec(name);
  return m ? { role: m[1]!, mood: m[2] ?? null, variant: m[3] ? Number(m[3]) : 1 } : null;
}

export type Report = { errors: string[]; warnings: string[]; fallbacks: string[]; emotes: string[]; custom: string[] };

/** A pack ready to play: the manifest with facings filled in, and clip picking by role. */
export type Pack = {
  set: PetSet;
  report: Report;
  /** Has the role itself (not a fallback)? */
  has(role: string): boolean;
  /** The clip to play for a role in this mood: mood variant, then any, then the fallback role.
   *  An exact clip name (with @ or #) is returned as it is. `roll` in [0, 1) picks the variant. */
  pick(role: string, mood: MoodBand | null, roll: number): string | null;
  /** The mood a pick would use for the role (so a mood change can be noticed), or null. */
  moodOf(role: string, mood: MoodBand | null): MoodBand | null;
  emotes: string[];
  triggers: Trigger[];
};

/** Check a manifest against pet pack v1 and make it playable. Errors make it unusable. */
export function loadPack(input: PetSet): Pack {
  const errors: string[] = [];
  const warnings: string[] = [];
  const set: PetSet = { ...input, clips: {} };
  const byRole = new Map<string, Map<MoodBand | null, string[]>>();

  if ((input.pack ?? 1) > PACK_VERSION) errors.push(`made for pet pack v${input.pack}; this app reads v${PACK_VERSION}`);
  if (!(input.fps > 0)) errors.push("fps must be a positive number");
  if (!(input.height > 0)) errors.push("height must be a positive number");
  if (!input.clips || typeof input.clips !== "object") errors.push("clips is missing");

  for (const [name, clip] of Object.entries(input.clips ?? {})) {
    const p = parseClip(name);
    if (!p) {
      errors.push(`clip "${name}": names are lowercase a-z, 0-9 and _, then optional @mood and #n`);
      continue;
    }
    if (p.mood && !MOODS.includes(p.mood as MoodBand)) {
      errors.push(`clip "${name}": mood must be one of ${MOODS.join(", ")}`);
      continue;
    }
    const bad = clipProblems(name, clip);
    if (bad.length) {
      errors.push(...bad);
      continue;
    }
    if (clip.loop && clip.next) warnings.push(`clip "${name}": loops, so "next" is never used`);
    set.clips[name] = { ...clip, dirs: fillFacings(clip.dirs) };
    const moods = byRole.get(p.role) ?? new Map<MoodBand | null, string[]>();
    const key = (p.mood as MoodBand | null) ?? null;
    moods.set(key, [...(moods.get(key) ?? []), name]);
    byRole.set(p.role, moods);
  }
  for (const [name, clip] of Object.entries(set.clips)) {
    if (clip.next && !set.clips[clip.next]) errors.push(`clip "${name}": next "${clip.next}" isn't in the pack`);
  }

  const has = (role: string) => byRole.has(role);
  const fallbacks: string[] = [];
  for (const [role, r] of Object.entries(ROLES)) {
    if (has(role)) continue;
    if (r.required) errors.push(`missing required clip "${role}" (${r.use})`);
    else {
      let to = r.fallback;
      while (to && !has(to)) to = ROLES[to]?.fallback;
      fallbacks.push(`${role} → ${to ?? "left out"}`);
    }
  }

  const tagged = Object.entries(set.clips).filter(([, c]) => c.tags?.includes("emote"));
  const emotes = tagged.length
    ? [...new Set(tagged.map(([n]) => parseClip(n)!.role))]
    : DEFAULT_EMOTES.filter(has);
  const custom = [...byRole.keys()].filter((r) => !ROLES[r] && !emotes.includes(r));

  const triggers: Trigger[] = [];
  for (const [i, t] of (input.triggers ?? []).entries()) {
    const at = `trigger ${i + 1} (${t?.on} → ${t?.play})`;
    if (!t || typeof t.on !== "string" || typeof t.play !== "string") errors.push(`${at}: needs "on" and "play"`);
    else if (!set.clips[t.play] && !has(t.play)) errors.push(`${at}: no clip "${t.play}"`);
    else if (t.chance !== undefined && !(t.chance > 0 && t.chance <= 1)) errors.push(`${at}: chance must be above 0 and at most 1`);
    else {
      if (!EVENT_TYPES.has(t.on)) warnings.push(`${at}: "${t.on}" isn't a hub event or ${CLIENT_TRIGGERS.join("/")}, so it never fires`);
      triggers.push(t);
    }
  }

  const moodOf = (role: string, mood: MoodBand | null) => (mood && byRole.get(role)?.has(mood) ? mood : null);
  const pick = (role: string, mood: MoodBand | null, roll: number): string | null => {
    if (role.includes("@") || role.includes("#")) return set.clips[role] ? role : null;
    for (let r: string | undefined = role, guard = 0; r && guard < 8; r = ROLES[r]?.fallback, guard++) {
      const moods = byRole.get(r);
      if (!moods) continue;
      const names = moods.get(moodOf(r, mood)) ?? moods.get(null) ?? [...moods.values()][0]!;
      return names[Math.min(names.length - 1, Math.floor(roll * names.length))]!;
    }
    return null;
  };

  return { set, report: { errors, warnings, fallbacks, emotes, custom }, has, pick, moodOf, emotes, triggers };
}

function clipProblems(name: string, c: PetSetClip): string[] {
  const out: string[] = [];
  const at = `clip "${name}"`;
  if (!c || typeof c !== "object") return [`${at}: not an object`];
  if (!Number.isInteger(c.frames) || c.frames < 1) out.push(`${at}: frames must be a whole number, at least 1`);
  if (c.anchor !== "ground" && c.anchor !== "grab") out.push(`${at}: anchor must be "ground" or "grab"`);
  const dirs = Object.entries(c.dirs ?? {}) as [Dir, ClipDir][];
  if (!c.dirs?.e && !c.dirs?.w) out.push(`${at}: needs an "e" (facing right) or "w" facing`);
  for (const [d, v] of dirs) {
    const w = `${at} ${d}`;
    if (typeof v?.sheet !== "string") out.push(`${w}: sheet is missing`);
    if (!(v?.frame_size?.[0] > 0 && v?.frame_size?.[1] > 0)) out.push(`${w}: frame_size must be [width, height]`);
    if (!(v?.columns >= 1)) out.push(`${w}: columns must be at least 1`);
    if (!Array.isArray(v?.ground) || v.ground.length !== 2) out.push(`${w}: ground must be [x, y]`);
    if (c.anchor === "grab" && (!Array.isArray(v?.grab) || v.grab.length < c.frames)) {
      out.push(`${w}: a grab-anchored clip needs a grab point for each of its ${c.frames} frames`);
    }
  }
  return out;
}

/** A pack may ship one side only: the other is the same sheet drawn mirrored. */
function fillFacings(dirs: PetSetClip["dirs"]): PetSetClip["dirs"] {
  const out = { ...dirs };
  if (out.e && !out.w) out.w = mirrored(out.e);
  if (out.w && !out.e) out.e = mirrored(out.w);
  return out;
}

function mirrored(d: ClipDir): ClipDir {
  const w = d.frame_size[0];
  return {
    ...d,
    mirror: !d.mirror,
    ground: [w - d.ground[0], d.ground[1]],
    ...(d.grab && { grab: d.grab.map(([x, y]) => [w - x, y] as [number, number]) }),
  };
}
