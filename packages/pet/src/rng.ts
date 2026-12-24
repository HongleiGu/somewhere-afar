// mulberry32: tiny, fast, good enough for a pet. The state is one uint32 kept in context.
export function next(state: number): { value: number; rng: number } {
  const rng = (state + 0x6d2b79f5) >>> 0;
  let t = rng;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return { value: ((t ^ (t >>> 14)) >>> 0) / 4294967296, rng };
}
