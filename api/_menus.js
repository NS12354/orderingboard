// Menu creation webhook: ask the external menu workflow for a restaurant's menu, validate it, publish it.
// Contract: docs/WEBHOOKS.md. If a refresh fails, the last valid menu stays published and the error is
// stored on the restaurant row (shown in the dashboard).
import { createHash, randomUUID } from 'node:crypto';
import { sql } from './_db.js';
import { menuWebhook, SITE } from './_mode.js';
import { sign } from './_sign.js';
import { startRun, finishRun, recordSteps, cleanSteps } from './_audit.js';

const KINDS = new Set(['entree', 'side', 'drink', 'dessert', 'other']);
const REFRESH_TIMEOUT_MIN = 30;
// Marketplace apps forbid automated ordering; menus/orders must come from the restaurant's own ordering site.
const MARKETPLACES = /(^|\.)(ubereats\.com|uber\.com|doordash\.com|grubhub\.com|postmates\.com|seamless\.com)$/i;

export function checkOrderingUrl(u) {
  let url;
  try { url = new URL(String(u || '')); } catch { return 'Enter a full https:// ordering URL'; }
  if (url.protocol !== 'https:') return 'Ordering URL must start with https://';
  if (MARKETPLACES.test(url.hostname)) return 'Use the restaurant’s own ordering site, not a delivery marketplace (their terms forbid automated ordering)';
  return null;
}

const isStr = (v, max, min = 1) => typeof v === 'string' && v.trim().length >= min && v.length <= max;
const isPrice = (v, max) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max && Math.abs(Math.round(v * 100) - v * 100) < 1e-6;
const isHttps = v => v == null || (typeof v === 'string' && /^https:\/\/\S+$/.test(v) && v.length <= 500);

// Validates a menu from the webhook and converts it to the kiosk's restaurant shape.
// Returns { errors: [...] } or { menu, version, items }.
export function validateMenu(data, existing = {}) {
  const errors = [];
  const err = m => { if (errors.length < 15) errors.push(m); };
  if (!data || typeof data !== 'object') return { errors: ['Response has no menu object'] };
  if (data.currency != null && data.currency !== 'USD') err('currency must be "USD"');
  if (!Array.isArray(data.categories) || !data.categories.length) return { errors: ['menu.categories must be a non-empty array'] };
  if (data.categories.length > 40) err('Too many categories (max 40)');
  const info = data.restaurant && typeof data.restaurant === 'object' ? data.restaurant : {};
  if (!isHttps(info.image_url)) err('restaurant.image_url must be an https URL');
  if (!isHttps(info.logo_url)) err('restaurant.logo_url must be an https URL');
  if (info.brand_color != null && !/^#[0-9a-f]{6}$/i.test(info.brand_color)) err('restaurant.brand_color must be a #rrggbb color');
  if (info.brand_font != null && !/^[\w .'-]{1,40}$/.test(info.brand_font)) err('restaurant.brand_font must be a font name');

  const ids = new Set();
  const items = [], cats = [];
  let total = 0;
  data.categories.slice(0, 40).forEach((c, ci) => {
    const where = `categories[${ci}]`;
    if (!isStr(c?.name, 60)) return err(`${where}.name is missing or too long`);
    if (['featured items', 'all items'].includes(c.name.trim().toLowerCase())) return err(`${where}.name "${c.name}" is reserved`);
    if (!Array.isArray(c.items)) return err(`${where}.items must be an array`);
    let shown = 0;
    c.items.forEach((it, ii) => {
      const w = `${where}.items[${ii}]`;
      total++;
      if (total > 400) { if (total === 401) err('Too many items (max 400)'); return; }
      if (!isStr(it?.id, 80)) return err(`${w}.id is required`);
      if (ids.has(it.id)) return err(`${w}.id "${it.id}" is duplicated`);
      ids.add(it.id);
      if (!isStr(it.name, 120)) return err(`${w}.name is missing or too long`);
      if (it.description != null && !isStr(it.description, 300, 0)) err(`${w}.description is too long`);
      if (!isPrice(it.base_price, 500)) err(`${w}.base_price must be a dollar amount 0–500 with at most 2 decimals`);
      if (!KINDS.has(it.kind)) err(`${w}.kind must be one of ${[...KINDS].join(', ')}`);
      if (typeof it.available !== 'boolean') err(`${w}.available must be true or false`);
      if (!isHttps(it.image_url)) err(`${w}.image_url must be an https URL`);
      const groups = it.modifier_groups ?? [];
      if (!Array.isArray(groups) || groups.length > 15) return err(`${w}.modifier_groups must be an array (max 15)`);
      const g = [];
      groups.forEach((gr, gi) => {
        const gw = `${w}.modifier_groups[${gi}]`;
        if (!isStr(gr?.name, 60)) return err(`${gw}.name is missing`);
        if (typeof gr.required !== 'boolean') err(`${gw}.required must be true or false`);
        if (!Array.isArray(gr.options) || !gr.options.length || gr.options.length > 40) return err(`${gw}.options must have 1–40 options`);
        const opts = [];
        gr.options.forEach((o, oi) => {
          if (!isStr(o?.name, 80)) return err(`${gw}.options[${oi}].name is missing`);
          if (!isPrice(o.price ?? 0, 100)) return err(`${gw}.options[${oi}].price must be 0–100`);
          // A pre-selected (default) option is part of the item's price, so it never adds to the price.
          const pic = typeof o.image_url === 'string' && /^https:\/\/\S+$/.test(o.image_url) && o.image_url.length < 500 ? { i: o.image_url } : {}; // the option's own photo (e.g. ingredient tiles)
          if (o.available !== false) opts.push(o.default === true ? { name: o.name.trim(), price: 0, d: 1, ...pic } : { name: o.name.trim(), price: o.price ?? 0, ...pic });
        });
        const max = gr.max_select ?? 1;
        if (!Number.isInteger(max) || max < 1 || max > gr.options.length) err(`${gw}.max_select must be 1–${gr.options.length}`);
        const min = gr.min_select ?? (gr.required ? 1 : 0);
        if (opts.filter(o => o.d).length > max) err(`${gw} has more default options than max_select`);
        if (!Number.isInteger(min) || min < 0 || min > max) err(`${gw}.min_select must be 0–max_select`);
        if (min > 0 && opts.length < min && it.available) err(`${gw} needs ${min} choice(s) but has only ${opts.length} available`);
        if (opts.length) {
          const cap = Math.min(max, opts.length);
          g.push({ name: gr.name.trim(), required: min > 0, min: Math.min(min, cap), max: cap, options: opts });
        }
      });
      if (it.available === true) {
        shown++;
        items.push([it.name.trim(), it.base_price, (it.description || '').trim(), c.name.trim(), it.image_url || null,
                    { k: it.kind, id: it.id, ...(g.length ? { g } : {}) }]);
      }
    });
    if (shown) cats.push(c.name.trim());
  });
  if (!items.length) err('Menu has no available items');
  if (errors.length) return { errors };

  // Featured: entrées with a real photo first, so the kiosk card shows an actual dish from this restaurant.
  const idxs = items.map((_, j) => j);
  const rank = j => (items[j][5].k === 'entree' ? 0 : 2) + (items[j][4] ? 0 : 1);
  const featured = [...idxs].sort((a, b) => rank(a) - rank(b) || a - b).slice(0, 4);
  const dish = items[featured[0]];
  const menu = {
    name: existing.name, type: info.cuisine || existing.type || 'Restaurant',
    img: existing.img && existing.img !== 'lobby' ? existing.img : 'lobby',
    // Card image: a photo of the featured dish, else the restaurant's own image, else its logo.
    imgUrl: (dish && dish[4]) || info.image_url || info.logo_url || null,
    imgIsLogo: !(dish && dish[4]) && !info.image_url && !!info.logo_url,
    logoUrl: info.logo_url || null,
    // Brand look on the kiosk: the restaurant's color (with readable text on it) and typeface.
    brandColor: info.brand_color || null,
    brandInk: info.brand_color ? (() => { const n = parseInt(info.brand_color.slice(1), 16), l = (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255; return l > 0.6 ? '#111111' : '#ffffff'; })() : null,
    brandFont: info.brand_font || null,
    time: '', rating: '', ratings: '', // only verified, current information is shown on the kiosk
    address: existing.address || '', lat: existing.lat ?? null, lon: existing.lon ?? null, hours: existing.hours || null, desc: info.description || existing.desc || '',
    categories: ['Featured items', 'All items', ...cats], items, featured, source: existing.source || '',
  };
  const version = createHash('sha256').update(JSON.stringify(menu)).digest('hex').slice(0, 12);
  return { menu, version, items: items.length };
}

async function staticInfo(idx) {
  const { buildCatalog } = await import('./_menu.js');
  const R = buildCatalog([]).R;
  const r = R[idx];
  return r ? { name: r.name, type: r.type, img: r.img, time: r.time, rating: r.rating, ratings: r.ratings, address: r.address, desc: r.desc, source: r.source } : {};
}

// Validate + publish a menu for a refresh request. A failed validation keeps the previous menu.
export async function publishMenu(idx, requestId, data) {
  const [row] = await sql`SELECT * FROM restaurants WHERE idx = ${idx}`;
  if (!row) return { ok: false, error: 'Unknown restaurant' };
  if (requestId && row.refresh_request_id !== requestId) return { ok: false, error: 'Stale or unknown request_id', stale: true };
  const existing = { ...(await staticInfo(idx)), ...(row.cuisine ? { type: row.cuisine.replace(/\b\w/g, ch => ch.toUpperCase()) } : {}), ...(row.menu ? { img: row.menu.img, imgUrl: row.menu.imgUrl, time: row.menu.time, rating: row.menu.rating, ratings: row.menu.ratings } : {}),
                     name: row.name, address: row.address || undefined, lat: row.lat, lon: row.lon, hours: row.hours || null, source: row.ordering_url || undefined };
  const v = validateMenu(data, existing);
  if (v.errors) {
    const msg = 'Menu rejected: ' + v.errors.join('; ');
    await sql`UPDATE restaurants SET refresh_status = 'error', refresh_error = ${msg.slice(0, 2000)}, updated_at = now() WHERE idx = ${idx}`;
    if (requestId) await finishRun('menu', requestId, 1, 'rejected');
    return { ok: false, error: msg };
  }
  if (requestId) await finishRun('menu', requestId, 1, 'published');
  await sql`UPDATE restaurants SET menu = ${JSON.stringify(v.menu)}::jsonb, menu_version = ${v.version}, menu_published_at = now(),
            refresh_status = 'ok', refresh_error = NULL, updated_at = now() WHERE idx = ${idx}`;
  return { ok: true, version: v.version, items: v.items };
}

async function fail(idx, msg, requestId) {
  await sql`UPDATE restaurants SET refresh_status = 'error', refresh_error = ${String(msg).slice(0, 2000)}, updated_at = now() WHERE idx = ${idx}`;
  if (requestId) await finishRun('menu', requestId, 1, 'error');
  return { ok: false, error: msg };
}

// Called by the admin dashboard. Sync responses are published immediately; a 202 means the workflow will
// call /api/menu-callback later with the same request_id.
export async function requestMenuRefresh(idx, opts = {}) {
  const hook = menuWebhook();
  const [row] = await sql`SELECT r.*, (SELECT json_agg(json_build_object('id', l.id, 'name', l.name, 'address', l.address, 'timezone', l.timezone))
                                       FROM locations l WHERE l.restaurants @> ${JSON.stringify([{ r: idx }])}::jsonb) AS kiosk_locations
                          FROM restaurants r WHERE r.idx = ${idx}`;
  if (!row) return { ok: false, error: 'Unknown restaurant' };
  if (!row.ordering_url) return fail(idx, 'Add an ordering URL first');
  const bad = checkOrderingUrl(row.ordering_url);
  if (bad) return fail(idx, bad);
  // No external menu workflow configured -> the built-in reader builds the menu from the restaurant's own
  // ordering site + company website. Test URLs (example.com / "mock-") still go to the mock workflow.
  const testUrl = /^https:\/\/([a-z0-9-]+\.)*example\.com\//i.test(row.ordering_url) || row.ordering_url.includes('mock-');
  const builtIn = !process.env.MENU_WEBHOOK_URL && !process.env.MENU_WEBHOOK_URL_TEST && !testUrl;
  if (!builtIn && (!hook.url || !hook.secret)) return fail(idx, `Menu webhook is not configured (${hook.live ? 'MENU_WEBHOOK_URL' : 'test mode'} / MENU_WEBHOOK_SECRET)`);

  // Rate limits: one refresh at a time per restaurant, and not more than once every MENU_REFRESH_COOLDOWN_MIN.
  const cooldown = Number(process.env.MENU_REFRESH_COOLDOWN_MIN) || 5;
  if (row.refresh_status === 'queued' || (row.refresh_status === 'refreshing' && row.refresh_requested_at > new Date(Date.now() - 15 * 60e3))) return { ok: false, error: 'A refresh is already running or queued for this restaurant' };
  if (!testUrl && row.refresh_requested_at > new Date(Date.now() - cooldown * 60e3))
    return { ok: false, error: `Refreshed less than ${cooldown} minutes ago. Please wait before refreshing again (protects the restaurant’s site from too many requests).` };

  const requestId = randomUUID();
  await sql`UPDATE restaurants SET refresh_status = 'refreshing', refresh_request_id = ${requestId}, refresh_requested_at = now(), updated_at = now() WHERE idx = ${idx}`;
  await startRun({ kind: 'menu', ref: requestId, restaurant: idx, orderingUrl: row.ordering_url });
  const body = JSON.stringify({
    type: 'menu.create', version: 1, request_id: requestId, test_mode: !hook.live,
    restaurant: { id: idx, name: row.name, address: row.address },
    ordering_url: row.ordering_url,
    kiosk_locations: row.kiosk_locations || [],
    callback_url: `${SITE()}/api/menu-callback`,
  });
  if (builtIn) {
    // Reading every item's options takes minutes, so it runs in the background; the dashboard shows progress.
    // Reads run one at a time: it waits as 'queued', and its timeout only starts when it actually begins.
    await sql`UPDATE restaurants SET refresh_status = 'queued', refresh_progress = 'Waiting for another menu read to finish' WHERE idx = ${idx} AND refresh_request_id = ${requestId}`;
    const job = runReader(idx, requestId, row);
    if (opts.wait) return job;
    job.catch(e => console.error('menu reader', idx, e.message));
    return { ok: true, pending: true, request_id: requestId, message: 'Reading the menu and every item’s options. This takes a few minutes.' };
  }
  let res, data;
  try {
    res = await fetch(hook.url, {
      method: 'POST', body, signal: AbortSignal.timeout(110_000),
      headers: { 'Content-Type': 'application/json', 'X-Lobby-Signature': sign(body, hook.secret), 'Idempotency-Key': requestId },
    });
    data = await res.json().catch(() => null);
  } catch (e) {
    return fail(idx, `Menu webhook did not respond (${e.name === 'TimeoutError' ? 'timed out' : e.message}). Previous menu kept.`, requestId);
  }
  if (data?.steps != null) await saveMenuSteps(requestId, data.steps);
  if (res.status === 202 || data?.status === 'accepted') return { ok: true, pending: true, request_id: requestId };
  if (!res.ok) return fail(idx, `Menu webhook returned HTTP ${res.status}${data?.error ? ': ' + String(data.error).slice(0, 300) : ''}. Previous menu kept.`, requestId);
  if (data?.status === 'error') return fail(idx, `Menu workflow error: ${String(data.error || 'unknown').slice(0, 300)}. Previous menu kept.`, requestId);
  return publishMenu(idx, requestId, data?.menu);
}

// Refreshes still waiting on a callback for too long become errors (last menu stays published).
export async function sweepMenuRefreshes() {
  await sql`UPDATE restaurants SET refresh_status = 'error',
              refresh_error = ${`No menu received within ${REFRESH_TIMEOUT_MIN} minutes. Previous menu kept.`}, updated_at = now()
            WHERE refresh_status = 'refreshing' AND refresh_requested_at < now() - make_interval(mins => ${REFRESH_TIMEOUT_MIN})`;
}

// Steps reported by the menu agent (in a sync response, an agent.steps callback, or the menu.result callback).
export async function saveMenuSteps(requestId, steps) {
  const c = cleanSteps(steps);
  if (c.error) return { error: c.error };
  const [run] = await sql`SELECT 1 FROM agent_runs WHERE run_kind = 'menu' AND run_ref = ${requestId}`;
  if (!run) return { error: 'Unknown request_id' };
  return { recorded: await recordSteps('menu', requestId, 1, c.steps) };
}

async function runReader(idx, requestId, row) {
  let out;
  const progress = (done, total) => sql`UPDATE restaurants SET refresh_progress = ${`Reading options: ${done} of ${total} items`}
                                        WHERE idx = ${idx} AND refresh_request_id = ${requestId}`.catch(() => {});
  try {
    const { readMenu } = await import('./_menureader.js');
    out = await readMenu({ orderingUrl: row.ordering_url, website: row.website, onProgress: progress,
      onStart: () => sql`UPDATE restaurants SET refresh_status = 'refreshing', refresh_requested_at = now(), refresh_progress = 'Opening the ordering page', refresh_error = NULL
                         WHERE idx = ${idx} AND refresh_request_id = ${requestId}`.catch(() => {}) });
  } catch (e) {
    await sql`UPDATE restaurants SET refresh_progress = NULL WHERE idx = ${idx}`;
    return fail(idx, `Menu reader could not read ${row.ordering_url}: ${e.message}. Previous menu kept.`, requestId);
  }
  await saveMenuSteps(requestId, out.steps);
  // Use the restaurant's real address from its own ordering page, confirmed on the map. If the page doesn't show a
  // street address, look the restaurant up by name near what we know (e.g. "sweetgreen, Mission Rock").
  if (!out.address && !/\d/.test(row.address || '')) out.address = await findAddressByName(row.name, row.address).catch(() => null);
  if (out.address) {
    // The address comes from the restaurant's own page, so it is kept even if the map doesn't know the street yet
    // (e.g. newly renamed streets). Coordinates (for the kiosk's distance) fall back to name + ZIP, then the street.
    const zip = (out.address.match(/\b\d{5}\b/) || [])[0];
    const noNum = out.address.replace(/^\s*\d+[a-z]?\s+/i, '');
    let geo = await verifyAddress(out.address).catch(() => null);
    if (!geo && zip) geo = await verifyAddress(`${row.name}, ${zip}`).catch(() => null);
    if (!geo) geo = await verifyAddress(noNum).catch(() => null);
    if (geo && zip && !String(geo.place).includes(zip) && !String(geo.place).includes('San Francisco')) geo = null; // wrong area
    // Branch check: the ordering page must be for THIS restaurant, not another branch of the same brand.
    if (geo && Number.isFinite(row.lat) && Number.isFinite(row.lon)) {
      const R = 6371e3, t = x => x * Math.PI / 180;
      const d = 2 * R * Math.asin(Math.sqrt(Math.sin(t(geo.lat - row.lat) / 2) ** 2 + Math.cos(t(row.lat)) * Math.cos(t(geo.lat)) * Math.sin(t(geo.lon - row.lon) / 2) ** 2));
      if (d > 1600) {
        await sql`UPDATE restaurants SET refresh_progress = NULL WHERE idx = ${idx}`;
        return fail(idx, `This ordering page is for another branch (${out.address}, ${(d / 1609.344).toFixed(1)} mi from this restaurant). Set the ordering link for this location. Previous menu kept.`, requestId);
      }
    }
    await sql`UPDATE restaurants SET address = ${out.address}, lat = ${geo?.lat ?? null}, lon = ${geo?.lon ?? null} WHERE idx = ${idx}`;
    await recordSteps('menu', requestId, 1, [{ seq: out.steps.length + 1, step_ts: new Date().toISOString(), action: 'fetch', url: null, host: null,
      target: geo ? 'Address confirmed on the map: ' + out.address : 'Address found but not confirmed on the map: ' + out.address,
      item_id: null, item_name: null, modifier: null, quantity: null, result: geo ? 'ok' : 'error', screenshot_url: null, detail: geo }]);
  }
  // Opening hours, so the kiosk only takes orders while the restaurant is open.
  const [fresh] = await sql`SELECT * FROM restaurants WHERE idx = ${idx}`;
  const hrs = await findHours(fresh, out.hours).catch(() => null);
  if (hrs) await sql`UPDATE restaurants SET hours = ${JSON.stringify(hrs.hours)}::jsonb, hours_text = ${hrs.text}, hours_source = ${hrs.source} WHERE idx = ${idx}`;
  const pub = await publishMenu(idx, requestId, out.menu);
  await sql`UPDATE restaurants SET refresh_progress = ${pub.ok ? out.notes.join(' ') : null} WHERE idx = ${idx}`;
  return pub.ok ? { ...pub, notes: out.notes, stats: out.stats } : pub;
}

// A refresh that was running when the dashboard stopped can't finish: mark it so it can be run again.
export async function abandonInterruptedRefreshes() {
  await sql`UPDATE restaurants SET refresh_status = 'error', refresh_progress = NULL,
              refresh_error = 'Interrupted because the dashboard restarted. Previous menu kept; refresh again.'
            WHERE refresh_status IN ('refreshing', 'queued')`;
}

// Confirms a street address is a real place (OpenStreetMap Nominatim, 1 request per second as its policy asks).
export async function verifyAddress(address) {
  const { politeWait, noteResponse } = await import('./_polite.js');
  const u = 'https://nominatim.openstreetmap.org/search?format=json&limit=1&countrycodes=us&q=' + encodeURIComponent(address);
  await politeWait(u, 1100);
  const r = await fetch(u, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'orderingboard-discovery/1.0 (lobby kiosk restaurant finder)' } });
  noteResponse(u, r.status, r.headers.get('retry-after'));
  const hit = r.ok ? (await r.json())[0] : null;
  return hit ? { lat: +hit.lat, lon: +hit.lon, place: hit.display_name } : null;
}

// Finds a restaurant's street address by name on OpenStreetMap (e.g. "sweetgreen" + "Mission Rock, San Francisco").
export async function findAddressByName(name, hint) {
  const { politeWait } = await import('./_polite.js');
  const q = [name, hint].filter(Boolean).join(', ');
  const u = 'https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&limit=3&countrycodes=us&q=' + encodeURIComponent(q);
  await politeWait(u, 1100);
  const r = await fetch(u, { signal: AbortSignal.timeout(10000), headers: { 'User-Agent': 'orderingboard-discovery/1.0 (lobby kiosk restaurant finder)' } });
  if (!r.ok) return null;
  const hit = (await r.json()).find(h => h.address?.house_number && h.address?.road && /restaurant|fast_food|cafe|food/.test(h.type + ' ' + h.class));
  if (!hit) return null;
  const a = hit.address;
  return `${a.house_number} ${a.road}, ${a.city || a.town || a.village || ''}, ${a['ISO3166-2-lvl4']?.split('-')[1] || a.state || ''} ${a.postcode || ''}`.replace(/\s+,/g, ',').replace(/\s+/g, ' ').trim();
}

// Opening hours for a restaurant: its own pages first (read by the menu reader), then its website's structured
// data, then OpenStreetMap near its location. Hours typed in the dashboard (hours_manual) always win.
export async function findHours(row, fromReader) {
  const { parseHours } = await import('./_hours.js');
  if (row.hours_manual) { const h = parseHours(row.hours_manual); if (h) return { hours: h, text: row.hours_manual, source: 'set in dashboard' }; }
  if (fromReader?.text) { const h = parseHours(fromReader.text); if (h) return { hours: h, text: fromReader.text.slice(0, 300), source: fromReader.source }; }
  const { politeWait } = await import('./_polite.js');
  if (row.website) {
    try {
      await politeWait(row.website);
      const html = await (await fetch(row.website, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (menu reader)' } })).text();
      const spec = [...html.matchAll(/"openingHours(?:Specification)?"\s*:\s*(\[[^\]]*\]|"[^"]*"|\{[^}]*\})/g)].map(m => m[1]).join(' ');
      const txt = spec.replace(/"dayOfWeek"\s*:\s*\[?"?(?:https?:\/\/schema\.org\/)?(\w+)"?\]?[^}]*?"opens"\s*:\s*"([\d:]+)"[^}]*?"closes"\s*:\s*"([\d:]+)"/g, '$1 $2-$3; ').replace(/[\[\]{}"]/g, ' ');
      const h = parseHours(txt);
      if (h) return { hours: h, text: txt.trim().slice(0, 300), source: 'website' };
    } catch {}
  }
  // The restaurant's own site text in its page source (e.g. Square sites keep "WEDNESDAY - SUNDAY 5PM-9:30PM" in page data).
  for (const u of [row.ordering_url, row.website].filter(Boolean)) {
    try {
      await politeWait(u);
      const raw = await (await fetch(u, { signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (menu reader)' } })).text();
      const txt = raw.replace(/<[^>]+>/g, ' ').replace(/\\n|\\u[0-9a-f]{4}|["{}\[\],]|insert|attributes|bold|true/gi, ' ').replace(/\s+/g, ' ');
      // Every "days + times" line (lunch AND dinner sessions), combined; specials and happy hours are skipped.
      const RX = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s*(-|–|to|through|&|and)\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?[\s:]*\d{1,2}(:\d{2})?\s*(am|pm)\s*(-|–|to)\s*\d{1,2}(:\d{2})?\s*(am|pm)/gi;
      const lines = [...txt.matchAll(RX)].filter(m => !/special|happy hour|brunch|delivery/i.test(txt.slice(Math.max(0, m.index - 60), m.index)))
        .map(m => m[0].replace(/[\s:]+(?=\d)/, ' ')).filter((x, i, a) => a.indexOf(x) === i).slice(0, 8);
      if (lines.length) {
        const h = parseHours(lines.join('; '));
        if (h) return { hours: h, text: lines.join('; '), source: 'restaurant site' };
      }
    } catch {}
  }
  if (Number.isFinite(row.lat) && Number.isFinite(row.lon)) {
    try {
      const q = `[out:json][timeout:20];nwr(around:120,${row.lat},${row.lon})["opening_hours"]["name"];out tags 40;`;
      for (const host of ['https://overpass-api.de', 'https://overpass.private.coffee', 'https://overpass.kumi.systems']) {
        const u = host + '/api/interpreter?data=' + encodeURIComponent(q);
        await politeWait(u, 1100);
        const r = await fetch(u, { signal: AbortSignal.timeout(30000), headers: { 'User-Agent': 'orderingboard-discovery/1.0 (lobby kiosk restaurant finder)' } }).catch(() => null);
        if (!r || !r.ok) continue;
        const n = s => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        const key = n(row.name).slice(0, 6);
        const hit = (await r.json()).elements.find(e => n(e.tags.name).includes(key) || key.includes(n(e.tags.name).slice(0, 6)));
        if (hit) { const h = parseHours(hit.tags.opening_hours); if (h) return { hours: h, text: hit.tags.opening_hours, source: 'OpenStreetMap' }; }
        break;
      }
    } catch {}
  }
  return null;
}

// Saves opening hours on the restaurant and its published menu immediately (no menu re-read). Kiosks pick it up
// within a minute (the menu version changes).
export async function applyHours(idx, hrs) {
  await sql`UPDATE restaurants SET hours = ${hrs ? JSON.stringify(hrs.hours) : null}::jsonb, hours_text = ${hrs?.text || null},
              hours_source = ${hrs?.source || null},
              menu = CASE WHEN menu IS NULL THEN NULL ELSE jsonb_set(menu, '{hours}', ${hrs ? JSON.stringify(hrs.hours) : 'null'}::jsonb) END,
              menu_version = CASE WHEN menu IS NULL THEN menu_version ELSE substr(md5(coalesce(menu_version, '') || ${'-h' + Date.now()}), 1, 12) END,
              updated_at = now()
            WHERE idx = ${idx}`;
}

// Hours only: reads the restaurant's pages (no item options) and saves the hours. Used for back-filling.
export async function refreshHoursOnly(idx) {
  const [row] = await sql`SELECT * FROM restaurants WHERE idx = ${idx}`;
  if (!row) return { error: 'unknown restaurant' };
  let fromReader = null;
  if (row.ordering_url && !row.hours_manual) {
    try { const { readMenu } = await import('./_menureader.js'); fromReader = (await readMenu({ orderingUrl: row.ordering_url, website: row.website, options: false })).hours; } catch {}
  }
  const hrs = await findHours(row, fromReader);
  if (hrs) await applyHours(idx, hrs);
  return { idx, name: row.name, found: !!hrs, source: hrs?.source || null, text: hrs?.text?.slice(0, 120) || null };
}
