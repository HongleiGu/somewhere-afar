/** The token in a connect link from `pnpm hub device add` (`#/connect/<token>`), or null. */
export function connectToken(hash: string): string | null {
  const m = hash.match(/^#\/connect\/([^/?#]+)\/?$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!) || null;
  } catch {
    return null; // a malformed %-escape: not a link we made
  }
}
