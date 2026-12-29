import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { Store } from "../src/store.ts";
import { commandSender, toWeChat, WeChatForwarder } from "../src/wechat.ts";

const min = 60_000;
const BODY = `# Paper scout — 2026-12-26

## Papers
1. **Verifiable memory** — 2612.01234 · agents
   Highlight: memory you can check.
   https://arxiv.org/abs/2612.01234`;

function setup(at = "2026-12-26T07:31:00Z") {
  let now = new Date(at);
  const clock = () => now;
  const store = new Store(openDb(":memory:"), clock);
  const sent: string[] = [];
  let failNext = 0;
  let held = false;
  const w = new WeChatForwarder(
    store,
    async (text) => {
      if (failNext > 0) {
        failNext--;
        throw new Error("iLink sendmessage session not ready");
      }
      sent.push(text);
    },
    { hold: () => held, appUrl: "https://afar.example.ts.net/", now: clock, retryDelayMs: 10 * min, maxAttempts: 3 },
  );
  const t = {
    store, w, sent, clock,
    fail: (n: number) => (failNext = n),
    hold: (v: boolean) => (held = v),
    advance: (ms: number) => (now = new Date(now.getTime() + ms)),
    digest: (body = BODY) => {
      const digest_id = randomUUID();
      store.db
        .prepare("INSERT INTO digests (digest_id, kind, date, title, body_md, job_run_id, created_at) VALUES (?, 'paper_scout', '2026-12-26', 'Paper scout — 2026-12-26', ?, 'run', ?)")
        .run(digest_id, body, now.toISOString());
      const outbox_id = randomUUID();
      store.emit("outbox.created", { outbox_id, kind: "digest", title: "Paper scout ready", body: "Paper scout — 2026-12-26", priority: "normal", ref: `digest:${digest_id}` });
      return { digest_id, outbox_id };
    },
    wechatAt: (outbox_id: string) =>
      (store.db.prepare("SELECT wechat_at FROM outbox WHERE outbox_id = ?").get(outbox_id) as { wechat_at: string | null }).wechat_at,
    notes: () => store.db.prepare("SELECT title FROM outbox WHERE kind = 'info'").all() as Array<{ title: string }>,
  };
  return t;
}

describe("WeChatForwarder", () => {
  it("sends each digest once, in full, with a link back to the app", async () => {
    const t = setup();
    const d = t.digest();
    t.store.emit("outbox.created", { outbox_id: randomUUID(), kind: "reminder", title: "Not a digest", priority: "normal" });
    await t.w.tick();
    await t.w.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toContain("Paper scout — 2026-12-26");
    expect(t.sent[0]).toContain("Highlight: memory you can check.");
    expect(t.sent[0]).toContain(`In the app: https://afar.example.ts.net/#/digests/${d.digest_id}`);
    expect(t.wechatAt(d.outbox_id)).not.toBeNull();
    // The devices' view of the notice is untouched: it still waits to be read in the app.
    const o = t.store.snapshot().outbox.find((x) => x.outbox_id === d.outbox_id)!;
    expect([o.acked_at, o.pushed_at, o.notified_at]).toEqual([null, null, null]);
  });

  it("waits while held (quiet hours, focus), then sends", async () => {
    const t = setup();
    t.hold(true);
    t.digest();
    await t.w.tick();
    expect(t.sent).toHaveLength(0);
    t.hold(false);
    await t.w.tick();
    expect(t.sent).toHaveLength(1);
  });

  it("retries after a delay, then gives up with one quiet note", async () => {
    const t = setup();
    t.fail(99);
    const d = t.digest();
    await t.w.tick();
    await t.w.tick(); // too soon to retry
    t.advance(10 * min);
    await t.w.tick();
    t.advance(10 * min);
    await t.w.tick(); // third failure: gives up
    t.advance(10 * min);
    await t.w.tick();
    expect(t.sent).toHaveLength(0);
    expect(t.wechatAt(d.outbox_id)).toBeNull();
    expect(t.notes()).toEqual([{ title: "WeChat didn't take the digest" }]);
    const note = t.store.snapshot().outbox.find((x) => x.kind === "info")!;
    expect(note.priority).toBe("low"); // the pet's bubble only, no push
  });

  it("leaves no second note while the first still waits, also after a restart; one again once it's read", async () => {
    const t = setup();
    const failAll = async (w: WeChatForwarder) => {
      for (let i = 0; i < 3; i++) {
        await w.tick();
        t.advance(10 * min);
      }
    };
    t.fail(99);
    t.digest();
    await failAll(t.w);
    // A restart: a new forwarder, with fresh retry counts, fails the same digest again.
    const again = new WeChatForwarder(t.store, async () => { throw new Error("session not ready"); }, {
      hold: () => false, now: t.clock, retryDelayMs: 10 * min, maxAttempts: 3,
    });
    await failAll(again);
    expect(t.notes()).toHaveLength(1);

    const note = t.store.snapshot().outbox.find((x) => x.kind === "info")!;
    t.store.appendClient("laptop", [{ id: randomUUID(), type: "outbox.acked", payload: { outbox_id: note.outbox_id }, created_at: new Date().toISOString() }]);
    t.digest();
    await failAll(t.w);
    expect(t.notes()).toHaveLength(2);
  });

  it("copies only the kinds it is given: the paper scout by default", async () => {
    const t = setup();
    const plan = randomUUID();
    t.store.db
      .prepare("INSERT INTO digests (digest_id, kind, date, title, body_md, job_run_id, created_at) VALUES (?, 'day_plan', '2026-12-26', 'Tomorrow', '# Tomorrow', 'run', ?)")
      .run(plan, t.clock().toISOString());
    t.store.emit("outbox.created", { outbox_id: randomUUID(), kind: "digest", title: "Evening plan ready", priority: "normal", ref: `digest:${plan}` });
    t.digest();
    await t.w.tick();
    expect(t.sent.map((s) => s.split("\n")[0])).toEqual(["Paper scout — 2026-12-26"]);

    const sent: string[] = [];
    const all = new WeChatForwarder(t.store, async (s) => void sent.push(s), { hold: () => false, now: t.clock, kinds: ["paper_scout", "day_plan"] });
    await all.tick();
    expect(sent.map((s) => s.split("\n")[0])).toEqual(["Tomorrow"]);
  });

  it("recovers when a retry goes through", async () => {
    const t = setup();
    t.fail(1);
    const d = t.digest();
    await t.w.tick();
    t.advance(10 * min);
    await t.w.tick();
    expect(t.sent).toHaveLength(1);
    expect(t.wechatAt(d.outbox_id)).not.toBeNull();
    expect(t.notes()).toEqual([]);
  });

  it("doesn't replay digests older than a day (first start)", async () => {
    const t = setup();
    t.digest();
    t.advance(25 * 60 * min);
    await t.w.tick();
    expect(t.sent).toHaveLength(0);
  });

  it("starts on its own when a digest arrives", async () => {
    const t = setup();
    await t.w.start(3_600_000);
    t.digest();
    for (let i = 0; i < 50 && !t.sent.length; i++) await new Promise((r) => setTimeout(r, 10));
    await t.w.stop();
    expect(t.sent).toHaveLength(1);
  });
});

describe("toWeChat", () => {
  it("keeps the words and drops markdown marks", () => {
    const out = toWeChat(
      "# Title\n\n## Papers\n1. **Bold** and `code` and [a link](https://x.org/a)\n- item\n\n\n\nend",
    );
    expect(out).toBe("Title\n\nPapers\n1. Bold and code and a link https://x.org/a\n• item\n\nend");
  });
});

describe("commandSender", () => {
  const node = JSON.stringify(process.execPath);

  it("pipes the text to the command's stdin", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "wechat-")), "out.txt");
    const send = commandSender(`${node} -e "process.stdin.pipe(require('fs').createWriteStream(process.argv[1]))" ${JSON.stringify(file)}`);
    await send("Paper scout 🍒\nline two");
    expect(readFileSync(file, "utf8")).toBe("Paper scout 🍒\nline two");
  });

  it("fails with the exit code and stderr", async () => {
    const send = commandSender(`${node} -e "process.stderr.write('session not ready'); process.exit(3)"`);
    await expect(send("x")).rejects.toThrow(/exit 3: session not ready/);
  });

  it("kills a command that hangs", async () => {
    const send = commandSender(`${node} -e "setTimeout(() => {}, 60000)"`, 300);
    await expect(send("x")).rejects.toThrow(/killed|exit/);
  });
});
