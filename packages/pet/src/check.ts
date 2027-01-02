// pnpm pet check <pack folder>: is this a usable pet pack v1? Lists errors, what falls back to
// what, emotes, custom clips and triggers, and checks every sheet is there and big enough.
// Exits 1 on errors.
import { existsSync, openSync, readFileSync, readSync, closeSync } from "node:fs";
import { resolve } from "node:path";
import { loadPack, type PetSet } from "./pack.ts";

const arg = process.argv[2];
if (!arg) {
  console.error("usage: pnpm pet check <folder with manifest.json>");
  process.exit(2);
}
const dir = resolve(process.env.INIT_CWD ?? process.cwd(), arg);
const file = resolve(dir, "manifest.json");
if (!existsSync(file)) {
  console.error(`no manifest.json in ${dir}`);
  process.exit(1);
}

let raw: PetSet;
try {
  raw = JSON.parse(readFileSync(file, "utf8"));
} catch (e) {
  console.error(`manifest.json isn't valid JSON: ${(e as Error).message}`);
  process.exit(1);
}
const pack = loadPack(raw);
const r = pack.report;

// Sheets: present, PNG, and at least columns × rows frames big.
for (const [name, clip] of Object.entries(raw.clips ?? {})) {
  for (const [d, v] of Object.entries(clip?.dirs ?? {})) {
    if (!v?.sheet) continue;
    const path = resolve(dir, v.sheet);
    if (!existsSync(path)) {
      r.errors.push(`clip "${name}" ${d}: sheet ${v.sheet} not found`);
      continue;
    }
    const size = pngSize(path);
    if (!size) {
      r.errors.push(`clip "${name}" ${d}: ${v.sheet} isn't a PNG`);
      continue;
    }
    const rows = Math.ceil(clip.frames / v.columns);
    const need: [number, number] = [Math.min(clip.frames, v.columns) * v.frame_size[0], rows * v.frame_size[1]];
    if (size[0] < need[0] || size[1] < need[1]) {
      r.errors.push(`clip "${name}" ${d}: ${v.sheet} is ${size.join("×")}, needs at least ${need.join("×")} for ${clip.frames} frames`);
    }
  }
}

const clips = Object.keys(pack.set.clips).length;
console.log(`${raw.character ?? "?"} (${raw.set ?? "?"}): ${clips} clips, ${raw.fps} fps, facings ${Object.keys(Object.values(pack.set.clips)[0]?.dirs ?? {}).join(" ")}`);
const list = (title: string, xs: string[]) => xs.length && console.log(`\n${title}\n${xs.map((x) => `  ${x}`).join("\n")}`);
list("Errors", r.errors);
list("Warnings", r.warnings);
list("Stand-ins for missing clips", r.fallbacks);
list("Emotes (random while idle)", r.emotes);
list("Custom clips", r.custom);
list("Triggers", pack.triggers.map((t) => `${t.on} → ${t.play}${t.chance !== undefined ? ` (${Math.round(t.chance * 100)}%)` : ""}`));
console.log(r.errors.length ? `\n✗ not usable: ${r.errors.length} error(s)` : "\n✓ usable as a pet pack v1");
process.exit(r.errors.length ? 1 : 0);

function pngSize(path: string): [number, number] | null {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(24);
    readSync(fd, b, 0, 24, 0);
    if (b.readUInt32BE(0) !== 0x89504e47 || b.toString("ascii", 12, 16) !== "IHDR") return null;
    return [b.readUInt32BE(16), b.readUInt32BE(20)];
  } finally {
    closeSync(fd);
  }
}
