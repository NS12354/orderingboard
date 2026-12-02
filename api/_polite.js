// Politeness / rate-limit guards for everything that calls other people's servers
// (restaurant sites, OpenStreetMap, map search). Per process (the local dashboard).
//  - per-host spacing: at least MIN_GAP_MS between requests to the same host
//  - per-host backoff: after HTTP 429/503 (or a bot check) that host is left alone until Retry-After / BACKOFF
const MIN_GAP_MS = Number(process.env.POLITE_GAP_MS) || 1500;
const BACKOFF_MS = 15 * 60e3;
const lastHit = new Map(), blockedUntil = new Map();
const host = u => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };

export class RateLimited extends Error {}

// Waits until this host may be called again; throws if the host asked us to back off.
export async function politeWait(url, gapMs = MIN_GAP_MS) {
  const h = host(url);
  const until = blockedUntil.get(h) || 0;
  if (until > Date.now()) throw new RateLimited(`${h} asked us to slow down; next try after ${new Date(until).toLocaleTimeString()}`);
  for (;;) {
    const wait = (lastHit.get(h) || 0) + gapMs - Date.now();
    if (wait <= 0) break;
    await new Promise(r => setTimeout(r, wait));
  }
  lastHit.set(h, Date.now());
}

// Call with the response status (and Retry-After header) of every request.
export function noteResponse(url, status, retryAfter) {
  if (status !== 429 && status !== 503) return;
  const secs = Number(retryAfter);
  const ms = Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, 6 * 3600e3) : BACKOFF_MS;
  blockedUntil.set(host(url), Date.now() + ms);
}
export function noteBlocked(url) { blockedUntil.set(host(url), Date.now() + BACKOFF_MS); }

// One headless browser at a time on this computer.
let chain = Promise.resolve();
export function oneAtATime(fn) {
  const run = chain.then(fn, fn);
  chain = run.catch(() => {});
  return run;
}
