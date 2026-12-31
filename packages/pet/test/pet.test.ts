import { describe, expect, it } from "vitest";
import type { StoredEvent } from "@afar/protocol";
import { createPet } from "../src/index.ts";
import { DAY, replay } from "./replay.ts";

describe("replay: a recorded day", () => {
  const r = replay(DAY);

  it("moves through the day's states", () => {
    expect(r.timeline).toEqual([
      "06:00:00 sleep/neutral/quiet", // quiet hours; the 07:30 scout runs while it sleeps
      "08:00:00 idle/neutral/open",
      "08:40:30 alert/neutral/open", // "Call mum" due at 09:00
      "08:41:00 idle/neutral/open", // acked
      "09:00:00 alert/neutral/open", // now overdue
      "09:02:00 idle/neutral/open", // alert pose times out, bubble stays
      "09:20:00 focus/neutral/focus", // 50 min focus: "Submit review" goes due-soon, then overdue, held
      "10:10:00 alert/neutral/open", // focus over: the held reminder comes out
      "10:12:00 idle/neutral/open",
      "11:00:00 thinking/neutral/open", // manual job
      "11:02:30 idle/neutral/open", // job failed
      "13:00:01 alert/neutral/open", // hub notice delivered to this device
      "13:02:30 idle/neutral/open",
      "16:00:01 alert/neutral/open", // urgent: stays alert until acked
      "16:20:00 idle/neutral/open",
      "17:30:00 alert/neutral/open",
      "17:32:00 idle/neutral/open",
      "18:00:00 alert/neutral/open",
      "18:02:00 idle/neutral/open",
      "22:30:00 idle/neutral/snoozed", // shushed for an hour
      "23:00:00 sleep/neutral/quiet",
      "23:20:00 idle/neutral/snoozed", // user up late: awake for 10 min
      "23:30:00 sleep/neutral/quiet",
    ]);
  });

  it("says exactly these things", () => {
    expect(r.said.map((s) => s.split(" ").slice(0, 2).join(" "))).toEqual([
      "08:40:30 todo_due_soon",
      "09:00:00 todo_overdue",
      "10:10:00 todo_overdue", // only once for "Submit review", though it was due-soon first
      "13:00:01 notice",
      "16:00:01 notice!",
      "17:30:00 todo_due_soon",
      "18:00:00 todo_overdue",
    ]);
    expect(r.said[2]).toContain("Submit review");
    expect(r.view).toMatchObject({ activity: "sleep", notices: 1, nudgesToday: 5, bubble: null });
  });

  it("is deterministic: same seed, same day, same pet", () => {
    expect(replay(DAY)).toEqual(r);
    const other = replay(DAY, { seed: 7 });
    expect(other.timeline).toEqual(r.timeline); // the rules don't depend on luck...
    expect(other.emotes).not.toEqual(r.emotes); // ...only the small stuff does
    expect(r.emotes.length).toBeGreaterThan(5);
  });

  it("the daily cap stops pet-initiated nudges but never hub notices", () => {
    const capped = replay(DAY, { config: { dailyCap: 2 } });
    expect(capped.said.map((s) => s.split(" ")[1])).toEqual(["todo_due_soon", "todo_overdue", "notice", "notice!"]);
  });
});

// ------------------------------------------------------------------ units

const T0 = Date.parse("2026-12-23T12:00:00Z");
const MIN = 60_000;
let seq = 0;
const ev = (type: string, payload: unknown, at: number): StoredEvent => ({
  seq: ++seq, id: `e${seq}`, type: type as StoredEvent["type"], payload, device_id: "hub",
  created_at: new Date(at).toISOString(), received_at: new Date(at).toISOString(),
});

describe("rules", () => {
  it("mood: done todos cheer it up, overdue ones worry it, and it drifts back", () => {
    const pet = createPet({ at: T0 });
    for (let i = 0; i < 4; i++) {
      pet.hub(ev("todo.created", { todo_id: `t${i}`, title: `t${i}`, due_at: new Date(T0 + MIN).toISOString() }, T0));
    }
    pet.tick(T0 + 2 * MIN);
    expect(pet.view().mood).toMatchObject({ band: "worried" }); // 4 overdue: 60 - 32
    for (let i = 0; i < 4; i++) pet.hub(ev("todo.completed", { todo_id: `t${i}` }, T0 + 3 * MIN));
    for (let i = 0; i < 2; i++) pet.hub(ev("digest.ready", { digest_id: "d", date: "x", title: "x" }, T0 + 3 * MIN));
    expect(pet.view().mood.band).toBe("neutral"); // 28 + 24 + 6 = 58
    const pet2 = createPet({ at: T0, config: {} });
    for (let i = 0; i < 4; i++) pet2.hub(ev("digest.ready", { digest_id: "d", date: "x", title: "x" }, T0));
    expect(pet2.view().mood.value).toBe(72);
    expect(pet2.view().mood.band).toBe("happy");
    pet2.tick(T0 + 60 * MIN); // drifts 6 points back in an hour
    expect(pet2.view().mood).toEqual({ value: 66, band: "neutral" });
  });

  it("a notice replayed after a sync doesn't make it jump", () => {
    const pet = createPet({ at: T0 });
    pet.tick(T0);
    pet.hub(ev("outbox.created", { outbox_id: "o", kind: "info", title: "old", priority: "normal" }, T0 - 60 * MIN));
    pet.hub(ev("outbox.delivered", { outbox_id: "o", channel: "device" }, T0 - 60 * MIN));
    expect(pet.view()).toMatchObject({ activity: "idle", bubble: null, notices: 1 });
  });

  it("loading a snapshot doesn't scold for things already late, but new deadlines still count", () => {
    const pet = createPet({ at: T0 });
    pet.load({
      seq: 9, pet_profile: {}, outbox: [],
      todos: [
        { todo_id: "late", title: "late", due_at: new Date(T0 - 60 * MIN).toISOString(), done: false, created_at: "", updated_at: "" },
        { todo_id: "soon", title: "soon", due_at: new Date(T0 + 10 * MIN).toISOString(), done: false, created_at: "", updated_at: "" },
      ],
    }, T0);
    const said: string[] = [];
    pet.on("nudge", (n) => said.push(n.text));
    pet.tick(T0);
    expect(said).toEqual([expect.stringContaining("soon")]);
    // Moving the late one's deadline re-arms it.
    pet.hub(ev("todo.updated", { todo_id: "late", fields: { due_at: new Date(T0 + 40 * MIN).toISOString() } }, T0 + MIN));
    pet.tick(T0 + 25 * MIN); // "soon" is overdue now: spoken first, one nudge per tick
    pet.tick(T0 + 26 * MIN); // still in the 2-min alert pose
    expect(said).toEqual([expect.stringContaining("soon"), expect.stringContaining("soon")]);
    pet.tick(T0 + 28 * MIN);
    expect(said).toHaveLength(3);
    expect(said[2]).toContain("late");
  });

  it("says when to tick next: due soon, then due, then nothing", () => {
    const pet = createPet({ at: T0, dueSoonMinutes: 5 });
    expect(pet.nextEdge(T0)).toBeNull();
    pet.hub(ev("todo.created", { todo_id: "a", title: "a", due_at: new Date(T0 + 20 * MIN).toISOString() }, T0));
    expect(pet.nextEdge(T0)).toBe(T0 + 15 * MIN);
    pet.tick(T0 + 15 * MIN);
    expect(pet.nextEdge(T0 + 15 * MIN)).toBe(T0 + 20 * MIN);
    pet.tick(T0 + 20 * MIN);
    expect(pet.nextEdge(T0 + 20 * MIN)).toBeNull();
  });

  it("several reminders at once become one nudge", () => {
    const pet = createPet({ at: T0 });
    const said: string[] = [];
    pet.on("nudge", (n) => said.push(n.text));
    for (const id of ["a", "b", "c"]) {
      pet.hub(ev("todo.created", { todo_id: id, title: id, due_at: new Date(T0 + 20 * MIN).toISOString() }, T0));
    }
    pet.tick(T0);
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/"a", "b", "c"/);
    expect(pet.view().bubble).not.toHaveProperty("ref"); // no single todo to open
  });

  it("an ack on another device clears the bubble here", () => {
    const pet = createPet({ at: T0 });
    pet.hub(ev("outbox.created", { outbox_id: "o", kind: "info", title: "hi", priority: "urgent" }, T0));
    pet.hub(ev("outbox.delivered", { outbox_id: "o", channel: "device" }, T0));
    expect(pet.view()).toMatchObject({ activity: "alert", bubble: { urgent: true, ref: "outbox:o" } });
    pet.hub(ev("outbox.acked", { outbox_id: "o" }, T0 + MIN));
    expect(pet.view()).toMatchObject({ activity: "idle", bubble: null, notices: 0 });
  });

  it("time never runs backwards", () => {
    const pet = createPet({ at: T0 });
    pet.hub(ev("user.focus_started", { minutes: 10 }, T0));
    pet.tick(T0 - 30 * MIN); // a late, out-of-order tick
    expect(pet.view().activity).toBe("focus");
    pet.tick(T0 + 11 * MIN);
    expect(pet.view().activity).toBe("idle");
  });
});
