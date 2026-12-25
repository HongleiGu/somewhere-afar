/// <reference lib="webworker" />
// Service worker: the app shell works offline, the pet's sprite sheets are cached after first
// use, and clicking a toast brings the app to the front. The hub API is never cached (sync
// has its own IndexedDB copy).
import { clientsClaim } from "workbox-core";
import { cleanupOutdatedCaches, precacheAndRoute } from "workbox-precaching";
import { registerRoute } from "workbox-routing";
import { CacheFirst, StaleWhileRevalidate } from "workbox-strategies";

declare const self: ServiceWorkerGlobalScope & { __WB_MANIFEST: Array<{ url: string; revision: string | null }> };

// A new version takes over at once (registerSW's autoUpdate then reloads open pages).
// Safe here: all state lives in IndexedDB and on the hub, not in the page.
void self.skipWaiting();
clientsClaim();
cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// Sheets are big and never change for a given pack; the manifest may (re-packed pet).
registerRoute(({ url }) => url.pathname.startsWith("/pet-set/") && url.pathname.endsWith(".png"), new CacheFirst({ cacheName: "pet-set" }));
registerRoute(({ url }) => url.pathname === "/pet-set/manifest.json", new StaleWhileRevalidate({ cacheName: "pet-set-manifest" }));

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const win = wins[0];
      if (win) await win.focus();
      else await self.clients.openWindow("/");
    })(),
  );
});
