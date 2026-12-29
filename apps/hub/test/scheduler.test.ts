import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import type { Brain, HermesEvent, HermesRun } from "../src/hermes.ts";
import { Scheduler } from "../src/scheduler.ts";
import type { Schedule } from "../src/schedules.ts";
import { Store } from "../src/store.ts";

const DIGEST = "# Paper scout — 2026-12-23\n\n## Papers\n1. **Something** — 2612.00001";

/** Scripted stand-in for Hermes. Each startRun takes the next script. */
class FakeBrain implements Brain {
  scripts: Array<{ startError?: string; events?: HermesEvent[]; final?: Partial<HermesRun> | null }> = [];
  runs = new Map<string, HermesRun>();
  started: Array<{ input: string; key?: string }> = [];
  private n = 0;

  async startRun(input: string, opts: { idempotencyKey?: string } = {}) {
    const script = this.scripts.shift() ?? {};
    this.started.push({ input, key: opts.idempotencyKey });
    if (script.startError) throw new Error(script.startError);
    const id = `run_${++this.n}`;
    this.runs.set(id, { run_id: id, status: "completed", output: DIGEST, ...(script.final ?? {}) } as HermesRun);
    if (script.final === null) this.runs.delete(id);
    this.events.set(id, script.events ?? [{ event: "tool.started", tool: "terminal", preview: "fetch" }]);
    return id;
  }
  events = new Map<string, HermesEvent[]>();
  async followRun(id: string, onEvent: (e: HermesEvent) => void) {
    for (const e of this.events.get(id) ?? []) onEvent(e);
  }
  async getRun(id: string) {
    return this.runs.get(id) ?? null;
  }
}

const scout: Schedule = {
  name: "paper_scout", kind: "paper_scout", title: "Paper scout", cron: "30 7 * * *",
  timezone: "Europe/London", enabled: true, graceMinutes: 360, input: "Run the paper-scout skill.", makesDigest: true,
};

function setup(at: string, schedules: Schedule[] = [scout]) {
  const store = new Store(openDb(":memory:"));
  const brain = new FakeBrain();
  let now = new Date(at);
  const sched = new Scheduler(store, brain, schedules, { now: () => now, retryDelayMs: 5 * 60_000 });
  const types = () => store.eventsAfter(0, 1000).events.map((e) => e.type);
  const runs = () =>
    store.db.prepare("SELECT trigger, status, attempt, slot_at, error FROM job_runs ORDER BY slot_at, attempt").all() as Array<
      Record<string, unknown>
    >;
  return { store, brain, sched, types, runs, set: (t: string) => (now = new Date(t)) };
}

describe("firing", () => {
  it("fires once per slot and turns the output into a digest + outbox item", async () => {
    const t = setup("2026-12-23T07:30:20Z");
    await t.sched.tick();
    await t.sched.idle();
    await t.sched.tick(); // same slot again: no second run
    await t.sched.idle();

    expect(t.runs()).toMatchObject([{ trigger: "scheduled", status: "completed", attempt: 1 }]);
    expect(t.types()).toEqual(["job.started", "job.progress", "digest.ready", "outbox.created", "job.finished"]);
    const [digest] = t.sched.digests();
    expect(digest).toMatchObject({ kind: "paper_scout", date: "2026-12-23", title: "Paper scout — 2026-12-23" });
    expect(t.sched.digest(digest!.digest_id)?.body_md).toBe(DIGEST);
    expect(t.store.snapshot().outbox[0]).toMatchObject({ kind: "digest", ref: `digest:${digest!.digest_id}` });
    // job_run_id is Hermes's idempotency key
    expect(t.brain.started[0]!.key).toBeTruthy();
    expect(t.brain.started[0]!.input).toMatch(/^Run the paper-scout skill\.\n\nScheduled for Wednesday 2026-12-23 07:30; it is now Wednesday 2026-12-23 07:30 \(Europe\/London\)\./);
  });

  it("catches up after downtime within grace, and marks older slots missed", async () => {
    const t = setup("2026-12-23T10:00:00Z"); // 2.5 h late
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs()).toMatchObject([{ trigger: "catch_up", status: "completed" }]);

    const late = setup("2026-12-23T14:00:00Z"); // 6.5 h late, grace is 6 h
    await late.sched.tick();
    expect(late.runs()).toMatchObject([{ status: "missed" }]);
    expect(late.brain.started).toHaveLength(0);
    expect(late.types()).toEqual([]);
  });

  it("follows UK summer time (07:30 BST = 06:30 UTC)", async () => {
    const t = setup("2027-07-01T06:31:00Z");
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs()).toMatchObject([{ slot_at: "2027-07-01T06:30:00.000Z", trigger: "scheduled" }]);
    expect(t.sched.jobs()[0]!.next_at).toBe("2027-07-02T06:30:00.000Z");
  });

  it("treats [SILENT] as nothing to announce", async () => {
    const t = setup("2026-12-23T07:31:00Z");
    t.brain.scripts.push({ final: { output: "[SILENT]" } });
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs()).toMatchObject([{ status: "silent" }]);
    expect(t.types()).toEqual(["job.started", "job.progress", "job.finished"]);
    expect(t.sched.digests()).toEqual([]);
  });

  it("skips disabled schedules", async () => {
    const t = setup("2026-12-23T07:31:00Z", [{ ...scout, enabled: false }]);
    await t.sched.tick();
    expect(t.runs()).toEqual([]);
    expect(t.sched.jobs()[0]!.next_at).toBeNull();
  });
});

describe("failures", () => {
  it("retries once after the delay, then notifies", async () => {
    const t = setup("2026-12-23T07:30:00Z");
    t.brain.scripts.push({ startError: "connection refused" }, { startError: "connection refused" });
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs()).toMatchObject([{ status: "failed", attempt: 1 }]);
    expect(t.store.snapshot().outbox).toEqual([]); // no notice yet: a retry is coming

    t.set("2026-12-23T07:33:00Z");
    await t.sched.tick();
    expect(t.runs()).toHaveLength(1); // retry not due yet

    t.set("2026-12-23T07:36:00Z");
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs()).toMatchObject([
      { status: "failed", attempt: 1 },
      { status: "failed", attempt: 2, trigger: "retry" },
    ]);
    const notice = t.store.snapshot().outbox;
    expect(notice).toMatchObject([{ kind: "job", priority: "low", title: "Paper scout failed" }]);

    t.set("2026-12-23T08:00:00Z");
    await t.sched.tick();
    expect(t.runs()).toHaveLength(2); // no third attempt
  });

  it("a retry that succeeds produces the digest", async () => {
    const t = setup("2026-12-23T07:30:00Z");
    t.brain.scripts.push({ final: { status: "failed", error: "model timeout" } });
    await t.sched.tick();
    await t.sched.idle();
    t.set("2026-12-23T07:40:00Z");
    await t.sched.tick();
    await t.sched.idle();
    expect(t.runs().map((r) => r.status)).toEqual(["failed", "completed"]);
    expect(t.sched.digests()).toHaveLength(1);
  });

  it("fails cleanly without a brain", async () => {
    const store = new Store(openDb(":memory:"));
    const sched = new Scheduler(store, null, [scout], { now: () => new Date("2026-12-23T07:30:00Z") });
    await sched.tick();
    await sched.idle();
    const row = store.db.prepare("SELECT status, error FROM job_runs").get() as Record<string, string>;
    expect(row.status).toBe("failed");
    expect(row.error).toMatch(/HERMES_API_KEY/);
  });
});

describe("restart recovery", () => {
  it("finishes a run Hermes completed while the hub was down, fails one that never started", async () => {
    const t = setup("2026-12-23T07:45:00Z");
    t.store.db.exec(`
      INSERT INTO job_runs (job_run_id, schedule, kind, slot_at, trigger, status, attempt, hermes_run_id)
      VALUES ('j1', 'paper_scout', 'paper_scout', '2026-12-23T07:30:00.000Z', 'scheduled', 'running', 1, 'run_x'),
             ('j2', 'paper_scout', 'paper_scout', '2026-12-22T07:30:00.000Z', 'scheduled', 'pending', 1, NULL);`);
    t.brain.runs.set("run_x", { run_id: "run_x", status: "completed", output: DIGEST });
    await t.sched.recover();
    await t.sched.idle();
    const rows = t.store.db.prepare("SELECT job_run_id, status, error FROM job_runs ORDER BY job_run_id").all();
    expect(rows).toMatchObject([
      { job_run_id: "j1", status: "completed" },
      { job_run_id: "j2", status: "failed", error: "hub restarted before the run started" },
    ]);
    expect(t.sched.digests()).toHaveLength(1);
    // the recovered slot is not fired again
    await t.sched.tick();
    await t.sched.idle();
    expect(t.brain.started).toHaveLength(0);
  });
});

describe("manual runs", () => {
  it("runNow starts immediately and does not retry on failure", async () => {
    const t = setup("2026-12-23T12:00:00Z", [{ ...scout, enabled: false }]);
    t.brain.scripts.push({ startError: "boom" });
    t.sched.runNow("paper_scout");
    await t.sched.idle();
    expect(t.runs()).toMatchObject([{ trigger: "manual", status: "failed" }]);
    expect(t.store.snapshot().outbox).toHaveLength(1);
    expect(() => t.sched.runNow("nope")).toThrow(/unknown schedule/);
  });
});
