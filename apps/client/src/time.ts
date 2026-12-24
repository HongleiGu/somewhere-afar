const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** "in 20 min", "3 h ago", "tomorrow 09:00", "Mon 23 Dec 14:00". */
export function when(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  const diff = t - now;
  const abs = Math.abs(diff);
  const min = Math.round(abs / 60_000);
  if (min < 1) return "now";
  if (min < 60) return diff > 0 ? `in ${min} min` : `${min} min ago`;
  if (min < 6 * 60) {
    const h = Math.round(min / 60);
    return diff > 0 ? `in ${h} h` : `${h} h ago`;
  }
  const d = new Date(t);
  const hm = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
  const day = (x: number) => new Date(x).toLocaleDateString("en-CA", { timeZone: TZ });
  if (day(t) === day(now)) return `today ${hm}`;
  if (day(t) === day(now + 86_400_000)) return `tomorrow ${hm}`;
  if (day(t) === day(now - 86_400_000)) return `yesterday ${hm}`;
  return `${d.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: TZ })} ${hm}`;
}

/** ISO -> the value a <input type="datetime-local"> wants (local time, no seconds). */
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** <input type="datetime-local"> value -> ISO with offset, or null when empty. */
export function fromLocalInput(v: string): string | null {
  return v ? new Date(v).toISOString() : null;
}
