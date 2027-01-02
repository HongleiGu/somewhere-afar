// Runs Cherry in this page: the engine (@afar/pet) fed by sync, the director fed by the
// engine. The pet's mood starts fresh on each launch; everything she reminds you about
// comes from the synced todos and notices, so nothing is lost by that.
import { signal } from "@preact/signals";
import { createDirector, createPet, type Director, type Pet, type PetSet, type PetView } from "@afar/pet";
import type { QuietHours } from "@afar/protocol";
import type { Sync } from "../sync/client.ts";
import { toSnapshot } from "../sync/state.ts";

export const PET_SET_URL = "/pet-set/";
const TICK_MS = 30_000;
/** Todo reminders: "due soon" this long before, then "overdue" right at the deadline, each on
 * the minute it's due (no gap between reminders, no daily cap: you asked for them). */
const DUE_SOON_MINUTES = 5;
const REMINDERS = { dailyCap: 0, cooldownMinutes: { todo_due_soon: 0, todo_overdue: 0 } };
/** A hub event older than this (caught up after being offline) doesn't trigger a clip. */
const TRIGGER_FRESH_MS = 60_000;

export const petView = signal<PetView | null>(null);
/** The pet pack (manifest.json, see docs/pet-pack.md), or null while loading / when the hub has none (a plain stand-in is drawn). */
export const petSet = signal<PetSet | null | "missing">(null);

export type Live = { pet: Pet; director: Director | null };

const nudgeFns = new Set<(text: string, urgent: boolean) => void>();
/** Hear the pet's own nudges (for a toast when the window is in the background). Survives restarts. */
export function onNudge(fn: (text: string, urgent: boolean) => void) {
  nudgeFns.add(fn);
  return () => nudgeFns.delete(fn);
}

let live: Live | null = null;
export const current = () => live;

export async function loadPetSet(): Promise<PetSet | null> {
  try {
    const res = await fetch(`${PET_SET_URL}manifest.json`);
    if (!res.ok) throw new Error(String(res.status));
    const set = (await res.json()) as PetSet;
    petSet.value = set;
    return set;
  } catch {
    petSet.value = "missing";
    return null;
  }
}

/** (Re)start the pet from the synced state. Called at launch, after sign-in and when quiet hours change. */
export function startPet(sync: Sync, set: PetSet | null) {
  stopPet();
  const now = Date.now();
  const tz = sync.notifier?.timezone ?? "Europe/London";
  const quietHours: QuietHours | null = sync.notifier?.quiet_hours ?? null;
  const pet = createPet({ at: now, quietHours, dueSoonMinutes: DUE_SOON_MINUTES, config: { timezone: tz, ...REMINDERS } });
  pet.load(toSnapshot(sync.confirmed), now);

  let director: Director | null = null;
  try {
    director = set ? createDirector(set, { at: now }) : null;
    for (const w of director?.pack.report.warnings ?? []) console.warn("pet pack:", w);
  } catch (e) {
    console.warn("pet pack unusable, drawing the stand-in", e);
  }

  // A timer for the next deadline edge, so a reminder comes on time and not on the next round.
  // A hidden window's timers can run a minute late, so the desktop shell also pings every few
  // seconds ("afar-tick", see apps/desktop) and a passed edge is ticked then.
  let edge: ReturnType<typeof setTimeout> | undefined;
  let edgeAt: number | null = null;
  const onEdge = () => {
    pet.tick(Date.now());
    refresh();
  };
  const arm = () => {
    const next = pet.nextEdge(Date.now());
    if (next === edgeAt) return;
    clearTimeout(edge);
    edgeAt = next;
    if (next !== null) edge = setTimeout(onEdge, Math.min(next - Date.now() + 50, 2 ** 31 - 1));
  };
  const onShellTick = () => {
    if (edgeAt !== null && Date.now() >= edgeAt) onEdge();
  };
  addEventListener("afar-tick", onShellTick);

  const refresh = () => {
    const v = pet.view();
    petView.value = v;
    director?.follow(v, Date.now());
    arm();
  };

  const offs = [
    pet.on("nudge", (e) => {
      director?.play("alert", Date.now());
      for (const fn of nudgeFns) fn(e.text, e.urgent);
    }),
    pet.on("emote", (e) => void director?.emote(e.roll, Date.now())),
    sync.onEvent((e) => {
      pet.hub(e);
      pet.tick(Date.now());
      refresh();
      if (Date.now() - Date.parse(e.received_at) < TRIGGER_FRESH_MS) director?.trigger(e.type, Date.now());
    }),
  ];
  pet.tick(now);
  refresh();
  director?.trigger("start", now);
  const timer = setInterval(() => {
    pet.tick(Date.now());
    refresh();
  }, TICK_MS);

  live = { pet, director };
  stopFns = [() => clearInterval(timer), () => clearTimeout(edge), () => removeEventListener("afar-tick", onShellTick), ...offs, () => pet.stop()];
  return live;
}

let stopFns: Array<() => void> = [];
export function stopPet() {
  for (const fn of stopFns) fn();
  stopFns = [];
  live = null;
}

/** Re-read the view after direct input (poke, ack, snooze). */
export function refreshPet() {
  if (!live) return;
  const v = live.pet.view();
  petView.value = v;
  live.director?.follow(v, Date.now());
}
