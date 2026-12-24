import { useState } from "preact/hooks";
import type { Todo } from "@afar/protocol";
import { clock, sync, view } from "../store.ts";
import { fromLocalInput, toLocalInput, when } from "../time.ts";

const byDue = (a: Todo, b: Todo) =>
  (a.due_at ? Date.parse(a.due_at) : Infinity) - (b.due_at ? Date.parse(b.due_at) : Infinity) ||
  a.created_at.localeCompare(b.created_at);

export function Todos() {
  const all = Object.values(view.value.todos);
  const open = all.filter((t) => !t.done).sort(byDue);
  const done = all.filter((t) => t.done).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  const [showDone, setShowDone] = useState(false);

  return (
    <section>
      <AddTodo />
      {open.length === 0 && <p class="muted">No open todos.</p>}
      <ul class="todos">
        {open.map((t) => (
          <TodoRow key={t.todo_id} t={t} />
        ))}
      </ul>
      {done.length > 0 && (
        <>
          <button class="link" onClick={() => setShowDone(!showDone)}>
            {showDone ? "Hide" : "Show"} {done.length} done
          </button>
          {showDone && (
            <ul class="todos done">
              {done.slice(0, 100).map((t) => (
                <TodoRow key={t.todo_id} t={t} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

function AddTodo() {
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [priority, setPriority] = useState<"low" | "normal" | "high">("normal");
  const submit = (e: Event) => {
    e.preventDefault();
    const t = title.trim();
    if (!t) return;
    sync.emit("todo.created", { todo_id: crypto.randomUUID(), title: t, due_at: fromLocalInput(due), priority });
    setTitle("");
    setDue("");
    setPriority("normal");
  };
  return (
    <form class="add" onSubmit={submit}>
      <input
        placeholder="Add a todo"
        value={title}
        maxLength={500}
        onInput={(e) => setTitle(e.currentTarget.value)}
        aria-label="Todo title"
      />
      <input type="datetime-local" value={due} onInput={(e) => setDue(e.currentTarget.value)} aria-label="Due" />
      <select value={priority} onChange={(e) => setPriority(e.currentTarget.value as typeof priority)} aria-label="Priority">
        <option value="low">low</option>
        <option value="normal">normal</option>
        <option value="high">high</option>
      </select>
      <button type="submit" disabled={!title.trim()}>
        Add
      </button>
    </form>
  );
}

function TodoRow({ t }: { t: Todo }) {
  const now = clock.value;
  const [editing, setEditing] = useState(false);
  const late = !t.done && t.due_at && Date.parse(t.due_at) < now;
  const toggle = () => sync.emit(t.done ? "todo.reopened" : "todo.completed", { todo_id: t.todo_id });

  if (editing) {
    return (
      <li>
        <form
          class="edit"
          onSubmit={(e) => {
            e.preventDefault();
            const f = new FormData(e.currentTarget);
            const title = String(f.get("title") ?? "").trim();
            if (!title) return;
            sync.emit("todo.updated", {
              todo_id: t.todo_id,
              fields: {
                title,
                due_at: fromLocalInput(String(f.get("due") ?? "")),
                notes: String(f.get("notes") ?? ""),
                priority: String(f.get("priority")) as Todo["priority"] & string,
              },
            });
            setEditing(false);
          }}
        >
          <input name="title" defaultValue={t.title} maxLength={500} aria-label="Title" />
          <input name="due" type="datetime-local" defaultValue={t.due_at ? toLocalInput(t.due_at) : ""} aria-label="Due" />
          <select name="priority" defaultValue={t.priority ?? "normal"} aria-label="Priority">
            <option value="low">low</option>
            <option value="normal">normal</option>
            <option value="high">high</option>
          </select>
          <textarea name="notes" defaultValue={t.notes ?? ""} placeholder="Notes" rows={2} />
          <div class="actions">
            <button type="submit">Save</button>
            <button type="button" class="quiet" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button type="button" class="danger" onClick={() => sync.emit("todo.deleted", { todo_id: t.todo_id })}>
              Delete
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li class={`${t.priority ?? "normal"}${late ? " late" : ""}`}>
      <input type="checkbox" checked={t.done} onChange={toggle} aria-label={`Done: ${t.title}`} />
      <button class="title" onClick={() => setEditing(true)}>
        {t.title}
        {t.notes && <span class="muted small"> · {t.notes.slice(0, 80)}</span>}
      </button>
      {t.due_at && <span class={`due${late ? " late" : ""}`}>{when(t.due_at, now)}</span>}
    </li>
  );
}
