import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { parseDigest } from "../src/digest.ts";
import type { Brain, HermesRun } from "../src/hermes.ts";
import { Scheduler } from "../src/scheduler.ts";
import type { Schedule } from "../src/schedules.ts";
import { Store } from "../src/store.ts";

const REAL = readFileSync(new URL("./fixtures/paper-scout-2026-12-23.md", import.meta.url), "utf8");

describe("parseDigest", () => {
  it("reads papers and directions from a real paper-scout digest", () => {
    const { papers, directions } = parseDigest(REAL);
    expect(papers.map((p) => p.arxiv_id)).toEqual(["2612.36181", "2612.37545", "2612.35514", "2612.36078", "2612.37697"]);
    expect(papers[0]).toMatchObject({ n: 1, topic: "rag" });
    expect(directions).toHaveLength(3);
    expect(directions[0]).toMatchObject({
      title: "Redundancy-aware reranking: rank passages by their marginal effect on the reader's answer odds, not similarity.",
      builds_on: [{ arxiv_id: "2612.36181" }],
      feasibility: "high",
      feasibility_note: "reuse the NQ/TriviaQA protocol and a small open reader; no training required.",
      novelty: "partly",
    });
    expect(directions[1]).toMatchObject({
      builds_on: [{ arxiv_id: "2612.36181" }, { arxiv_id: "2612.36078" }],
      feasibility: "medium",
      novelty: "none_found",
    });
    expect(directions[2]!.novelty_note).toMatch(/^partly done by "Second-Order Problem Solving/);
  });

  it("skips what doesn't match instead of guessing", () => {
    expect(parseDigest("[SILENT]")).toEqual({ papers: [], directions: [] });
    const odd = parseDigest("# x\n\n## Directions\n1. **Try a thing**\n   Feasibility: probably fine\n   Builds on: 7\n");
    expect(odd.directions).toEqual([
      { title: "Try a thing", builds_on: [], feasibility: "unknown", novelty: "unknown" },
    ]);
  });
});

class OneShotBrain implements Brain {
  constructor(private output: string) {}
  async startRun() {
    return "run_1";
  }
  async followRun() {}
  async getRun(): Promise<HermesRun> {
    return { run_id: "run_1", status: "completed", output: this.output } as HermesRun;
  }
}

const scout: Schedule = {
  name: "paper_scout", kind: "paper_scout", title: "Paper scout", cron: "30 7 * * *",
  timezone: "Europe/London", enabled: true, graceMinutes: 360, input: "x", makesDigest: true,
};

describe("ideas from the scheduler", () => {
  it("each direction becomes an idea the user can triage from any device", async () => {
    const store = new Store(openDb(":memory:"));
    const sched = new Scheduler(store, new OneShotBrain(REAL), [scout], { now: () => new Date("2026-12-23T07:30:05Z") });
    await sched.tick();
    await sched.idle();

    const types = store.eventsAfter(0, 1000).events.map((e) => e.type);
    expect(types.filter((t) => t === "idea.created")).toHaveLength(3);
    expect(types.indexOf("idea.created")).toBeLessThan(types.indexOf("outbox.created"));

    const ideas = store.ideas();
    expect(ideas).toHaveLength(3);
    expect(ideas.every((i) => i.status === "new" && i.date === "2026-12-23")).toBe(true);

    const id = ideas.find((i) => i.novelty === "none_found")!.idea_id;
    const r = store.appendClient("phone", [
      { id: randomUUID(), type: "idea.updated", payload: { idea_id: id, fields: { status: "starred", notes: "try on NQ" } }, created_at: new Date().toISOString() },
    ]);
    expect(r.results[0]!.status).toBe("accepted");
    expect(store.ideas({ status: ["starred"] })).toMatchObject([{ idea_id: id, notes: "try on NQ" }]);
    expect(store.ideas({ status: ["new"] })).toHaveLength(2);

    const bad = store.appendClient("phone", [
      { id: randomUUID(), type: "idea.updated", payload: { idea_id: id, fields: { status: "maybe" } }, created_at: new Date().toISOString() },
    ]);
    expect(bad.results[0]!.status).toBe("rejected");
  });
});
