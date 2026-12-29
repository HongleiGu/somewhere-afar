import { randomUUID } from "node:crypto";
import { Cron } from "croner";
import type { Digest, JobInfo, JobRunStatus } from "@afar/protocol";
import { tx } from "./db.ts";
import { parseDigest } from "./digest.ts";
import type { Brain, HermesEvent, HermesRun } from "./hermes.ts";
import type { Schedule } from "./schedules.ts";
import type { Store } from "./store.ts";

type Row = Record<string, unknown>;
type Trigger = "scheduled" | "catch_up" | "manual" | "retry";
type JobRun = {
  job_run_id: string;
  schedule: string;
  kind: string;
  slot_at: string;
  trigger: Trigger;
  status: JobRunStatus;
  attempt: number;
  hermes_run_id: string | null;
};

export type SchedulerOptions = {
  now?: () => Date;
  retryDelayMs?: number; // after a failed first attempt
  maxProgressEvents?: number; // per run, to keep the log small
  log?: (msg: string, extra?: object) => void;
};

const ON_TIME_MS = 2 * 60_000; // a slot fired within 2 min counts as "scheduled", later as "catch_up"
const MAX_ATTEMPTS = 2;

/**
 * Fires schedules exactly once per slot, catches up after downtime within each
 * schedule's grace window, runs the work on the brain (Hermes), and turns the
 * results into hub events, digests and outbox items. All state is in SQLite, so
 * a restart picks up where it left off; `tick()` is safe to call any time.
 */
export class Scheduler {
  private crons = new Map<string, Cron>();
  private inflight = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;
  private now: () => Date;
  private retryDelayMs: number;
  private maxProgress: number;
  private log: (msg: string, extra?: object) => void;

  constructor(
    private store: Store,
    private brain: Brain | null,
    readonly schedules: Schedule[],
    opts: SchedulerOptions = {},
  ) {
    this.now = opts.now ?? (() => new Date());
    this.retryDelayMs = opts.retryDelayMs ?? 5 * 60_000;
    this.maxProgress = opts.maxProgressEvents ?? 50;
    this.log = opts.log ?? (() => {});
    for (const s of schedules) this.crons.set(s.name, new Cron(s.cron, { timezone: s.timezone, paused: true }));
  }

  /** Recover interrupted runs, tick now, then every `everyMs`. */
  async start(everyMs = 30_000) {
    await this.recover();
    await this.tick();
    this.timer = setInterval(() => void this.tick().catch((e) => this.log("tick failed", { e: String(e) })), everyMs);
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    await this.idle();
  }

  /** Wait for all in-flight runs (tests, shutdown). */
  async idle() {
    while (this.inflight.size) await Promise.allSettled([...this.inflight.values()]);
  }

  async tick() {
    const now = this.now();
    for (const s of this.schedules) {
      if (!s.enabled) continue;
      // previousRuns is strictly-before, so look from 1 ms ahead to include a slot at exactly `now`.
      const slot = this.crons.get(s.name)!.previousRuns(1, new Date(now.getTime() + 1))[0];
      if (!slot) continue;
      const slotAt = slot.toISOString();
      if (this.findRun(s.name, slotAt, 1)) continue; // already handled this slot
      const late = now.getTime() - slot.getTime();
      if (late > s.graceMinutes * 60_000) {
        this.insertRun(s, slotAt, "scheduled", 1, "missed");
        this.log("slot missed", { schedule: s.name, slotAt });
        continue;
      }
      this.launch(this.insertRun(s, slotAt, late <= ON_TIME_MS ? "scheduled" : "catch_up", 1, "pending"));
    }
    // Retries that are due.
    const due = this.store.db
      .prepare(
        `SELECT * FROM job_runs r WHERE status = 'failed' AND retry_at IS NOT NULL AND retry_at <= ?
           AND attempt < ? AND NOT EXISTS (SELECT 1 FROM job_runs n
             WHERE n.schedule = r.schedule AND n.slot_at = r.slot_at AND n.attempt = r.attempt + 1)`,
      )
      .all(now.toISOString(), MAX_ATTEMPTS) as Row[];
    for (const r of due) {
      const s = this.schedule(String(r.schedule));
      if (s) this.launch(this.insertRun(s, String(r.slot_at), "retry", Number(r.attempt) + 1, "pending"));
    }
  }

  /** Start a schedule now, outside its cron (the "run now" button). */
  runNow(name: string): string {
    const s = this.schedule(name);
    if (!s) throw new Error(`unknown schedule ${name}`);
    const run = this.insertRun(s, this.now().toISOString(), "manual", 1, "pending");
    this.launch(run);
    return run.job_run_id;
  }

  /** After a restart: finish or fail whatever was running when the hub stopped. */
  async recover() {
    const rows = this.store.db
      .prepare("SELECT * FROM job_runs WHERE status IN ('pending', 'running')")
      .all() as Row[];
    for (const r of rows.map(toRun)) {
      if (this.inflight.has(r.job_run_id)) continue;
      if (!r.hermes_run_id || !this.brain) {
        this.fail(r, "hub restarted before the run started");
        continue;
      }
      const brain = this.brain;
      const hermesId = r.hermes_run_id;
      this.track(r.job_run_id, (async () => {
        const run = await brain.getRun(hermesId).catch(() => null);
        if (run && isTerminal(run.status)) return this.finish(r, run);
        if (!run) return this.fail(r, "run unknown to Hermes after restart");
        await this.follow(r, hermesId);
      })());
    }
  }

  jobs(): JobInfo[] {
    const now = this.now();
    return this.schedules.map((s) => {
      const last = this.store.db
        .prepare("SELECT * FROM job_runs WHERE schedule = ? ORDER BY slot_at DESC, attempt DESC LIMIT 1")
        .get(s.name) as Row | undefined;
      return {
        name: s.name,
        kind: s.kind,
        title: s.title,
        cron: s.cron,
        timezone: s.timezone,
        enabled: s.enabled,
        next_at: s.enabled ? (this.crons.get(s.name)!.nextRun(now)?.toISOString() ?? null) : null,
        last_run: last
          ? {
              job_run_id: String(last.job_run_id),
              slot_at: String(last.slot_at),
              trigger: String(last.trigger),
              status: last.status as JobRunStatus,
              started_at: (last.started_at as string | null) ?? null,
              finished_at: (last.finished_at as string | null) ?? null,
              error: (last.error as string | null) ?? null,
            }
          : null,
      };
    });
  }

  digests(limit = 30): Digest[] {
    return (this.store.db
      .prepare("SELECT digest_id, kind, date, title, created_at FROM digests ORDER BY created_at DESC LIMIT ?")
      .all(limit) as Digest[]).map((d) => ({ ...d }));
  }

  digest(id: string): Digest | null {
    const d = this.store.db.prepare("SELECT * FROM digests WHERE digest_id = ?").get(id) as Row | undefined;
    if (!d) return null;
    const { job_run_id: _omit, ...rest } = d;
    return rest as Digest;
  }

  // ------------------------------------------------------------ running

  private launch(run: JobRun) {
    this.track(run.job_run_id, this.execute(run));
  }

  private track(id: string, p: Promise<void>) {
    const wrapped = p
      .catch((e) => this.log("run crashed", { id, e: String(e) }))
      .finally(() => this.inflight.delete(id));
    this.inflight.set(id, wrapped);
  }

  private async execute(run: JobRun) {
    const s = this.schedule(run.schedule)!;
    this.setRun(run.job_run_id, { status: "running", started_at: this.now().toISOString() });
    this.store.emit("job.started", { job_id: run.job_run_id, kind: s.kind, title: s.title });
    if (!this.brain) return this.fail(run, "no brain configured (set HERMES_API_KEY)");
    let hermesId: string;
    try {
      // The job_run_id doubles as Hermes's idempotency key, so a retried POST can't start two runs.
      hermesId = await this.brain.startRun(withClock(s.input, new Date(run.slot_at), this.now(), s.timezone), {
        idempotencyKey: run.job_run_id,
      });
    } catch (e) {
      return this.fail(run, `could not start: ${String(e)}`);
    }
    this.setRun(run.job_run_id, { hermes_run_id: hermesId });
    await this.follow({ ...run, hermes_run_id: hermesId }, hermesId);
  }

  private async follow(run: JobRun, hermesId: string) {
    const brain = this.brain!;
    let progress = 0;
    try {
      await brain.followRun(hermesId, (e: HermesEvent) => {
        if (e.event === "tool.started" && progress < this.maxProgress) {
          progress++;
          const preview = typeof e.preview === "string" ? e.preview.slice(0, 300) : undefined;
          this.store.emit("job.progress", {
            job_id: run.job_run_id,
            tool: String(e.tool ?? "tool").slice(0, 100),
            ...(preview && { preview }),
          });
        }
      });
    } catch (e) {
      this.log("event stream broke; reading final state", { id: run.job_run_id, e: String(e) });
    }
    const final = await brain.getRun(hermesId).catch(() => null);
    if (!final) return this.fail(run, "lost the run: Hermes returned no final state");
    if (!isTerminal(final.status)) return this.fail(run, `run ended in state ${final.status}`);
    this.finish(run, final);
  }

  private finish(run: JobRun, result: HermesRun) {
    if (result.status !== "completed") return this.fail(run, result.error ?? `run ${result.status}`);
    const s = this.schedule(run.schedule)!;
    const output = (result.output ?? "").trim();
    const at = this.now().toISOString();
    const usage = result.usage ? JSON.stringify(result.usage) : null;

    if (!output || output === "[SILENT]") {
      this.setRun(run.job_run_id, { status: "silent", finished_at: at, output, usage });
      this.store.emit("job.finished", { job_id: run.job_run_id, status: "completed", summary: "Nothing new today." });
      return;
    }
    this.setRun(run.job_run_id, { status: "completed", finished_at: at, output, usage });
    if (!s.makesDigest) {
      this.store.emit("job.finished", { job_id: run.job_run_id, status: "completed", summary: output.slice(0, 2000) });
      return;
    }
    const date = localDate(new Date(run.slot_at), s.timezone);
    const title = output.match(/^#\s+(.+)$/m)?.[1]?.trim().slice(0, 200) ?? `${s.title} — ${date}`;
    const digestId = randomUUID();
    this.store.db
      .prepare("INSERT INTO digests (digest_id, kind, date, title, body_md, job_run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(digestId, s.kind, date, title, output, run.job_run_id, at);
    this.store.emit("digest.ready", { digest_id: digestId, date, title });
    if (s.kind === "paper_scout") this.emitIdeas(digestId, output);
    this.store.emit("outbox.created", {
      outbox_id: randomUUID(),
      kind: "digest",
      title: `${s.title} ready`,
      body: title,
      priority: "normal",
      ref: `digest:${digestId}`,
    });
    this.store.emit("job.finished", { job_id: run.job_run_id, status: "completed", summary: title });
  }

  /** Directions become ideas. A parse problem never fails the run: the digest is already stored. */
  private emitIdeas(digestId: string, output: string) {
    try {
      const { directions } = parseDigest(output);
      for (const d of directions) {
        this.store.emit("idea.created", {
          idea_id: randomUUID(),
          digest_id: digestId,
          ...d,
          title: d.title.slice(0, 1000),
          ...(d.feasibility_note && { feasibility_note: d.feasibility_note.slice(0, 1000) }),
          ...(d.novelty_note && { novelty_note: d.novelty_note.slice(0, 2000) }),
        });
      }
      if (!directions.length) this.log("digest had no parsable directions", { digestId });
    } catch (e) {
      this.log("could not extract ideas", { digestId, e: String(e) });
    }
  }

  private fail(run: JobRun, error: string) {
    const s = this.schedule(run.schedule);
    const final = run.attempt >= MAX_ATTEMPTS || run.trigger === "manual";
    const at = this.now();
    this.setRun(run.job_run_id, {
      status: "failed",
      finished_at: at.toISOString(),
      error: error.slice(0, 2000),
      retry_at: final ? null : new Date(at.getTime() + this.retryDelayMs).toISOString(),
    });
    this.log("run failed", { id: run.job_run_id, error, final });
    this.store.emit("job.finished", { job_id: run.job_run_id, status: "failed", summary: error.slice(0, 2000) });
    if (final) {
      this.store.emit("outbox.created", {
        outbox_id: randomUUID(),
        kind: "job",
        title: `${s?.title ?? run.schedule} failed`,
        body: error.slice(0, 4000),
        priority: "low",
        ref: `job:${run.job_run_id}`,
      });
    }
  }

  // ------------------------------------------------------------ rows

  private schedule(name: string) {
    return this.schedules.find((s) => s.name === name);
  }

  private findRun(schedule: string, slotAt: string, attempt: number) {
    return this.store.db
      .prepare("SELECT job_run_id FROM job_runs WHERE schedule = ? AND slot_at = ? AND attempt = ?")
      .get(schedule, slotAt, attempt);
  }

  private insertRun(s: Schedule, slotAt: string, trigger: Trigger, attempt: number, status: JobRunStatus): JobRun {
    const run: JobRun = {
      job_run_id: randomUUID(), schedule: s.name, kind: s.kind, slot_at: slotAt, trigger, status, attempt,
      hermes_run_id: null,
    };
    tx(this.store.db, () =>
      this.store.db
        .prepare(
          `INSERT INTO job_runs (job_run_id, schedule, kind, slot_at, trigger, status, attempt, finished_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(run.job_run_id, s.name, s.kind, slotAt, trigger, status, attempt,
          status === "missed" ? this.now().toISOString() : null),
    );
    return run;
  }

  private setRun(id: string, fields: Record<string, string | number | null>) {
    const cols = Object.keys(fields);
    this.store.db
      .prepare(`UPDATE job_runs SET ${cols.map((c) => `${c} = ?`).join(", ")} WHERE job_run_id = ?`)
      .run(...cols.map((c) => fields[c] ?? null), id);
  }
}

function toRun(r: Row): JobRun {
  return {
    job_run_id: String(r.job_run_id),
    schedule: String(r.schedule),
    kind: String(r.kind),
    slot_at: String(r.slot_at),
    trigger: r.trigger as Trigger,
    status: r.status as JobRunStatus,
    attempt: Number(r.attempt),
    hermes_run_id: (r.hermes_run_id as string | null) ?? null,
  };
}

function isTerminal(status: string) {
  return ["completed", "failed", "cancelled", "interrupted", "error"].includes(status);
}

/** YYYY-MM-DD of `d` in `timeZone`. */
/** The run's own times, in the user's zone: Hermes's clock is the server's, which may be another zone. */
export function withClock(input: string, slot: Date, now: Date, timeZone: string) {
  const fmt = (d: Date) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-GB", {
        timeZone, weekday: "long", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
      }).formatToParts(d).map((x) => [x.type, x.value]),
    );
    return `${p.weekday} ${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  };
  return `${input}\n\nScheduled for ${fmt(slot)}; it is now ${fmt(now)} (${timeZone}). Use these, not the server clock.`;
}

export function localDate(d: Date, timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
