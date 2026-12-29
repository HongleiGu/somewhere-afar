import { render } from "preact";
import { registerSW } from "virtual:pwa-register";
import type { PayloadOf } from "@afar/protocol";
import { App } from "./App.tsx";
import { connectToken } from "./connect.ts";
import { sync } from "./store.ts";
import { noteInput, toast } from "./notify.ts";
import { loadPetSet, onNudge, startPet } from "./pet/live.ts";
import { inDesktop, isPetWindow } from "./desktop.ts";
import "./styles.css";

render(<App />, document.getElementById("app")!);
registerSW({ immediate: true });

// The pet restarts from the synced state whenever that state is reloaded wholesale, and
// when the hub's quiet hours (which the pet follows) change.
const set = loadPetSet();
let quietKey = "";
const quietOf = () => JSON.stringify([sync.notifier?.quiet_hours ?? null, sync.notifier?.timezone ?? null]);
sync.onReset(async () => {
  quietKey = quietOf();
  startPet(sync, await set);
});
sync.onChange(async () => {
  if (sync.signedIn && quietOf() !== quietKey) {
    quietKey = quietOf();
    startPet(sync, await set);
  }
});

// Toasts: the hub says "show it on a device" (the user is here), this window shows it if
// it's the one being used and isn't in front already. The pet's own todo nudges likewise.
sync.onEvent((e, { live }) => {
  if (!live || e.type !== "outbox.delivered") return;
  const p = e.payload as PayloadOf<"outbox.delivered">;
  const item = sync.view.outbox[p.outbox_id];
  if (p.channel !== "device" || !item) return;
  void toast(item.title, { tag: item.outbox_id, urgent: item.priority === "urgent", ...(item.body && { body: item.body }) });
});
onNudge((text, urgent) => void toast(sync.view.profile.name ?? "Cherry", { body: text, tag: "pet", urgent }));

// Presence: input here tells the hub's notifier you're at this device (throttled to 5 min).
const active = () => {
  noteInput();
  sync.active();
};
for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) addEventListener(ev, active, { passive: true, capture: true });
addEventListener("online", () => sync.wake());
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") sync.wake();
});

const opened = sync.open();

// Desktop: the windows share storage but each has its own Sync, so a sign-in or sign-out in
// one restarts the pet window, which has no sign-in screen of its own.
if (inDesktop) {
  const auth = new BroadcastChannel("afar.auth");
  let signedIn: boolean | null = null;
  void opened.then(() => (signedIn = sync.signedIn));
  sync.onChange(() => {
    if (signedIn === null || sync.signedIn === signedIn) return;
    signedIn = sync.signedIn;
    auth.postMessage(signedIn);
  });
  if (isPetWindow) auth.onmessage = () => location.reload();
}

// A connect link from `pnpm hub device add` (#/connect/<token>): drop the token from the URL, then
// sign in with it. Also when the app is already open (pasting the link into the same tab only
// changes the hash), and when it's signed in as another device (it switches; signIn starts clean).
async function takeConnectLink() {
  const token = connectToken(location.hash);
  if (!token) return;
  history.replaceState(null, "", `${location.pathname}#/`);
  dispatchEvent(new HashChangeEvent("hashchange")); // replaceState doesn't fire it; the router listens
  await opened;
  try {
    await sync.signIn(token);
  } catch (e) {
    alert(`Couldn't connect: ${e instanceof Error ? e.message : String(e)}`);
  }
}
addEventListener("hashchange", () => void takeConnectLink());
void takeConnectLink();
