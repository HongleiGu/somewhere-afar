// OS notifications ("toasts"). The hub decides *whether* a notice is a toast or a phone push
// (outbox.delivered channel "device" vs "push"); this decides *which window* shows it:
// in a browser, only the one you used in the last few minutes, and only when you aren't looking
// at it (then the pet's bubble is enough); in the desktop app, always (see toast()).
import { signal } from "@preact/signals";
import { inDesktop, isPetWindow, log, petShown, sharedInput, shareInput } from "./desktop.ts";

const PRESENT_MS = 7 * 60_000; // same as the hub's NOTIFY_PRESENCE_MINUTES default
let lastInput = 0;

// The desktop shell's notifications need no browser permission (Windows asks, in its own settings).
export const permission = signal<NotificationPermission | "unsupported">(
  inDesktop ? "granted" : typeof Notification === "undefined" ? "unsupported" : Notification.permission,
);

export function noteInput() {
  lastInput = Date.now();
  shareInput(lastInput);
}

/** On the desktop: a Windows notification through the shell (the webview's own aren't shown).
 * The shell's own `pet_toast` is a reminder that stays on screen with a sound; the notification
 * plugin's (a shell from before it) is silent and gone in 5 seconds, easy to miss. */
async function nativeToast(title: string, body?: string) {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const how = await invoke("pet_toast", { title, body: body ?? null }).then(
      () => "reminder",
      () => invoke("plugin:notification|notify", { options: { title, ...(body && { body }) } }).then(() => "plain (old shell)"),
    );
    log(`toast shown, ${how}: ${title}`);
    return true;
  } catch (e) {
    log(`toast failed: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

// The tray's "Test notification": the same path as a reminder, without the rules.
if (isPetWindow) (window as { afarTestToast?: () => void }).afarTestToast = () => void nativeToast("somewhere-afar", "Test notification from the app.");

export async function askPermission() {
  if (typeof Notification === "undefined") return;
  permission.value = await Notification.requestPermission();
}

export async function toast(title: string, opts: { body?: string; tag: string; urgent?: boolean }) {
  if (permission.value !== "granted") return false;
  // On the desktop the pet window speaks for the app, and it shows every toast: on the taskbar
  // or not, used lately or not (the bubble alone is easy to miss).
  if (inDesktop && !isPetWindow) return false;
  if (isPetWindow) {
    log(`toast: "${title}" (on the taskbar: ${petShown})`);
    return nativeToast(title, opts.body);
  }
  const looking = !document.hidden && document.hasFocus();
  const here = Date.now() - Math.max(lastInput, sharedInput()) < PRESENT_MS;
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
