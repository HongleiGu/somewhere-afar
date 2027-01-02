import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDirector, createPet, type PetSet, type PetView } from "../src/index.ts";
import { DAY, replay } from "./replay.ts";

// Timing-only copy of CharacterForge's cherry_chimera pet set manifest (no art).
const SET: PetSet = JSON.parse(readFileSync(new URL("./fixtures-manifest.json", import.meta.url), "utf8"));
const T0 = Date.parse("2026-12-23T12:00:00Z");
const view = (activity: PetView["activity"]): PetView => ({
  activity, mood: { value: 60, band: "neutral" }, attention: "open", bubble: null, notices: 0, nudgesToday: 0,
});
const len = (clip: string) => (SET.clips[clip]!.frames * 1000) / SET.fps;

function setup() {
  const log: string[] = [];
  const d = createDirector(SET, { at: T0, onClip: (c) => log.push(c) });
  return { d, log };
}

describe("director", () => {
  it("lies down to sleep and wakes up through the in-between clips", () => {
    const { d, log } = setup();
    d.follow(view("sleep"), T0);
    expect(d.frame(T0).clip).toBe("lie_down");
    expect(d.frame(T0 + len("lie_down") + 10).clip).toBe("sleep");
    d.follow(view("idle"), T0 + 10_000);
    expect(d.frame(T0 + 10_000 + len("wake") + 10).clip).toBe("idle");
    expect(log).toEqual(["lie_down", "sleep", "wake", "idle"]);
  });

  it("goes from sleep to focus by standing first", () => {
    const { d, log } = setup();
    d.follow(view("sleep"), T0);
    d.frame(T0 + 5_000);
    d.follow(view("focus"), T0 + 5_000);
    d.frame(T0 + 9_000);
    expect(log).toEqual(["lie_down", "sleep", "wake", "sit_down", "sit"]);
  });

  it("a nudge plays alert once (reporting its notice frame) and returns to the loop", () => {
    const { d } = setup();
    d.play("alert", T0);
    const first = d.frame(T0 + 100); // frame 1
    expect(first).toMatchObject({ clip: "alert", frame: 1, events: ["notice"] });
    expect(d.frame(T0 + 200).events).toEqual([]);
    expect(d.frame(T0 + len("alert") + 10).clip).toBe("idle");
  });

  it("happy as an emote is one cycle; emotes don't play while sitting", () => {
    const { d, log } = setup();
    d.play("happy", T0);
    expect(d.frame(T0 + len("happy") - 10).clip).toBe("happy");
    expect(d.frame(T0 + len("happy") + 10).clip).toBe("idle");
    d.follow(view("focus"), T0 + 2_000);
    expect(d.play("yawn", T0 + 2_100)).toBe(false);
    expect(log).toEqual(["happy", "idle", "sit_down"]);
  });

  it("lets a one-shot finish before changing posture", () => {
    const { d, log } = setup();
    d.play("yawn", T0);
    d.follow(view("sleep"), T0 + 500);
    expect(d.frame(T0 + 600).clip).toBe("yawn");
    expect(d.frame(T0 + len("yawn") + 10).clip).toBe("lie_down");
    expect(log).toEqual(["yawn", "lie_down"]);
  });

  it("thinking cuts straight to talk and back", () => {
    const { d } = setup();
    d.follow(view("thinking"), T0);
    expect(d.frame(T0).clip).toBe("talk");
    d.follow(view("idle"), T0 + 1_000);
    expect(d.frame(T0 + 1_000).clip).toBe("idle");
  });

  it("gives the sheet rectangle and ground anchor for the facing", () => {
    const { d } = setup();
    d.face("e");
    const f = d.frame(T0 + 9 * (1000 / SET.fps) + 1); // frame 9: row 1, column 1
    const e = SET.clips.idle!.dirs.e!;
    expect(f).toMatchObject({ clip: "idle", frame: 9, dir: "e", sheet: "e/idle.png", anchor: e.ground });
    expect(f.src).toEqual({ x: e.frame_size[0], y: e.frame_size[1], w: e.frame_size[0], h: e.frame_size[1] });
  });

  it("the recorded day only ever enters and leaves sleep and sit through their clips", () => {
    // Drive the engine with the day, the director with the engine.
    const at = (t: string) => Date.parse(`${DAY.date}T${t}Z`);
    const log: string[] = [];
    const d = createDirector(SET, { at: at("06:00:00"), onClip: (c) => log.push(c) });
    const pet = createPet({ at: at("06:00:00"), seed: 42, quietHours: DAY.quiet });
    pet.on("nudge", (n) => d.play("alert", n.at));
    pet.on("emote", (e) => d.emote(e.roll, e.at));
    const events = [...DAY.events].sort((a, b) => a.t.localeCompare(b.t));
    let seq = 0;
    for (let t = at("06:00:00"); t <= at("23:59:30"); t += 30_000) {
      while (events.length && at(events[0]!.t) <= t) {
        const e = events.shift()!;
        const ms = at(e.t);
        if (e.hub) pet.hub({ seq: ++seq, id: `e${seq}`, type: e.hub.type as never, payload: e.hub.payload, device_id: "hub", created_at: new Date(ms).toISOString(), received_at: new Date(ms).toISOString() });
        else if (e.ui === "active") pet.active(ms);
        else if (e.ui === "ack") pet.ack(ms);
        else if (e.ui?.startsWith("snooze ")) pet.snooze(ms + Number(e.ui.split(" ")[1]) * 60_000, ms);
        d.follow(pet.view(), ms);
      }
      pet.tick(t);
      d.follow(pet.view(), t);
      d.frame(t);
    }
    const seqOf = log.join(" ");
    for (const c of ["lie_down", "sleep", "wake", "sit_down", "sit", "stand_up", "alert", "talk"]) expect(log).toContain(c);
    expect(seqOf).not.toMatch(/(?<!lie_down )\bsleep\b/); // sleep only right after lie_down
    expect(seqOf).not.toMatch(/\bsleep (?!wake)/); // and only left through wake
    expect(seqOf).not.toMatch(/(?<!sit_down )\bsit\b(?!_)/);
    expect(seqOf).not.toMatch(/\bsit (?!stand_up)/);
    for (const c of log) expect(SET.clips[c], c).toBeDefined();
    expect(log.filter((c) => c === "alert")).toHaveLength(replay(DAY).said.length);
  });
});

describe("director: alerts while down", () => {
  it("an alert while sitting plays after standing up", () => {
    const { d, log } = setup();
    d.follow(view("focus"), T0);
    d.frame(T0 + 2_000);
    expect(d.play("alert", T0 + 2_000)).toBe(true);
    d.follow(view("alert"), T0 + 2_000);
    d.frame(T0 + 6_000);
    expect(log).toEqual(["sit_down", "sit", "stand_up", "alert", "idle"]);
  });
});

describe("director: walking and being carried", () => {
  it("walks instead of idling, and stops", () => {
    const { d, log } = setup();
    d.walk(true, T0);
    expect(d.frame(T0 + 100).clip).toBe("walk");
    d.walk(false, T0 + 3_000);
    expect(d.frame(T0 + 3_100).clip).toBe("idle");
    expect(log).toEqual(["walk", "idle"]);
  });

  it("pickup -> dangle by the scruff, release -> fall, land -> idle", () => {
    const { d, log } = setup();
    expect(d.grab(T0)).toBe(true);
    const f0 = d.frame(T0);
    expect(f0.clip).toBe("pickup");
    expect(f0.anchor).toEqual(SET.clips.pickup!.dirs.s!.grab![0]);
    expect(f0.ground).toEqual(SET.clips.pickup!.dirs.s!.ground);
    const held = d.frame(T0 + len("pickup") + 10);
    expect(held.clip).toBe("dangle");
    expect(d.mode).toBe("held");
    d.release(T0 + 3_000);
    expect(d.frame(T0 + 3_100).clip).toBe("fall");
    expect(d.frame(T0 + 4_100).clip).toBe("fall"); // until the caller says it landed
    d.land(T0 + 4_200);
    expect(d.frame(T0 + 4_200 + 100).events).toContain("land");
    expect(d.frame(T0 + 4_200 + len("land") + 10).clip).toBe("idle");
    expect(d.mode).toBe("free");
    expect(log).toEqual(["pickup", "dangle", "fall", "land", "idle"]);
  });

  it("grabbed while asleep snaps up, then lies back down after landing", () => {
    const { d, log } = setup();
    d.follow(view("sleep"), T0);
    d.frame(T0 + 4_000);
    d.grab(T0 + 4_000);
    d.follow(view("sleep"), T0 + 5_000); // ignored in the air
    d.release(T0 + 6_000);
    d.land(T0 + 6_500);
    d.follow(view("sleep"), T0 + 6_500);
    d.frame(T0 + 6_500 + len("land") + len("lie_down") + 10);
    expect(log).toEqual(["lie_down", "sleep", "pickup", "dangle", "fall", "land", "lie_down", "sleep"]);
  });

  it("an alert in the air plays after landing; emotes don't", () => {
    const { d, log } = setup();
    d.grab(T0);
    expect(d.play("alert", T0 + 100)).toBe(true);
    expect(d.play("yawn", T0 + 100)).toBe(false);
    d.release(T0 + 1_000);
    d.land(T0 + 1_500);
    d.frame(T0 + 1_500 + len("land") + len("alert") + 10);
    expect(log).toEqual(["pickup", "dangle", "fall", "land", "alert", "idle"]);
  });
});
