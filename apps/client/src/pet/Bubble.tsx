// What Cherry is saying, above her head, with the obvious answers.
import { sync } from "../store.ts";
import { current, petView, refreshPet } from "./live.ts";

const LATER_MIN = 30;

export function Bubble() {
  const b = petView.value?.bubble;
  if (!b) return null;
  const [kind, id] = b.ref ? (b.ref.split(":", 2) as [string, string]) : ["", ""];

  const done = (fn?: () => void) => () => {
    fn?.();
    current()?.pet.ack(Date.now());
    refreshPet();
  };
  const later = () => {
    const now = Date.now();
    const until = now + LATER_MIN * 60_000;
    if (kind === "outbox") sync.emit("outbox.snoozed", { outbox_id: id, until: new Date(until).toISOString() });
    current()?.pet.snooze(until, now);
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
        <button class="quiet" onClick={later} title={`Quiet for ${LATER_MIN} minutes`}>
          Later
        </button>
      </div>
    </div>
  );
}
