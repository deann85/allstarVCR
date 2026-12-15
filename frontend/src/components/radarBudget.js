/**
 * A budget for RainViewer radar tiles, shared by every map on the page. RainViewer allows 100
 * requests a minute from one address (its API notes; the tile server's own headers allow more, but
 * we keep to the written figure), and the picture runs on the node, so every map it shows counts
 * against the same address. A tile asked for before is served from the browser's cache (RainViewer
 * lets it keep tiles for two days), so only tiles not seen yet are counted.
 */
export const BUDGET = 90; // new tiles in any 60 seconds, a little under RainViewer's 100
// The older frames of a map (its animation) stop at this, so the next map can always get its newest frame.
export const SPARE = 60;
const WINDOW = 60e3;
const KEEP = 2 * 24 * 3600e3; // the tiles' max-age
const seen = new Map(); // tile URL -> when it was first asked for

function prune(now) {
  for (const [u, t] of seen) if (now - t > KEEP) seen.delete(u);
}

/** How many new tiles were asked for in the last minute. */
export function used(now = Date.now()) {
  let n = 0;
  for (const t of seen.values()) if (now - t < WINDOW) n++;
  return n;
}

/** The tiles of urls not asked for yet (the cost of showing them). */
export function cost(urls) {
  return urls.filter((u) => !seen.has(u)).length;
}

/**
 * Asks to show these tiles: true (and counted) when they fit in what is left of this minute's
 * budget (up to limit), false otherwise. Tiles already seen are free.
 */
export function take(urls, limit = BUDGET, now = Date.now()) {
  const fresh = urls.filter((u) => !seen.has(u));
  if (!fresh.length) return true;
  if (seen.size > 20000) prune(now);
  if (used(now) + fresh.length > limit) return false;
  for (const u of fresh) seen.set(u, now);
  return true;
}

/** For tests. */
export function reset() {
  seen.clear();
}
