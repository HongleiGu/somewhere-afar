// When this page runs inside the desktop shell (apps/desktop, docs/desktop.md). There Cherry
// lives in a window of her own, a transparent strip on the taskbar (#/pet), and that window
// is the one that speaks up: the main window shows no second Cherry and raises no toasts.
import { isTauri } from "@tauri-apps/api/core";

export const inDesktop = isTauri();
export const isPetWindow = inDesktop && location.hash.startsWith("#/pet");

/** Whether Cherry is on the taskbar: the shell says so (a hidden window can't tell by itself). */
export let petShown = true;
if (isPetWindow)
  addEventListener("afar-pet-shown", (e) => {
    petShown = (e as CustomEvent<boolean>).detail;
    log(`on the taskbar: ${petShown}`);
  });

/** A line in the shell's log (cherry.log, see docs/desktop.md): why a reminder did or didn't show. */
export function log(line: string) {
  if (!inDesktop) return;
  const who = isPetWindow ? "pet" : "main";
  void import("@tauri-apps/api/core").then(({ invoke }) => invoke("pet_log", { line: `${who}: ${line}` }).catch(() => {}));
}

type Rect = [x: number, y: number, w: number, h: number];
let lastSent = "";

/** Tell the shell where Cherry and her bubble are (CSS px), so only those catch the mouse. */
export function reportHits(rects: Rect[]) {
  if (!isPetWindow) return;
  const key = JSON.stringify(rects.map((r) => r.map(Math.round)));
  if (key === lastSent) return;
  lastSent = key;
  void import("@tauri-apps/api/core").then(({ invoke }) => invoke("pet_hits", { rects }).catch(() => (lastSent = "")));
}

// Windows share storage, so "you're at this computer" is shared too: the pet window decides
// about toasts, but you type in the main one.
const INPUT_KEY = "afar.desktop.lastInput";
export function shareInput(at: number) {
  if (inDesktop) localStorage.setItem(INPUT_KEY, String(at));
}
export function sharedInput(): number {
  return inDesktop ? Number(localStorage.getItem(INPUT_KEY) ?? 0) : 0;
}
