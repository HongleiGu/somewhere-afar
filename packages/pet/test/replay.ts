// Replays a recorded day through the pet: ticks every 30 s, applies events at their time,
// and records the activity timeline plus everything the pet said or did.
import { readFileSync } from "node:fs";
import type { StoredEvent } from "@afar/protocol";
import { createPet, type PetConfig } from "../src/index.ts";

type Line = { t: string; hub?: { type: string; payload: unknown }; ui?: string };
export type Day = { date: string; quiet: { start: string; end: string }; events: Line[] };

export const DAY: Day = JSON.parse(readFileSync(new URL("./fixtures-day.json", import.meta.url), "utf8"));

export function replay(day: Day, opts: { seed?: number; from?: string; to?: string; config?: Partial<PetConfig> } = {}) {
  const at = (t: string) => Date.parse(`${day.date}T${t}Z`); // December: London = UTC
  const hm = (ms: number) => new Date(ms).toISOString().slice(11, 19);
  const start = at(opts.from ?? "06:00:00");
  const end = at(opts.to ?? "23:59:30");
  const pet = createPet({ at: start, seed: opts.seed ?? 42, quietHours: day.quiet, ...(opts.config && { config: opts.config }) });

  const said: string[] = [];
  const emotes: string[] = [];
  pet.on("nudge", (n) => said.push(`${hm(n.at)} ${n.kind}${n.urgent ? "!" : ""} ${n.text}`));
  pet.on("emote", (e) => emotes.push(`${hm(e.at)} ${e.roll.toFixed(3)}`));

  const timeline: string[] = [];
  let last = "";
  const record = (ms: number) => {
    const v = pet.view();
    const s = `${v.activity}/${v.mood.band}/${v.attention}`;
    if (s !== last) timeline.push(`${hm(ms)} ${s}`);
    last = s;
  };

  const queue = [...day.events].sort((a, b) => a.t.localeCompare(b.t));
  let seq = 0;
  for (let t = start; t <= end; t += 30_000) {
    while (queue.length && at(queue[0]!.t) <= t) {
      const e = queue.shift()!;
      const ms = at(e.t);
      if (e.hub) {
        const ev: StoredEvent = {
          seq: ++seq, id: `e${seq}`, type: e.hub.type as StoredEvent["type"], payload: e.hub.payload,
          device_id: "hub", created_at: new Date(ms).toISOString(), received_at: new Date(ms).toISOString(),
        };
        pet.hub(ev);
      } else if (e.ui === "active") pet.active(ms);
      else if (e.ui === "ack") pet.ack(ms);
      else if (e.ui?.startsWith("snooze ")) pet.snooze(ms + Number(e.ui.split(" ")[1]) * 60_000, ms);
      record(ms);
    }
    pet.tick(t);
    record(t);
  }
  const view = pet.view();
  pet.stop();
  return { timeline, said, emotes, view };
}
