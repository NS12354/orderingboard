// Automatic restaurant discovery for a kiosk location:
//   1. geocode the location's address (cached on the location row),
//   2. find the closest restaurants that list a website (OpenStreetMap; Google Places if GOOGLE_PLACES_API_KEY is set),
//   3. open each website and look for online ordering on the restaurant's OWN site or its direct-ordering
//      provider (Toast, Square, ChowNow, ...). Delivery marketplaces are never used.
//   4. optionally add the closest ones with ordering and pull their menus through the menu webhook.
// Every link pulled is written to the agent audit (run_kind 'discovery').
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { sql } from './_db.js';
import { recordSteps, hostOf } from './_audit.js';
import { checkOrderingUrl, requestMenuRefresh } from './_menus.js';
import { politeWait, noteResponse } from './_polite.js';

const DISCOVERY_COOLDOWN_MIN = Number(process.env.DISCOVERY_COOLDOWN_MIN) || 10;

const UA = 'orderingboard-discovery/1.0 (lobby kiosk restaurant finder)';
const MARKETPLACE = /(^|\.)(ubereats\.com|uber\.com|doordash\.com|order\.online|grubhub\.com|seamless\.com|postmates\.com|caviar\.com|slicelife\.com|eat24\.com|beyondmenu\.com|menupages\.com|yelp\.com|google\.com|facebook\.com|instagram\.com)$/i;
// Direct-ordering providers that restaurants run themselves (commission-free / first-party ordering).
const PLATFORMS = [
  ['toasttab.com', 'Toast'], ['squareup.com', 'Square'], ['square.site', 'Square'], ['clover.com', 'Clover'], ['chownow.com', 'ChowNow'],
  ['olo.com', 'Olo'], ['menufy.com', 'Menufy'], ['owner.com', 'Owner'], ['getbento.com', 'BentoBox'], ['popmenu.com', 'Popmenu'],
  ['spoton.com', 'SpotOn'], ['hungerrush.com', 'HungerRush'], ['orderonline.toasttab.com', 'Toast'], ['revelup.com', 'Revel'],
  ['orderexperience.net', 'Order Experience'], ['mealage.com', 'Mealage'], ['gloriafood.com', 'GloriaFood'], ['fbgcdn.com', 'GloriaFood'], ['thanx.com', 'Thanx'], ['ordering.app', 'Ordering.app'],
];
const ORDER_TEXT = /\b(order (online|now|here|pickup|food|takeout|to go)|online order(ing)?|start (your|an) order|pick ?up order|order for pickup)\b/i;
const ORDER_PATH = /\/(order|online-?order|ordering|pickup|takeout|menu\/order)(\/|$|\?|#)/i;

const platformOf = host => (PLATFORMS.find(([d]) => host === d || host.endsWith('.' + d)) || [])[1] || null;
const meters = (a, b, c, d) => { const R = 6371e3, r = x => x * Math.PI / 180; const x = Math.sin(r(c - a) / 2) ** 2 + Math.cos(r(a)) * Math.cos(r(c)) * Math.sin(r(d - b) / 2) ** 2; return Math.round(2 * R * Math.asin(Math.sqrt(x))); };

// Only public http(s) hosts may be fetched.
async function safeUrl(u) {
  let url; try { url = new URL(u); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  const h = url.hostname.toLowerCase();
  if (isIP(h) || h === 'localhost' || /\.(local|internal|lan|home|corp)$/.test(h) || !h.includes('.')) return null;
  try {
    const addrs = await lookup(h, { all: true });
    if (addrs.some(a => /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|0\.|::1$|f[cd][0-9a-f]{2}:|fe80:)/i.test(a.address))) return null;
  } catch { return null; }
  return url;
}

// Audit log for one discovery run.
function auditor(ref) {
  let seq = 0;
  return async (action, url, extra = {}) => recordSteps('discovery', ref, 1, [{
    seq: ++seq, step_ts: new Date().toISOString(), action, url: url || null, host: url ? hostOf(url) : null,
    target: extra.target || null, item_id: null, item_name: extra.name || null, modifier: null, quantity: null,
    result: extra.result || 'ok', screenshot_url: null, detail: extra.detail || null,
  }], 'discovery');
}

async function getText(u, audit, label, limit = 1_500_000, timeoutMs = 9000) {
  const url = await safeUrl(u);
  if (!url) { await audit('fetch', u, { target: label, result: 'error', detail: { error: 'blocked (not a public web address)' } }); return null; }
  try {
    // OpenStreetMap's free services allow about 1 request per second; other hosts get the default spacing.
    await politeWait(url.href, /openstreetmap\.org|overpass/.test(url.hostname) ? 1100 : undefined);
    const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': UA, Accept: 'text/html,application/json;q=0.9,*/*;q=0.5' } });
    noteResponse(url.href, r.status, r.headers.get('retry-after'));
    const final = r.url || url.href;
    const reader = r.body?.getReader(); let got = 0, chunks = [];
    while (reader) { const { done, value } = await reader.read(); if (done) break; got += value.length; chunks.push(value); if (got > limit) { reader.cancel(); break; } }
    const text = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
    await audit('fetch', url.href, { target: label, result: r.ok ? 'ok' : 'error', detail: { status: r.status, final_url: final !== url.href ? final : undefined, bytes: got } });
    return r.ok ? { text, final } : null;
  } catch (e) {
    await audit('fetch', url.href, { target: label, result: 'error', detail: { error: e.name === 'TimeoutError' ? 'timed out' : e.message } });
    return null;
  }
}

export async function geocode(loc, audit) {
  if (Number.isFinite(loc.lat) && Number.isFinite(loc.lon)) return { lat: loc.lat, lon: loc.lon };
  if (!loc.address) throw new Error('Add a street address (or latitude/longitude) to this location first');
  const u = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&q=' + encodeURIComponent(loc.address);
  const r = await getText(u, audit, 'Geocode location address');
  const hit = r && JSON.parse(r.text)[0];
  if (!hit) throw new Error('Could not find that address on the map. Check the location address.');
  const out = { lat: +hit.lat, lon: +hit.lon };
  await sql`UPDATE locations SET lat = ${out.lat}, lon = ${out.lon} WHERE id = ${loc.id}`;
  return out;
}

async function fromOsm(lat, lon, radius, audit) {
  const q = `[out:json][timeout:25];(nwr["amenity"~"^(restaurant|fast_food|cafe)$"]["website"](around:${radius},${lat},${lon});` +
            `nwr["amenity"~"^(restaurant|fast_food|cafe)$"]["contact:website"](around:${radius},${lat},${lon}););out center tags 300;`;
  // Public Overpass servers are often busy; try mirrors in turn.
  let r = null;
  for (const host of ['https://overpass-api.de', 'https://overpass.private.coffee', 'https://overpass.kumi.systems', 'https://maps.mail.ru/osm/tools/overpass']) {
    r = await getText(host + '/api/interpreter?data=' + encodeURIComponent(q), audit, 'Nearby restaurants (OpenStreetMap)', 8_000_000, 40_000);
    if (r) break;
  }
  if (!r) throw new Error('Map search failed on every server. Try again in a minute.');
  return JSON.parse(r.text).elements.map(e => {
    const t = e.tags || {}, la = e.lat ?? e.center?.lat, lo = e.lon ?? e.center?.lon;
    const addr = [t['addr:housenumber'], t['addr:street']].filter(Boolean).join(' ') + (t['addr:city'] ? ', ' + t['addr:city'] : '');
    return { source: 'osm', source_id: e.type + '/' + e.id, name: t.name, cuisine: (t.cuisine || t.amenity || '').replace(/_/g, ' ').replace(/;/g, ', '),
             address: addr.trim() || null, lat: la, lon: lo, website: t.website || t['contact:website'], order_hint: t['website:menu'] || t['order:url'] || null };
  }).filter(x => x.name && x.website && Number.isFinite(x.lat));
}

async function fromGoogle(lat, lon, radius, audit) {
  const u = 'https://places.googleapis.com/v1/places:searchNearby';
  const r = await fetch(u, { method: 'POST', signal: AbortSignal.timeout(15000), headers: {
    'Content-Type': 'application/json', 'X-Goog-Api-Key': process.env.GOOGLE_PLACES_API_KEY,
    'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.websiteUri,places.primaryTypeDisplayName' },
    body: JSON.stringify({ includedTypes: ['restaurant'], maxResultCount: 20, rankPreference: 'DISTANCE',
                           locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius } } }) });
  await audit('fetch', u, { target: 'Nearby restaurants (Google Places)', result: r.ok ? 'ok' : 'error', detail: { status: r.status } });
  if (!r.ok) throw new Error('Google Places search failed (HTTP ' + r.status + ')');
  return ((await r.json()).places || []).map(p => ({ source: 'google', source_id: p.id, name: p.displayName?.text, cuisine: p.primaryTypeDisplayName?.text || '',
    address: p.formattedAddress, lat: p.location?.latitude, lon: p.location?.longitude, website: p.websiteUri })).filter(x => x.name && x.website);
}

// Finds an online-ordering link on the restaurant's own website.
export async function findOrdering(c, audit) {
  const site = c.website.startsWith('http') ? c.website : 'https://' + c.website;
  const sh = hostOf(site);
  if (!sh || MARKETPLACE.test(sh)) return { status: 'marketplace_only', note: 'Website is a delivery marketplace or social page' };
  const direct = platformOf(sh);
  if (direct) return { status: 'found', ordering_url: site, platform: direct };
  const page = await getText(site, audit, c.name + ': website');
  if (!page) return { status: 'unreachable', note: 'Website did not load' };
  const fh = hostOf(page.final);
  if (fh && MARKETPLACE.test(fh)) return { status: 'marketplace_only', note: 'Website redirects to a delivery marketplace' };
  if (fh && platformOf(fh)) return { status: 'found', ordering_url: page.final, platform: platformOf(fh) };
  const links = [];
  for (const m of page.text.matchAll(/<a\b([^>]*?)href\s*=\s*["']([^"'#][^"']*)["']([^>]*)>([\s\S]{0,300}?)<\/a>/gi)) {
    let href; try { href = new URL(m[2].trim().replace(/&amp;/g, '&'), page.final).href; } catch { continue; }
    if (!/^https?:/.test(href)) continue;
    // Button text is often only in aria-label / title (icon buttons).
    const attrs = m[1] + ' ' + m[3], aria = (attrs.match(/(?:aria-label|title)\s*=\s*["']([^"']{1,200})["']/i) || [])[1] || '';
    const h = hostOf(href), text = (m[4].replace(/<[^>]+>/g, ' ') + ' ' + aria).replace(/\s+/g, ' ').trim();
    if (new URL(href).pathname === '/' && h === fh) continue; // the site's own home page is never the ordering link
    if (MARKETPLACE.test(h)) { links.push({ href, marketplace: true }); continue; }
    // A bare provider home page ("Powered by BentoBox") is an ad, not this restaurant's ordering page.
    const bareProvider = platformOf(h) && new URL(href).pathname.replace(/\/$/, '') === '' && (h.split('.').length <= 2 || h.startsWith('www.'));
    if (bareProvider) continue;
    const plat = platformOf(h);
    const score = (plat ? 3 : 0) + (/pick-?up/i.test(text) ? 1 : 0) + (ORDER_TEXT.test(text) ? 2 : 0) + (ORDER_PATH.test(new URL(href).pathname) ? 1 : 0) + (/order/i.test(text) ? 1 : 0);
    if (score >= 2) links.push({ href, plat, score, text: text.slice(0, 60) });
  }
  const best = links.filter(l => !l.marketplace).sort((a, b) => b.score - a.score)[0];
  if (!best) {
    if (links.some(l => l.marketplace)) return { status: 'marketplace_only', note: 'Only links to delivery marketplaces' };
    if (/\b(order online|order now|online ordering)\b/i.test(page.text)) return { status: 'found', ordering_url: page.final, platform: 'Website', note: 'Ordering appears to be on the home page' };
    return { status: 'no_ordering', note: 'No online ordering found on the website' };
  }
  await audit('navigate', best.href, { target: c.name + ': ordering link "' + (best.text || '') + '"', detail: { score: best.score } });
  return { status: 'found', ordering_url: best.href, platform: best.plat || (hostOf(best.href) === fh ? 'Website' : hostOf(best.href)) };
}

async function pool(items, n, fn) { const out = []; let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k]); } })); return out; }

// Runs discovery for one location. autoAdd = how many of the closest restaurants with online ordering to add
// automatically (each gets its menu pulled through the menu webhook).
export async function discover(locationId, { radius = 1500, limit = 25, autoAdd = 0 } = {}) {
  const [loc] = await sql`SELECT * FROM locations WHERE id = ${locationId}`;
  if (!loc) throw new Error('Unknown location');
  const [recent] = await sql`SELECT started_at FROM agent_runs WHERE run_kind = 'discovery' AND restaurant = ${loc.id}
                             AND started_at > now() - make_interval(mins => ${DISCOVERY_COOLDOWN_MIN}) ORDER BY started_at DESC LIMIT 1`;
  if (recent) throw new Error(`A search for this location ran ${Math.max(1, Math.round((Date.now() - new Date(recent.started_at)) / 60000))} min ago. Wait ${DISCOVERY_COOLDOWN_MIN} minutes between searches.`);
  const ref = 'd' + randomUUID().replace(/-/g, '').slice(0, 16);
  await sql`INSERT INTO agent_runs (run_kind, run_ref, attempt, restaurant, status) VALUES ('discovery', ${ref}, 1, ${loc.id}, 'running')`;
  const audit = auditor(ref);
  try {
    const { lat, lon } = await geocode(loc, audit);
    let found = process.env.GOOGLE_PLACES_API_KEY ? await fromGoogle(lat, lon, radius, audit) : await fromOsm(lat, lon, radius, audit);
    const seen = new Set();
    found = found.map(c => ({ ...c, distance_m: meters(lat, lon, c.lat, c.lon) })).sort((a, b) => a.distance_m - b.distance_m)
      .filter(c => { const k = c.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, limit);
    const checked = await pool(found, 4, async c => ({ ...c, ...(await findOrdering(c, audit)) }));
    for (const c of checked) {
      if (c.ordering_url && checkOrderingUrl(c.ordering_url)) Object.assign(c, { status: 'marketplace_only', ordering_url: null, note: checkOrderingUrl(c.ordering_url) });
      await sql`
        INSERT INTO restaurant_candidates (location_id, source, source_id, name, cuisine, address, lat, lon, distance_m, website, ordering_url, ordering_platform, status, note, run_ref, checked_at)
        VALUES (${loc.id}, ${c.source}, ${c.source_id}, ${c.name}, ${c.cuisine || null}, ${c.address}, ${c.lat}, ${c.lon}, ${c.distance_m}, ${c.website},
                ${c.ordering_url || null}, ${c.platform || null}, ${c.status}, ${c.note || null}, ${ref}, now())
        ON CONFLICT (location_id, source, source_id) DO UPDATE SET name = EXCLUDED.name, cuisine = EXCLUDED.cuisine, address = EXCLUDED.address,
          distance_m = EXCLUDED.distance_m, website = EXCLUDED.website, ordering_url = EXCLUDED.ordering_url, ordering_platform = EXCLUDED.ordering_platform,
          status = CASE WHEN restaurant_candidates.status IN ('added', 'dismissed') THEN restaurant_candidates.status ELSE EXCLUDED.status END,
          note = EXCLUDED.note, run_ref = EXCLUDED.run_ref, checked_at = now()`;
    }
    const added = [];
    if (autoAdd > 0) {
      const next = await sql`SELECT id FROM restaurant_candidates WHERE location_id = ${loc.id} AND status = 'found' ORDER BY distance_m LIMIT ${autoAdd}`;
      for (const n of next) added.push(await addCandidate(n.id));
    }
    const summary = { found: checked.length, with_ordering: checked.filter(c => c.status === 'found').length, added: added.length };
    await sql`UPDATE agent_runs SET status = 'done', finished_at = now(), check_result = ${JSON.stringify(summary)}::jsonb WHERE run_kind = 'discovery' AND run_ref = ${ref}`;
    return { run_ref: ref, ...summary, added };
  } catch (e) {
    await sql`UPDATE agent_runs SET status = 'error', finished_at = now(), check_result = ${JSON.stringify({ error: e.message })}::jsonb WHERE run_kind = 'discovery' AND run_ref = ${ref}`;
    throw e;
  }
}

// Adds a discovered restaurant and pulls its menu from its ordering link.
export async function addCandidate(id) {
  const [c] = await sql`SELECT * FROM restaurant_candidates WHERE id = ${id}`;
  if (!c) return { error: 'Unknown candidate' };
  if (c.restaurant_idx != null) return { idx: c.restaurant_idx, name: c.name, already: true };
  if (!c.ordering_url) return { error: 'No online ordering link for ' + c.name };
  const bad = checkOrderingUrl(c.ordering_url);
  if (bad) return { error: bad };
  const [r] = await sql`INSERT INTO restaurants (idx, name, address, ordering_url, website, lat, lon, source)
    VALUES ((SELECT coalesce(max(idx), -1) + 1 FROM restaurants), ${c.name}, ${c.address}, ${c.ordering_url}, ${c.website}, ${c.lat}, ${c.lon}, 'discovered') RETURNING idx`;
  await sql`UPDATE restaurant_candidates SET status = 'added', restaurant_idx = ${r.idx} WHERE id = ${id}`;
  const refresh = await requestMenuRefresh(r.idx);
  return { idx: r.idx, name: c.name, menu: refresh.ok ? (refresh.pending ? 'requested' : 'published') : refresh.error };
}
