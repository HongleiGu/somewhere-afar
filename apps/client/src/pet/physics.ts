// Where the pet is on the stage. Positions are the feet (the ground anchor) in CSS px;
// the director decides which clip plays, this moves the sprite. Pure, clocked by the caller.
import type { Dir } from "@afar/pet";

/** CharacterForge's walk cycle slides the paws at ~31 px/s at the set's native height. */
export const WALK_PX_PER_S = 31;
export const GRAVITY = 2600; // px/s², a quick, cartoony drop

export type Body = {
  x: number;
  y: number;
  vy: number;
  /** Wandering target, or null while standing still. */
  walkTo: number | null;
  dir: Dir;
};

export function body(x: number, floor: number): Body {
  return { x, y: floor, vy: 0, walkTo: null, dir: "s" };
}

/** Fall towards the floor. `landed` the moment the feet reach it. */
export function fall(b: Body, dtS: number, floor: number): { body: Body; landed: boolean } {
  const vy = b.vy + GRAVITY * dtS;
  const y = b.y + vy * dtS;
  if (y >= floor) return { body: { ...b, y: floor, vy: 0 }, landed: true };
  return { body: { ...b, y, vy }, landed: false };
}

/** Walk towards `walkTo`; facing follows the direction. `arrived` when there. */
export function walk(b: Body, dtS: number, scale: number): { body: Body; arrived: boolean } {
  if (b.walkTo === null) return { body: b, arrived: true };
  const step = WALK_PX_PER_S * scale * dtS;
  const dx = b.walkTo - b.x;
  if (Math.abs(dx) <= step) return { body: { ...b, x: b.walkTo, walkTo: null, dir: "s" }, arrived: true };
  return { body: { ...b, x: b.x + Math.sign(dx) * step, dir: dx > 0 ? "e" : "w" }, arrived: false };
}

/** Pick somewhere to stroll to: a walk of up to `maxReach` px, kept `margin` px inside the stage. */
export function wanderTarget(x: number, width: number, margin: number, r: number, maxReach = 160): number {
  const lo = margin;
  const hi = Math.max(margin, width - margin);
  const reach = Math.min(maxReach, (hi - lo) / 2);
  const t = x + (r * 2 - 1) * reach;
  const clamped = Math.min(hi, Math.max(lo, t));
  // Too short a stroll looks like a twitch: head for whichever side has more room instead.
  if (Math.abs(clamped - x) >= 30) return clamped;
  return hi - x > x - lo ? Math.min(hi, x + reach) : Math.max(lo, x - reach);
}

/** Where the feet are while held, from the pointer and the frame's scruff and feet points. */
export function feetFromGrab(
  pointer: { x: number; y: number },
  grab: [number, number],
  ground: [number, number],
  scale: number,
): { x: number; y: number } {
  return { x: pointer.x + (ground[0] - grab[0]) * scale, y: pointer.y + (ground[1] - grab[1]) * scale };
}
