import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDirector, loadPack, type PetSet, type PetSetClip, type PetView } from "../src/index.ts";

const CHERRY: PetSet = JSON.parse(readFileSync(new URL("./fixtures-manifest.json", import.meta.url), "utf8"));
const T0 = Date.parse("2027-01-02T12:00:00Z");
const FPS = 10; // 100 ms a frame

/** A clip facing right only, `frames` long. */
function clip(frames: number, extra: Partial<PetSetClip> = {}): PetSetClip {
  const grab = extra.anchor === "grab" ? { grab: Array.from({ length: frames }, () => [30, 10] as [number, number]) } : {};
  return {
    loop: true, next: null, frames, seconds: frames / FPS, anchor: "ground",
    dirs: { e: { sheet: "e.png", frame_size: [100, 80], columns: 8, ground: [40, 78], ...grab } },
    ...extra,
  };
}
const MINIMAL = {
  idle: clip(4), walk: clip(4), sleep: clip(4), dangle: clip(4, { anchor: "grab" }), fall: clip(2),
};
const pack = (clips: Record<string, PetSetClip>, more: Partial<PetSet> = {}): PetSet => ({
  set: "test", character: "blob", fps: FPS, dirs: ["e"], height: 80, clips, ...more,
});
const view = (activity: PetView["activity"], band: PetView["mood"]["band"] = "neutral"): PetView => ({
  activity, mood: { value: 60, band }, attention: "open", bubble: null, notices: 0, nudgesToday: 0,
});

describe("pet pack v1", () => {
  it("takes CharacterForge's pet set as it is", () => {
    const p = loadPack(CHERRY);
    expect(p.report.errors).toEqual([]);
    expect(p.report.fallbacks).toEqual([]);
    expect(p.emotes).toEqual(["stretch", "groom", "yawn", "happy"]);
  });

  it("needs only the five required clips, and says what stands in for the rest", () => {
    const p = loadPack(pack(MINIMAL));
    expect(p.report.errors).toEqual([]);
    expect(p.report.fallbacks).toContain("run → walk");
    expect(p.report.fallbacks).toContain("alert → idle");
    expect(p.report.fallbacks).toContain("sit → left out");
    expect(p.emotes).toEqual([]);

    const { walk, ...noWalk } = MINIMAL;
    const bad = loadPack(pack(noWalk));
    expect(bad.report.errors.join()).toMatch(/missing required clip "walk"/);
    expect(() => createDirector(pack(noWalk), { at: T0 })).toThrow(/walk/);
  });

  it("makes the left facing from the right one, mirrored", () => {
    const d = createDirector(pack(MINIMAL), { at: T0 });
    d.face("w");
    const f = d.frame(T0);
    expect(f).toMatchObject({ flip: true, ground: [60, 78], sheet: "e.png" });
    d.face("e");
    expect(d.frame(T0).flip).toBe(false);
  });

  it("does without sit and the in-between clips: focus stands, sleep cuts in and out", () => {
    const log: string[] = [];
    const d = createDirector(pack(MINIMAL), { at: T0, onClip: (c) => log.push(c) });
    d.follow(view("focus"), T0);
    expect(d.posture).toBe("ground");
    d.follow(view("sleep"), T0 + 100);
    d.follow(view("idle"), T0 + 200);
    expect(log).toEqual(["sleep", "idle"]);
  });

  it("grabs straight into dangle and lands straight into idle without pickup and land", () => {
    const d = createDirector(pack(MINIMAL), { at: T0 });
    d.grab(T0);
    expect(d.frame(T0).clip).toBe("dangle");
    d.release(T0 + 100);
    d.land(T0 + 300);
    expect(d.frame(T0 + 300).clip).toBe("idle");
  });

  it("plays a mood variant while the mood is in that band, and cuts back when it leaves", () => {
    const d = createDirector(pack({ ...MINIMAL, "idle@happy": clip(4) }), { at: T0 });
    d.follow(view("idle", "happy"), T0);
    expect(d.frame(T0).clip).toBe("idle@happy");
    expect(d.role).toBe("idle");
    d.follow(view("idle", "worried"), T0 + 100);
    expect(d.frame(T0 + 100).clip).toBe("idle");
  });

  it("picks one of a role's variants at random", () => {
    const clips = { ...MINIMAL, "idle#2": clip(4), "idle#3": clip(4) };
    const d = createDirector(pack(clips), { at: T0, random: () => 0.9 });
    d.follow(view("sleep"), T0);
    d.follow(view("idle"), T0 + 100);
    expect(d.frame(T0 + 100).clip).toBe("idle#3");
  });

  it("uses clips tagged emote instead of the default emotes", () => {
    const clips = { ...MINIMAL, spin: clip(3, { loop: false, next: "idle", tags: ["emote"] }), yawn: clip(3, { loop: false }) };
    const d = createDirector(pack(clips), { at: T0 });
    expect(d.pack.emotes).toEqual(["spin"]);
    expect(d.pack.report.custom).toEqual(["yawn"]);
    expect(d.emote(0.5, T0)).toBe(true);
    expect(d.frame(T0).clip).toBe("spin");
    expect(d.frame(T0 + 310).clip).toBe("idle");
  });

  it("plays a triggered clip standing, with its chance, and chains custom clips by next", () => {
    const clips = {
      ...MINIMAL,
      cheer_start: clip(2, { loop: false, next: "cheer" }),
      cheer: clip(3),
      wave: clip(2, { loop: false }),
    };
    const triggers = [
      { on: "todo.completed", play: "cheer_start" },
      { on: "click", play: "wave", chance: 0.2 },
    ];
    const log: string[] = [];
    let roll = 0.5;
    const d = createDirector(pack(clips, { triggers }), { at: T0, random: () => roll, onClip: (c) => log.push(c) });
    expect(d.trigger("click", T0)).toBe(false); // 0.5 misses a 20% chance
    roll = 0.1;
    expect(d.trigger("click", T0)).toBe(true);
    d.frame(T0 + 250);
    expect(d.trigger("todo.completed", T0 + 250)).toBe(true);
    d.frame(T0 + 250 + 200 + 300 + 10);
    expect(log).toEqual(["wave", "idle", "cheer_start", "cheer", "idle"]);
    expect(d.trigger("outbox.created", T0)).toBe(false); // nothing tied to it
  });

  it("reports broken manifests clearly", () => {
    const r = loadPack(
      pack(
        { ...MINIMAL, "Bad Name": clip(2), "idle@sad": clip(2), pickup: clip(2, { anchor: "grab", dirs: { e: { sheet: "p.png", frame_size: [10, 10], columns: 1, ground: [5, 9] } } }) },
        { pack: 1, triggers: [{ on: "todo.completed", play: "nope" }, { on: "lunch", play: "idle" }] },
      ),
    ).report;
    expect(r.errors.join("\n")).toMatch(/"Bad Name": names are lowercase/);
    expect(r.errors.join("\n")).toMatch(/"idle@sad": mood must be one of/);
    expect(r.errors.join("\n")).toMatch(/pickup" e: a grab-anchored clip needs a grab point/);
    expect(r.errors.join("\n")).toMatch(/no clip "nope"/);
    expect(r.warnings.join("\n")).toMatch(/"lunch" isn't a hub event/);
    expect(loadPack(pack(MINIMAL, { pack: 2 })).report.errors.join()).toMatch(/v2/);
  });
});
