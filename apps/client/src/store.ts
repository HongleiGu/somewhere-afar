// The one Sync for this page, and Preact signals the views read.
import { signal } from "@preact/signals";
import { createStore, del, get, set } from "idb-keyval";
import { Sync, type SyncDeps } from "./sync/client.ts";

const idb = createStore("somewhere-afar", "kv");

export const sync = new Sync({
  base: location.origin, // the hub serves this app, so the hub is wherever the page came from
  fetch: (...a) => fetch(...a),
  WebSocket: WebSocket as unknown as SyncDeps["WebSocket"],
  kv: { get: (k) => get(k, idb), set: (k, v) => set(k, v, idb), del: (k) => del(k, idb) },
});

/** What the views render: confirmed state plus unsent changes. */
export const view = signal(sync.view);
export const status = signal(sync.status);
export const pendingCount = signal(0);
export const lastError = signal<string | null>(null);
export const notifier = signal(sync.notifier);

sync.onChange(() => {
  view.value = sync.view;
  status.value = sync.status;
  pendingCount.value = sync.pending.length;
  lastError.value = sync.lastError;
  notifier.value = sync.notifier;
});

/** Re-render things that show relative times. */
export const clock = signal(Date.now());
setInterval(() => (clock.value = Date.now()), 30_000);

/** Replies being written right now: user message id -> text so far. Cleared when the reply lands. */
export const streaming = signal<Record<string, string>>({});
sync.onDelta((d) => {
  streaming.value = { ...streaming.value, [d.reply_to]: (streaming.value[d.reply_to] ?? "") + d.delta };
});
sync.onEvent((e) => {
  if (e.type !== "chat.replied" && e.type !== "chat.failed") return;
  const { reply_to } = e.payload as { reply_to: string };
  if (reply_to in streaming.value) {
    const { [reply_to]: _, ...rest } = streaming.value;
    streaming.value = rest;
  }
});
