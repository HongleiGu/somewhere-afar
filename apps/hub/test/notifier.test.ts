import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { addDevice, markActive } from "../src/devices.ts";
import { inQuietHours, Notifier, parseQuiet, type NotifyConfig, type PushMessage, type Pusher } from "../src/notifier.ts";
import { Store } from "../src/store.ts";

class FakePusher implements Pusher {
  readonly name = "ntfy";
  sent: PushMessage[] = [];
  failNext = 0;
  async send(m: PushMessage) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("ntfy down");
    }
    this.sent.push(m);
  }
}

const cfg: NotifyConfig = {
  timezone: "Europe/London",
  quiet: { start: "23:00", end: "08:00" },
  presenceMinutes: 7,
  batchSeconds: 120,
  urgentEscalateMinutes: 10,
  urgentRepeatMinutes: 30,
};

const min = 60_000;

function setup(at = "2026-12-23T12:00:00Z") {
  let now = new Date(at);
  const clock = () => now;
  const store = new Store(openDb(":memory:"), clock);
  const pusher = new FakePusher();
  const n = new Notifier(store, pusher, cfg, { now: clock, retryDelayMs: min });
  const laptop = addDevice(store.db, "laptop").device.device_id;
  const t = {
    store, pusher, n,
    set: (iso: string) => (now = new Date(iso)),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    active: () => markActive(store.db, laptop, now),
    item: (title: string, priority: "low" | "normal" | "urgent" = "normal") => {
      const outbox_id = randomUUID();
      store.emit("outbox.created", { outbox_id, kind: "info", title, priority });
      return outbox_id;
    },
    ack: (outbox_id: string) =>
      store.appendClient(laptop, [{ id: randomUUID(), type: "outbox.acked", payload: { outbox_id }, created_at: now.toISOString() }]),
    client: (type: string, payload: unknown) =>
      store.appendClient(laptop, [{ id: randomUUID(), type, payload, created_at: now.toISOString() }]),
    delivered: () =>
      t.store.eventsAfter(0, 1000).events.filter((e) => e.type === "outbox.delivered").map((e) => e.payload as { outbox_id: string; channel: string }),
  };
  return t;
}

describe("presence", () => {
  it("toasts on the active laptop and keeps the phone quiet", async () => {
    const t = setup();
    t.active();
    const id = t.item("Paper scout ready");
    await t.n.tick();
    t.advance(5 * min);
    t.active(); // you were there after the toast
    t.advance(10 * min); // now you've left
    await t.n.tick();
    expect(t.delivered()).toEqual([{ outbox_id: id, channel: "device" }]);
    expect(t.pusher.sent).toEqual([]);
    expect(t.store.snapshot().outbox[0]!.notified_at).toBeTruthy();
  });

  it("pushes to the phone when you're away, after the batch window", async () => {
    const t = setup();
    const a = t.item("Paper scout ready");
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]); // waiting for more
    t.advance(60_000);
    const b = t.item("Reminder: call the dentist");
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]);
    t.advance(61_000);
    await t.n.tick();
    expect(t.pusher.sent).toEqual([
      { title: "somewhere-afar: 2 new things", message: "• Paper scout ready\n• Reminder: call the dentist", urgent: false },
    ]);
    expect(t.delivered()).toEqual([
      { outbox_id: a, channel: "push" },
      { outbox_id: b, channel: "push" },
    ]);
    t.advance(60 * min);
    await t.n.tick();
    expect(t.pusher.sent).toHaveLength(1); // normal items are pushed once
  });

  it("pushes a toasted item if you had already walked away", async () => {
    const t = setup();
    t.active();
    t.advance(4 * min); // still "present", but no heartbeat after the toast
    const id = t.item("Paper scout ready");
    await t.n.tick();
    t.advance(4 * min); // presence lapses (7 min since last beat)
    await t.n.tick(); // batch starts
    t.advance(2 * min);
    await t.n.tick();
    expect(t.delivered()).toEqual([
      { outbox_id: id, channel: "device" },
      { outbox_id: id, channel: "push" },
    ]);
  });

  it("an ack anywhere stops delivery", async () => {
    const t = setup();
    const id = t.item("Paper scout ready");
    await t.n.tick();
    t.ack(id);
    t.advance(3 * min);
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]);
  });

  it("low items wait in the bubble", async () => {
    const t = setup();
    t.item("Paper scout failed", "low");
    await t.n.tick();
    t.advance(10 * min);
    await t.n.tick();
    t.active();
    await t.n.tick();
    expect(t.delivered()).toEqual([]);
  });
});

describe("quiet hours and focus", () => {
  it("holds pushes overnight and sends them as one at 08:00 London", async () => {
    const t = setup("2026-12-23T23:30:00Z");
    t.item("Paper scout ready");
    await t.n.tick();
    t.set("2026-12-24T07:59:00Z");
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]);
    t.set("2026-12-24T08:00:00Z");
    await t.n.tick(); // batch window opens
    t.set("2026-12-24T08:02:00Z");
    await t.n.tick();
    expect(t.pusher.sent).toHaveLength(1);
  });

  it("urgent gets through quiet hours at once", async () => {
    const t = setup("2026-12-24T02:00:00Z");
    t.item("Server disk full", "urgent");
    await t.n.tick();
    expect(t.pusher.sent).toEqual([{ title: "somewhere-afar", message: "Server disk full", urgent: true }]);
  });

  it("still toasts on a laptop you're using during quiet hours", async () => {
    const t = setup("2026-12-23T23:30:00Z");
    t.active();
    t.item("Paper scout ready");
    await t.n.tick();
    expect(t.delivered()).toMatchObject([{ channel: "device" }]);
  });

  it("focus holds everything but urgent, then delivers when it ends", async () => {
    const t = setup();
    t.active();
    t.client("user.focus_started", { minutes: 50 });
    t.item("Paper scout ready");
    const u = t.item("Server disk full", "urgent");
    await t.n.tick();
    expect(t.delivered()).toEqual([{ outbox_id: u, channel: "device" }]);
    t.advance(20 * min);
    t.active();
    t.client("user.focus_ended", {});
    await t.n.tick();
    expect(t.delivered().map((d) => d.channel)).toEqual(["device", "device", "push"]); // held item toasted, urgent escalated (10 min unacked)
  });

  it("focus expires on its own", async () => {
    const t = setup();
    t.active();
    t.client("user.focus_started", { minutes: 1 });
    t.item("Paper scout ready");
    await t.n.tick();
    expect(t.delivered()).toEqual([]);
    t.advance(2 * min);
    await t.n.tick();
    expect(t.delivered()).toMatchObject([{ channel: "device" }]);
  });
});

describe("urgent, snooze, failures", () => {
  it("urgent toasted but unacked is pushed after 10 min, then repeated once after 30", async () => {
    const t = setup();
    t.active();
    t.item("Server disk full", "urgent");
    await t.n.tick();
    t.advance(9 * min);
    t.active();
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]);
    t.advance(1 * min);
    await t.n.tick();
    expect(t.pusher.sent).toHaveLength(1);
    t.advance(30 * min);
    await t.n.tick();
    t.advance(30 * min);
    await t.n.tick();
    expect(t.pusher.sent).toHaveLength(2);
  });

  it("a snoozed item is delivered again when the snooze ends", async () => {
    const t = setup();
    t.active();
    const id = t.item("Stretch");
    await t.n.tick();
    t.client("outbox.snoozed", { outbox_id: id, until: new Date(Date.parse("2026-12-23T12:30:00Z")).toISOString() });
    t.advance(10 * min);
    t.active();
    await t.n.tick();
    expect(t.delivered()).toHaveLength(1);
    t.set("2026-12-23T12:30:00Z");
    t.active();
    await t.n.tick();
    expect(t.delivered()).toEqual([
      { outbox_id: id, channel: "device" },
      { outbox_id: id, channel: "device" },
    ]);
  });

  it("retries a failed push a minute later and records it only once sent", async () => {
    const t = setup();
    t.pusher.failNext = 1;
    t.item("Server disk full", "urgent");
    await t.n.tick();
    expect(t.delivered()).toEqual([]);
    t.advance(30_000);
    await t.n.tick();
    expect(t.pusher.sent).toEqual([]);
    t.advance(31_000);
    await t.n.tick();
    expect(t.pusher.sent).toHaveLength(1);
    expect(t.delivered()).toMatchObject([{ channel: "push" }]);
  });

  it("with push off, toasts still work and nothing is recorded as pushed", async () => {
    const store = new Store(openDb(":memory:"));
    const n = new Notifier(store, null, cfg);
    store.emit("outbox.created", { outbox_id: "x", kind: "info", title: "Hi", priority: "urgent" });
    await n.tick();
    expect(store.eventsAfter(0).events.map((e) => e.type)).toEqual(["outbox.created"]);
    expect(n.status()).toMatchObject({ present: false, push: "off" });
  });
});

describe("helpers", () => {
  it("quiet hours wrap midnight and follow UK summer time", () => {
    expect(inQuietHours(new Date("2026-12-23T23:00:00Z"), "Europe/London", "23:00", "08:00")).toBe(true);
    expect(inQuietHours(new Date("2026-12-24T08:00:00Z"), "Europe/London", "23:00", "08:00")).toBe(false);
    expect(inQuietHours(new Date("2027-07-01T22:30:00Z"), "Europe/London", "23:00", "08:00")).toBe(true); // 23:30 BST
    expect(inQuietHours(new Date("2026-12-23T13:00:00Z"), "Europe/London", "12:00", "14:00")).toBe(true);
  });

  it("parses NOTIFY_QUIET strictly", () => {
    expect(parseQuiet("23:00-08:00")).toEqual({ start: "23:00", end: "08:00" });
    expect(parseQuiet("off")).toBeNull();
    expect(() => parseQuiet("11pm-8am")).toThrow(/NOTIFY_QUIET/);
  });
});
