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
             address: addr.trim() || null, lat: la, lon: lo, website: t.website || t['contact:website'], order_hint: t['website:menu'] || t['order:url'] || null,
             phone: t.phone || t['contact:phone'] || null, opening_hours: t.opening_hours || null };
  }).filter(x => x.name && x.website && Number.isFinite(x.lat));
}

async function fromGoogle(lat, lon, radius, audit) {
  const u = 'https://places.googleapis.com/v1/places:searchNearby';
  const r = await fetch(u, { method: 'POST', signal: AbortSignal.timeout(15000), headers: {
    'Content-Type': 'application/json', 'X-Goog-Api-Key': process.env.GOOGLE_PLACES_API_KEY,
    'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.websiteUri,places.primaryTypeDisplayName,places.nationalPhoneNumber' },
    body: JSON.stringify({ includedTypes: ['restaurant'], maxResultCount: 20, rankPreference: 'DISTANCE',
                           locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius } } }) });
  await audit('fetch', u, { target: 'Nearby restaurants (Google Places)', result: r.ok ? 'ok' : 'error', detail: { status: r.status } });
  if (!r.ok) throw new Error('Google Places search failed (HTTP ' + r.status + ')');
  return ((await r.json()).places || []).map(p => ({ source: 'google', source_id: p.id, name: p.displayName?.text, cuisine: p.primaryTypeDisplayName?.text || '',
    address: p.formattedAddress, lat: p.location?.latitude, lon: p.location?.longitude, website: p.websiteUri, phone: p.nationalPhoneNumber || null })).filter(x => x.name && x.website);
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
    // Gift cards, catering, jobs, reservations and loyalty pages are never the ordering page.
    if (/gift|e-?card|cater|career|jobs?\b|reserv|resy\.com|opentable|exploretock|events?\b|merch|loyalty|rewards|donat|franchis/i.test(href + ' ' + text)) continue;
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
const progress = (ref, info) => sql`UPDATE agent_runs SET check_result = coalesce(check_result, '{}'::jsonb) || ${JSON.stringify(info)}::jsonb
                                    WHERE run_kind = 'discovery' AND run_ref = ${ref}`.catch(() => {});

// Starts a background search: every restaurant within the radius that has online ordering on its own site is
// added with its information, and its menu (with options) is read. Returns at once; follow it with discoveryStatus().
//   mode 'all' = add every one with online ordering, 'closest' = add the closest `addCount`, 'none' = only list them
//   showOnKiosk = put each restaurant on this location's kiosk once its menu has been read cleanly AND the ordering
//                 agent passed its checkout test there (restaurants it can't order from are never shown)
export async function startDiscovery(locationId, { radius = 1609, limit = 100, mode = 'all', addCount = 5, showOnKiosk = false } = {}) {
  const [loc] = await sql`SELECT * FROM locations WHERE id = ${locationId}`;
  if (!loc) throw new Error('Unknown location');
  const [busy] = await sql`SELECT run_ref FROM agent_runs WHERE run_kind = 'discovery' AND restaurant = ${loc.id} AND status = 'running' AND started_at > now() - interval '6 hours'`;
  if (busy) throw new Error('A search is already running for this location');
  const [recent] = await sql`SELECT started_at FROM agent_runs WHERE run_kind = 'discovery' AND restaurant = ${loc.id}
                             AND started_at > now() - make_interval(mins => ${DISCOVERY_COOLDOWN_MIN}) ORDER BY started_at DESC LIMIT 1`;
  if (recent) throw new Error(`A search for this location ran ${Math.max(1, Math.round((Date.now() - new Date(recent.started_at)) / 60000))} min ago. Wait ${DISCOVERY_COOLDOWN_MIN} minutes between searches.`);
  const ref = 'd' + randomUUID().replace(/-/g, '').slice(0, 16);
  await sql`INSERT INTO agent_runs (run_kind, run_ref, attempt, restaurant, status, check_result)
            VALUES ('discovery', ${ref}, 1, ${loc.id}, 'running', ${JSON.stringify({ stage: 'Finding restaurants on the map', radius_m: radius, mode, show_on_kiosk: showOnKiosk })}::jsonb)`;
  runDiscovery(loc, ref, { radius, limit, mode, addCount, showOnKiosk }).catch(async e => {
    await sql`UPDATE agent_runs SET status = 'error', finished_at = now(), check_result = coalesce(check_result, '{}'::jsonb) || ${JSON.stringify({ error: e.message, stage: 'Stopped' })}::jsonb
              WHERE run_kind = 'discovery' AND run_ref = ${ref}`.catch(() => {});
  });
  return { run_ref: ref };
}

export async function discoveryStatus(locationId) {
  const [r] = await sql`SELECT run_ref, status, started_at, finished_at, check_result FROM agent_runs
                        WHERE run_kind = 'discovery' AND restaurant = ${locationId} ORDER BY started_at DESC LIMIT 1`;
  return r || null;
}

async function runDiscovery(loc, ref, { radius, limit, mode, addCount, showOnKiosk }) {
  const audit = auditor(ref);
  const { lat, lon } = await geocode(loc, audit);
  let found = process.env.GOOGLE_PLACES_API_KEY ? await fromGoogle(lat, lon, radius, audit) : await fromOsm(lat, lon, radius, audit);
  const seen = new Set();
  found = found.map(c => ({ ...c, distance_m: meters(lat, lon, c.lat, c.lon) })).filter(c => c.distance_m <= radius * 1.05)
    .sort((a, b) => a.distance_m - b.distance_m)
    .filter(c => { const k = c.name.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, limit);
  await progress(ref, { stage: 'Checking websites for online ordering', found: found.length, checked: 0 });
  let checkedN = 0;
  const checked = await pool(found, 4, async c => {
    const r = { ...c, ...(await findOrdering(c, audit)) };
    if (++checkedN % 5 === 0) await progress(ref, { checked: checkedN });
    return r;
  });
  for (const c of checked) {
    if (c.ordering_url && checkOrderingUrl(c.ordering_url)) Object.assign(c, { status: 'marketplace_only', ordering_url: null, note: checkOrderingUrl(c.ordering_url) });
    await sql`
      INSERT INTO restaurant_candidates (location_id, source, source_id, name, cuisine, address, lat, lon, distance_m, website, ordering_url, ordering_platform, status, note, run_ref, checked_at, phone, opening_hours)
      VALUES (${loc.id}, ${c.source}, ${c.source_id}, ${c.name}, ${c.cuisine || null}, ${c.address}, ${c.lat}, ${c.lon}, ${c.distance_m}, ${c.website},
              ${c.ordering_url || null}, ${c.platform || null}, ${c.status}, ${c.note || null}, ${ref}, now(), ${c.phone || null}, ${c.opening_hours || null})
      ON CONFLICT (location_id, source, source_id) DO UPDATE SET name = EXCLUDED.name, cuisine = EXCLUDED.cuisine, address = EXCLUDED.address,
        distance_m = EXCLUDED.distance_m, website = EXCLUDED.website, ordering_url = EXCLUDED.ordering_url, ordering_platform = EXCLUDED.ordering_platform,
        status = CASE WHEN restaurant_candidates.status = 'dismissed' THEN 'dismissed'
                      WHEN restaurant_candidates.status = 'added' AND EXCLUDED.ordering_url IS NOT NULL THEN 'added'
                      ELSE EXCLUDED.status END,
        note = EXCLUDED.note, run_ref = EXCLUDED.run_ref, checked_at = now(), phone = EXCLUDED.phone, opening_hours = EXCLUDED.opening_hours`;
  }
  // A discovered restaurant whose website no longer has online ordering loses its (stale) ordering link.
  await sql`UPDATE restaurants r SET ordering_url = NULL FROM restaurant_candidates c
            WHERE c.run_ref = ${ref} AND c.restaurant_idx = r.idx AND c.ordering_url IS NULL AND r.source = 'discovered'`;
  const withOrdering = checked.filter(c => c.status === 'found').length;
  const toAdd = mode === 'none' ? [] : await sql`
    SELECT id FROM restaurant_candidates WHERE location_id = ${loc.id} AND run_ref = ${ref} AND status IN ('found', 'added')
    ORDER BY distance_m LIMIT ${mode === 'all' ? 1000 : addCount}`;
  await progress(ref, { stage: toAdd.length ? 'Reading menus' : 'Done', found: checked.length, with_ordering: withOrdering, to_add: toAdd.length, menus_done: 0, menus_ok: 0, on_kiosk: 0 });
  let done = 0, okN = 0, kiosk = 0, agentN = 0;
  for (const t of toAdd) {
    const r = await addCandidate(t.id, { wait: true, showOnKiosk, locationId: loc.id });
    done++; if (r.menu_ok) okN++; if (r.on_kiosk) kiosk++; if (r.agent_ok) agentN++;
    await progress(ref, { menus_done: done, menus_ok: okN, agent_ok: agentN, on_kiosk: kiosk, current: r.name || null });
  }
  await sql`UPDATE agent_runs SET status = 'done', finished_at = now(),
              check_result = coalesce(check_result, '{}'::jsonb) || ${JSON.stringify({ stage: 'Done', current: null })}::jsonb
            WHERE run_kind = 'discovery' AND run_ref = ${ref}`;
}

// Same place already known? Match by ordering page, website, or the same name within ~150 m.
async function existingRestaurant(c) {
  const host = u => { try { return new URL(u).hostname.replace(/^www\./, '') + new URL(u).pathname.replace(/\/$/, ''); } catch { return null; } };
  const rows = await sql`SELECT idx, name, ordering_url, website, lat, lon FROM restaurants`;
  const n = x => String(x || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return rows.find(r => (c.ordering_url && host(r.ordering_url) === host(c.ordering_url))
    || (c.website && r.website && host(r.website) === host(c.website))
    || (n(r.name) === n(c.name) && (!Number.isFinite(r.lat) || meters(r.lat, r.lon, c.lat, c.lon) < 150))) || null;
}

// Adds a discovered restaurant (or links it to the one already known) with its information, then reads its menu.
// With { wait: true } it waits for the menu; with showOnKiosk it then puts the restaurant on the location's kiosk,
// but only if the menu was read cleanly (published, and options read or the site has none).
export async function addCandidate(id, { wait = false, showOnKiosk = false, locationId = null } = {}) {
  const [c] = await sql`SELECT * FROM restaurant_candidates WHERE id = ${id}`;
  if (!c) return { error: 'Unknown candidate' };
  if (!c.ordering_url) return { error: 'No online ordering link for ' + c.name };
  const bad = checkOrderingUrl(c.ordering_url);
  if (bad) return { error: bad };
  let idx = c.restaurant_idx;
  if (idx == null) {
    const known = await existingRestaurant(c);
    if (known) {
      idx = known.idx;
      // Links found by discovery are refreshed; links typed in by a person are kept.
      await sql`UPDATE restaurants SET ordering_url = CASE WHEN source = 'discovered' THEN ${c.ordering_url} ELSE coalesce(ordering_url, ${c.ordering_url}) END, website = coalesce(website, ${c.website}),
                  cuisine = coalesce(cuisine, ${c.cuisine}), phone = coalesce(phone, ${c.phone}), opening_hours = coalesce(opening_hours, ${c.opening_hours}),
                  lat = coalesce(lat, ${c.lat}), lon = coalesce(lon, ${c.lon}) WHERE idx = ${idx}`;
    } else {
      const [r] = await sql`INSERT INTO restaurants (idx, name, address, ordering_url, website, lat, lon, source, cuisine, phone, opening_hours)
        VALUES ((SELECT coalesce(max(idx), -1) + 1 FROM restaurants WHERE idx < 900), ${c.name}, ${c.address}, ${c.ordering_url}, ${c.website}, ${c.lat}, ${c.lon},
                'discovered', ${c.cuisine}, ${c.phone}, ${c.opening_hours}) RETURNING idx`;
      idx = r.idx;
    }
    await sql`UPDATE restaurant_candidates SET status = 'added', restaurant_idx = ${idx} WHERE id = ${id}`;
  }
  const [row] = await sql`SELECT menu_version, menu_published_at FROM restaurants WHERE idx = ${idx}`;
  const fresh = row?.menu_version && row.menu_published_at > new Date(Date.now() - 12 * 3600e3);
  const refresh = fresh ? { ok: true, cached: true } : await requestMenuRefresh(idx, { wait });
  const menuOk = !!refresh.ok && !refresh.pending;
  const clean = menuOk && (refresh.cached || !(refresh.notes || []).some(n => /could not be opened/.test(n)));
  await sql`UPDATE restaurant_candidates SET menu_status = ${menuOk ? 'ok' : refresh.pending ? 'reading' : 'error'},
              menu_note = ${(refresh.ok ? (refresh.cached ? 'Menu read in the last 12 hours' : (refresh.notes || []).join(' ')) : refresh.error || '').slice(0, 500) || null} WHERE id = ${id}`;
  // Only restaurants the ordering agent can actually check out at are offered: test it now (dry run, no payment).
  let agent = null;
  if (clean) {
    const { runCheckoutTest } = await import('./_agentcheck.js');
    agent = await runCheckoutTest(idx).catch(e => ({ ok: false, note: 'Checkout test failed to run: ' + e.message }));
    await sql`UPDATE restaurant_candidates SET agent_status = ${agent.ok ? 'ready' : 'not_orderable'}, agent_note = ${(agent.note || '').slice(0, 400)} WHERE id = ${id}`;
  }
  let onKiosk = false;
  if (showOnKiosk && clean && agent?.ok && locationId) {
    const [l] = await sql`SELECT restaurants FROM locations WHERE id = ${locationId}`;
    const list = l?.restaurants || [];
    if (!list.some(x => x.r === idx)) {
      const drops = list[0]?.drops || [];
      await sql`UPDATE locations SET restaurants = ${JSON.stringify([...list, { r: idx, drops }])}::jsonb, updated_at = now() WHERE id = ${locationId}`;
    }
    onKiosk = true;
  }
  return { idx, name: c.name, menu: menuOk ? 'published' : refresh.pending ? 'requested' : refresh.error, menu_ok: menuOk, agent_ok: !!agent?.ok, agent_note: agent?.note || null, on_kiosk: onKiosk };
}
