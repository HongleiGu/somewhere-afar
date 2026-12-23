// Spike probe: POST /v1/runs, stream /v1/runs/{id}/events, then poll the run.
// Usage: node probe-runs.mjs "<input>" [session_id]
import { readFileSync } from "node:fs";

const env = Object.fromEntries(
  readFileSync(new URL("../../.env", import.meta.url), "utf8")
    .split(/\r?\n/).filter((l) => /^\w+=/.test(l))
    .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]),
);
const BASE = process.env.HERMES_URL || "http://127.0.0.1:8642";
const auth = { Authorization: `Bearer ${env.HERMES_API_KEY}` };
const [input = "Say hi.", session_id] = process.argv.slice(2);

const t0 = Date.now();
const ms = () => String(Date.now() - t0).padStart(6) + "ms";

const res = await fetch(`${BASE}/v1/runs`, {
  method: "POST",
  headers: { ...auth, "Content-Type": "application/json" },
  body: JSON.stringify({ input, ...(session_id && { session_id }) }),
});
const created = await res.json();
console.log(ms(), "POST /v1/runs", res.status, JSON.stringify(created));
if (!created.run_id) process.exit(1);

const ev = await fetch(`${BASE}/v1/runs/${created.run_id}/events`, { headers: auth });
console.log(ms(), "events stream", ev.status, ev.headers.get("content-type"));
const counts = {};
let buf = "";
const dec = new TextDecoder();
for await (const chunk of ev.body) {
  buf += dec.decode(chunk, { stream: true });
  let i;
  while ((i = buf.indexOf("\n\n")) >= 0) {
    const block = buf.slice(0, i);
    buf = buf.slice(i + 2);
    if (block.startsWith(":")) continue; // keepalive
    const name = block.match(/^event: (.*)$/m)?.[1] ?? "message";
    const data = block.match(/^data: (.*)$/m)?.[1] ?? "";
    counts[name] = (counts[name] ?? 0) + 1;
    if (name !== "message.delta" || counts[name] <= 2) {
      console.log(ms(), "event", name, data.slice(0, 220));
    }
  }
}
console.log(ms(), "event counts", JSON.stringify(counts));

const run = await (await fetch(`${BASE}/v1/runs/${created.run_id}`, { headers: auth })).json();
const { output, ...rest } = run;
console.log(ms(), "GET run", JSON.stringify(rest));
console.log("--- output ---\n" + (typeof output === "string" ? output : JSON.stringify(output, null, 2)));
