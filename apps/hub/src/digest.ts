// Parses the paper-scout digest (brain/skills/paper-scout/SKILL.md, "Output format").
// The skill's format is fixed, so plain parsing is enough; anything that doesn't match
// is skipped rather than guessed, and the digest itself is stored untouched either way.

export type DigestPaper = { n: number; arxiv_id: string; title: string; topic?: string };

export type DigestDirection = {
  title: string;
  builds_on: Array<{ arxiv_id: string; title: string }>;
  feasibility: "high" | "medium" | "low" | "unknown";
  feasibility_note?: string;
  novelty: "none_found" | "partly" | "done" | "unknown";
  novelty_note?: string;
};

const ITEM = /^\s*(\d+)\.\s+\*\*(.+?)\*\*(.*)$/;
const ARXIV = /\b(\d{4}\.\d{4,5})(?:v\d+)?\b/;
const DASH = /\s+[—–-]+\s+/; // "high — note": em dash, en dash or hyphen with spaces around it

export function parseDigest(md: string): { papers: DigestPaper[]; directions: DigestDirection[] } {
  const papers: DigestPaper[] = [];
  for (const item of items(section(md, "Papers"))) {
    const id = item.rest.match(ARXIV)?.[1];
    if (!id) continue;
    const topic = item.rest.split("·")[1]?.trim();
    papers.push({ n: item.n, arxiv_id: id, title: item.title, ...(topic && { topic }) });
  }

  const directions: DigestDirection[] = [];
  for (const item of items(section(md, "Directions"))) {
    const field = (name: string) => item.body.match(new RegExp(`^\\s*${name}:\\s*(.+)$`, "im"))?.[1]?.trim();

    const builds = (field("Builds on") ?? "").match(/\d+/g) ?? [];
    const builds_on = builds
      .map((n) => papers.find((p) => p.n === Number(n)))
      .filter((p): p is DigestPaper => !!p)
      .map((p) => ({ arxiv_id: p.arxiv_id, title: p.title }));

    const feas = field("Feasibility");
    const level = feas?.match(/^(high|medium|low)\b/i)?.[1]?.toLowerCase() as DigestDirection["feasibility"] | undefined;
    const feasNote = feas ? afterDash(feas) : undefined;

    const nov = field("Novelty");
    directions.push({
      title: item.title.replace(/\s+/g, " ").trim(),
      builds_on,
      feasibility: level ?? "unknown",
      ...(feasNote && { feasibility_note: feasNote }),
      novelty: noveltyOf(nov),
      ...(nov && { novelty_note: nov }),
    });
  }
  return { papers, directions };
}

function noveltyOf(s: string | undefined): DigestDirection["novelty"] {
  const t = (s ?? "").toLowerCase();
  if (t.startsWith("no close prior")) return "none_found";
  if (t.startsWith("partly")) return "partly";
  if (/^(done|already done)\b/.test(t)) return "done";
  return "unknown";
}

function afterDash(s: string) {
  const parts = s.split(DASH);
  return parts.length > 1 ? parts.slice(1).join(" — ").trim() || undefined : undefined;
}

/** Lines under "## <name>" up to the next "## " heading. */
function section(md: string, name: string): string[] {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^##\\s+${name}\\s*$`, "i").test(l));
  if (start < 0) return [];
  const end = lines.findIndex((l, i) => i > start && /^##?\s/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end);
}

/** Numbered "1. **Title** rest" items, each with the lines that follow it. */
function items(lines: string[]) {
  const out: Array<{ n: number; title: string; rest: string; body: string }> = [];
  for (const line of lines) {
    const m = line.match(ITEM);
    if (m) out.push({ n: Number(m[1]), title: m[2]!.trim(), rest: m[3]!, body: "" });
    else if (out.length) out.at(-1)!.body += line + "\n";
  }
  return out;
}
