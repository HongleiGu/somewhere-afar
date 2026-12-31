// What Cherry is saying, above her head, with the obvious answers.
import { sync } from "../store.ts";
import { current, petView, refreshPet } from "./live.ts";

export function Bubble() {
  const b = petView.value?.bubble;
  if (!b) return null;
  const [kind, id] = b.ref ? (b.ref.split(":", 2) as [string, string]) : ["", ""];

  const done = (fn?: () => void) => () => {
    fn?.();
    current()?.pet.ack(Date.now());
    refreshPet();
  };
  // "Later" only puts the bubble away: nothing is snoozed, so the next reminder (this todo
  // overdue, a new notice) still comes, notification and all. A snooze that ends now does that.
  const later = () => {
    const now = Date.now();
    current()?.pet.snooze(now, now);
    refreshPet();
  };

  return (
    <div class={`bubble${b.urgent ? " urgent" : ""}`} role="status" aria-live="polite">
      <p>{b.text}</p>
      <div class="actions">
        {kind === "todo" ? (
          <button onClick={done(() => sync.emit("todo.completed", { todo_id: id }))}>Done</button>
        ) : kind === "outbox" ? (
          <button onClick={done(() => sync.emit("outbox.acked", { outbox_id: id }))}>Got it</button>
        ) : (
          <button onClick={done()}>OK</button>
        )}
        <button class="quiet" onClick={later} title="Put this away; later reminders still come">
          Later
        </button>
      </div>
    </div>
  );
}
