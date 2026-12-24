// What the pet says. A few variants per kind, picked by the seeded RNG so a replay
// says the same words. Clients get both `kind` and `text`, so they can localise later.
import { next } from "./rng.ts";

export type NudgeKind = "notice" | "todo_due_soon" | "todo_overdue";
type Params = { title: string; n?: number; titles?: string[] };

const ONE: Record<NudgeKind, string[]> = {
  notice: ["{title}", "Psst: {title}", "Something for you: {title}"],
  todo_due_soon: ["\"{title}\" is due soon.", "Heads up: \"{title}\" is coming up.", "Don't forget \"{title}\"."],
  todo_overdue: ["\"{title}\" is overdue.", "\"{title}\" slipped past its time.", "Still on the list: \"{title}\"."],
};
const MANY: Partial<Record<NudgeKind, string[]>> = {
  todo_due_soon: ["{n} things are due soon: {list}.", "Coming up: {list}."],
  todo_overdue: ["{n} things are overdue: {list}.", "A few slipped: {list}."],
};

export function line(kind: NudgeKind, rng: number, p: Params): { text: string; rng: number } {
  const many = (p.n ?? 1) > 1 ? MANY[kind] : undefined;
  const options = many ?? ONE[kind];
  const r = next(rng);
  const list = (p.titles ?? []).slice(0, 3).map((t) => `"${t}"`).join(", ") + ((p.titles?.length ?? 0) > 3 ? "…" : "");
  const text = options[Math.floor(r.value * options.length)]!
    .replace("{title}", p.title)
    .replace("{n}", String(p.n ?? 1))
    .replace("{list}", list);
  return { text, rng: r.rng };
}
