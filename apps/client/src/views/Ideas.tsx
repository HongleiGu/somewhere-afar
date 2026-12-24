// The ideas inbox: research directions from the digests, to triage.
import { useState } from "preact/hooks";
import type { Idea } from "@afar/protocol";
import { sync, view } from "../store.ts";

type Status = Idea["status"];
const FILTERS: Array<{ label: string; statuses: Status[] }> = [
  { label: "Inbox", statuses: ["new"] },
  { label: "Starred", statuses: ["starred"] },
  { label: "Doing", statuses: ["doing"] },
  { label: "Done", statuses: ["done"] },
  { label: "Dismissed", statuses: ["dismissed"] },
];
const NOVELTY: Record<Idea["novelty"], string> = {
  none_found: "no close prior work found",
  partly: "partly done before",
  done: "already done",
  unknown: "novelty unknown",
};

export function Ideas() {
  const [filter, setFilter] = useState(0);
  const all = Object.values(view.value.ideas);
  const shown = all
    .filter((i) => FILTERS[filter]!.statuses.includes(i.status))
    .sort((a, b) => b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at));

  return (
    <section>
      <div class="tabs" role="tablist">
        {FILTERS.map((f, i) => {
          const n = all.filter((x) => f.statuses.includes(x.status)).length;
          return (
            <button key={f.label} role="tab" aria-selected={i === filter} class={i === filter ? "on" : ""} onClick={() => setFilter(i)}>
              {f.label}
              {n > 0 && <span class="count">{n}</span>}
            </button>
          );
        })}
      </div>
      {shown.length === 0 && <p class="muted">Nothing here.</p>}
      <ul class="ideas">
        {shown.map((i) => (
          <IdeaCard key={i.idea_id} idea={i} />
        ))}
      </ul>
    </section>
  );
}

function IdeaCard({ idea }: { idea: Idea }) {
  const set = (status: Status) => sync.emit("idea.updated", { idea_id: idea.idea_id, fields: { status } });
  const [notes, setNotes] = useState(idea.notes ?? "");
  const saveNotes = () => {
    if (notes !== (idea.notes ?? "")) sync.emit("idea.updated", { idea_id: idea.idea_id, fields: { notes } });
  };
  return (
    <li class="idea">
      <h3>{idea.title}</h3>
      <p class="tags">
        <span class={`tag f-${idea.feasibility}`}>feasibility {idea.feasibility}</span>
        <span class={`tag n-${idea.novelty}`}>{NOVELTY[idea.novelty]}</span>
        <a class="muted small" href={`#/digests/${encodeURIComponent(idea.digest_id)}`}>
          {idea.date}
        </a>
      </p>
      {idea.feasibility_note && <p class="small">{idea.feasibility_note}</p>}
      {idea.novelty_note && <p class="small muted">{idea.novelty_note}</p>}
      {idea.builds_on.length > 0 && (
        <p class="small">
          Builds on:{" "}
          {idea.builds_on.map((p, n) => (
            <span key={p.arxiv_id}>
              {n > 0 && "; "}
              <a href={`https://arxiv.org/abs/${encodeURIComponent(p.arxiv_id)}`} target="_blank" rel="noreferrer">
                {p.title || p.arxiv_id}
              </a>
            </span>
          ))}
        </p>
      )}
      <textarea placeholder="Notes" rows={2} value={notes} onInput={(e) => setNotes(e.currentTarget.value)} onBlur={saveNotes} />
      <div class="actions">
        {idea.status !== "starred" && <button onClick={() => set("starred")}>★ Star</button>}
        {idea.status !== "doing" && <button onClick={() => set("doing")}>Doing</button>}
        {idea.status !== "done" && idea.status !== "new" && <button onClick={() => set("done")}>Done</button>}
        {idea.status !== "dismissed" && (
          <button class="quiet" onClick={() => set("dismissed")}>
            Dismiss
          </button>
        )}
        {idea.status !== "new" && (
          <button class="quiet" onClick={() => set("new")}>
            Back to inbox
          </button>
        )}
      </div>
    </li>
  );
}
