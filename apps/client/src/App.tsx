import { signal } from "@preact/signals";
import { pendingCount, status, view } from "./store.ts";
import { Home } from "./views/Home.tsx";
import { Chat } from "./views/Chat.tsx";
import { Todos } from "./views/Todos.tsx";
import { Digests } from "./views/Digests.tsx";
import { Ideas } from "./views/Ideas.tsx";
import { Settings, SignIn } from "./views/Settings.tsx";
import { PetWindow } from "./pet/PetWindow.tsx";
import { isPetWindow } from "./desktop.ts";

const route = signal(location.hash);
addEventListener("hashchange", () => (route.value = location.hash));

const TABS = [
  { path: "", label: "Cherry", icon: "🍒" },
  { path: "chat", label: "Chat", icon: "💬" },
  { path: "todos", label: "Todos", icon: "☑" },
  { path: "digests", label: "Digest", icon: "📰" },
  { path: "ideas", label: "Ideas", icon: "💡" },
  { path: "settings", label: "Settings", icon: "⚙" },
] as const;

const STATUS: Record<string, string> = {
  live: "connected",
  connecting: "connecting…",
  offline: "offline, working from this device's copy",
  bad_token: "token no longer valid",
  signed_out: "not connected",
};

export function App() {
  const st = status.value;
  const [, tab = "", arg] = route.value.replace(/^#\/?/, "#").split(/[#/]/);
  const s = view.value;

  if (isPetWindow) return <PetWindow />;
  if (st === "signed_out") {
    return (
      <main class="app">
        <SignIn />
      </main>
    );
  }

  const ideasNew = Object.values(s.ideas).filter((i) => i.status === "new").length;
  const openTodos = Object.values(s.todos).filter((t) => !t.done).length;
  const badge: Record<string, number> = { ideas: ideasNew, todos: openTodos };

  return (
    <div class="app">
      <header>
        <h1>{s.profile.name ?? "Cherry"}</h1>
        <span class={`dot ${st}`} title={STATUS[st]} />
        <span class="status">
          {st !== "live" && STATUS[st]}
          {pendingCount.value > 0 && ` · ${pendingCount.value} unsent`}
        </span>
      </header>
      <main>
        {st === "bad_token" && (
          <p class="error">
            This device's token was revoked. <a href="#/settings">Sign out</a> and connect again with a new one.
          </p>
        )}
        {tab === "chat" ? (
          <Chat id={arg ? decodeURIComponent(arg) : undefined} />
        ) : tab === "todos" ? (
          <Todos />
        ) : tab === "digests" ? (
          <Digests id={arg ? decodeURIComponent(arg) : undefined} />
        ) : tab === "ideas" ? (
          <Ideas />
        ) : tab === "settings" ? (
          <Settings />
        ) : (
          <Home />
        )}
      </main>
      <nav class="tabbar">
        {TABS.map((t) => (
          <a key={t.path} href={`#/${t.path}`} class={tab === t.path ? "on" : ""}>
            <span aria-hidden="true">{t.icon}</span>
            {t.label}
            {(badge[t.path] ?? 0) > 0 && <span class="count">{badge[t.path]}</span>}
          </a>
        ))}
      </nav>
    </div>
  );
}
