// OS notifications ("toasts"). The hub decides *whether* a notice is a toast or a phone push
// (outbox.delivered channel "device" vs "push"); this decides *which window* shows it:
// only the one you used in the last few minutes, and only when you aren't looking at it
// (then the pet's bubble is enough).
import { signal } from "@preact/signals";

const PRESENT_MS = 7 * 60_000; // same as the hub's NOTIFY_PRESENCE_MINUTES default
let lastInput = 0;

export const permission = signal<NotificationPermission | "unsupported">(
  typeof Notification === "undefined" ? "unsupported" : Notification.permission,
);

export function noteInput() {
  lastInput = Date.now();
}

export async function askPermission() {
  if (typeof Notification === "undefined") return;
  permission.value = await Notification.requestPermission();
}

export async function toast(title: string, opts: { body?: string; tag: string; urgent?: boolean }) {
  if (permission.value !== "granted") return false;
  const looking = !document.hidden && document.hasFocus();
  const here = Date.now() - lastInput < PRESENT_MS;
  if (looking || (!here && !opts.urgent)) return false;
  const options: NotificationOptions & { renotify?: boolean } = {
    tag: opts.tag,
    icon: "/icon.svg",
    badge: "/icon.svg",
    requireInteraction: !!opts.urgent,
    ...(opts.body && { body: opts.body }),
  };
  const reg = await navigator.serviceWorker?.getRegistration();
  if (reg) await reg.showNotification(title, options); // needed on Android; also lets a click focus the app
  else new Notification(title, options);
  return true;
}
