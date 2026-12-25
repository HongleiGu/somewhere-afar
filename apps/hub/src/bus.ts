// Live frames that aren't events (e.g. a reply being typed): sent to every connected
// device and then forgotten. Anything that must survive goes through the Store instead.
import type { WsHubFrame } from "@afar/protocol";

export type LiveFrame = Extract<WsHubFrame, { type: "chat.delta" }>;

export class Bus {
  private fns = new Set<(f: LiveFrame) => void>();
  on(fn: (f: LiveFrame) => void) {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  send(f: LiveFrame) {
    for (const fn of this.fns) fn(f);
  }
}
