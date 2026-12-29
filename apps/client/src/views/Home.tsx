// Cherry, what she's up to, open notices and focus mode.
import { clock, sync, view } from "../store.ts";
import { Stage } from "../pet/Stage.tsx";
import { petView } from "../pet/live.ts";
import { when } from "../time.ts";
import { inDesktop } from "../desktop.ts";

const ACTIVITY: Record<string, string> = {
  idle: "is pottering about",
  alert: "wants your attention",
  thinking: "is thinking",
  focus: "is keeping quiet while you focus",
  sleep: "is asleep",
};

export function Home() {
  const s = view.value;
  const v = petView.value;
  const now = clock.value;
  const name = s.profile.name ?? "Cherry";
  const notices = Object.values(s.outbox)
    .filter((o) => !o.snoozed_until || Date.parse(o.snoozed_until) <= now)
    .sort((a, b) => (a.priority === "urgent" ? -1 : 0) - (b.priority === "urgent" ? -1 : 0) || b.created_at.localeCompare(a.created_at));
  const snoozed = Object.values(s.outbox).length - notices.length;
  const jobs = Object.values(s.jobs);
  const focusing = s.focusUntil && Date.parse(s.focusUntil) > now;

  return (
    <section class="home">
      {inDesktop ? <p class="muted small">{name} is on your taskbar. The tray menu hides her.</p> : <Stage />}
      <p class="pet-line">
        {name} {v ? ACTIVITY[v.activity] : "is waking up"}
        {v && <span class={`mood ${v.mood.band}`}> · {v.mood.band}</span>}
      </p>

      {jobs.map((j) => (
        <p class="job" key={j.job_id}>
          ⏳ {j.title}
          {j.tool && <span class="muted"> · {j.tool}</span>}
        </p>
      ))}

      <div class="focus">
        {focusing ? (
          <>
            <span>Focus until {when(s.focusUntil!, now)}</span>
            <button onClick={() => sync.emit("user.focus_ended", {})}>End focus</button>
          </>
        ) : (
          <>
            <span>Focus</span>
            {[25, 50, 90].map((m) => (
              <button key={m} onClick={() => sync.emit("user.focus_started", { minutes: m })}>
                {m} min
              </button>
            ))}
          </>
        )}
      </div>

      <h2>
        Notices {notices.length > 0 && <span class="count">{notices.length}</span>}
        {snoozed > 0 && <span class="muted small"> · {snoozed} snoozed</span>}
      </h2>
      {notices.length === 0 && <p class="muted">Nothing waiting for you.</p>}
      <ul class="notices">
        {notices.map((o) => (
          <li key={o.outbox_id} class={o.priority}>
            <div>
              <strong>{o.title}</strong>
              {o.body && <p>{o.body}</p>}
              <span class="muted small meta">
                {o.kind} · {when(o.created_at, now)}
                {o.ref?.startsWith("digest:") && (
                  <>
                    {" · "}
                    <a href={`#/digests/${encodeURIComponent(o.ref.slice(7))}`}>read</a>
                  </>
                )}
                {o.ref?.startsWith("chat:") && (
                  <>
                    {" · "}
                    <a href={o.ref === "chat:everyday" ? "#/chat" : `#/chat/${encodeURIComponent(o.ref.slice(5))}`}>open</a>
                  </>
                )}
              </span>
            </div>
            <div class="actions">
              <button onClick={() => sync.emit("outbox.acked", { outbox_id: o.outbox_id })}>Done</button>
              <button
                class="quiet"
                onClick={() =>
                  sync.emit("outbox.snoozed", { outbox_id: o.outbox_id, until: new Date(Date.now() + 3_600_000).toISOString() })
                }
              >
                1 h
              </button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
