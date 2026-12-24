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

export const petView = signal<PetView | null>(null);
/** The CharacterForge pet set, or null while loading / when the hub has none (a plain stand-in is drawn). */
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
  const pet = createPet({ at: now, quietHours, config: { timezone: tz } });
  pet.load(toSnapshot(sync.confirmed), now);

  let director: Director | null = null;
  try {
    director = set ? createDirector(set, { at: now }) : null;
  } catch (e) {
    console.warn("pet set unusable, drawing the stand-in", e);
  }

  const refresh = () => {
    const v = pet.view();
    petView.value = v;
    director?.follow(v, Date.now());
  };

  const offs = [
    pet.on("nudge", (e) => {
      director?.play("alert", Date.now());
      for (const fn of nudgeFns) fn(e.text, e.urgent);
    }),
    pet.on("emote", (e) => void director?.play(e.name, Date.now())),
    sync.onEvent((e) => {
      pet.hub(e);
      pet.tick(Date.now());
      refresh();
    }),
  ];
  pet.tick(now);
  refresh();
  const timer = setInterval(() => {
    pet.tick(Date.now());
    refresh();
  }, TICK_MS);

  live = { pet, director };
  stopFns = [() => clearInterval(timer), ...offs, () => pet.stop()];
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
