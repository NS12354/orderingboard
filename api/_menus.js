// Menu creation webhook: ask the external menu workflow for a restaurant's menu, validate it, publish it.
// Contract: docs/WEBHOOKS.md. If a refresh fails, the last valid menu stays published and the error is
// stored on the restaurant row (shown in the dashboard).
import { createHash, randomUUID } from 'node:crypto';
import { sql } from './_db.js';
import { menuWebhook, SITE } from './_mode.js';
import { sign } from './_sign.js';
import { startRun, finishRun, recordSteps, cleanSteps } from './_audit.js';

const KINDS = new Set(['entree', 'side', 'drink', 'dessert', 'other']);
const REFRESH_TIMEOUT_MIN = 15;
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
          if (o.available !== false) opts.push({ name: o.name.trim(), price: o.price ?? 0 });
        });
        const max = gr.max_select ?? 1;
        if (!Number.isInteger(max) || max < 1 || max > gr.options.length) err(`${gw}.max_select must be 1–${gr.options.length}`);
        if (gr.required && !opts.length && it.available) err(`${gw} is required but has no available options`);
        if (opts.length) g.push({ name: gr.name.trim(), required: !!gr.required, max: Math.min(max, opts.length), options: opts });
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

  const entrees = items.map((x, j) => (x[5].k === 'entree' ? j : -1)).filter(j => j >= 0);
  const featured = (entrees.length >= 4 ? entrees : items.map((_, j) => j)).slice(0, 4);
  const menu = {
    name: existing.name, type: info.cuisine || existing.type || 'Restaurant',
    img: existing.img || 'lobby', imgUrl: info.image_url || existing.imgUrl || (existing.img ? null : (items.find(x => x[5].k === 'entree' && x[4]) || items.find(x => x[4]) || [])[4] || null),
    time: existing.time || '', rating: existing.rating || '', ratings: existing.ratings || '',
    address: existing.address || '', desc: info.description || existing.desc || '',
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
  const existing = { ...(await staticInfo(idx)), ...(row.menu ? { img: row.menu.img, imgUrl: row.menu.imgUrl, time: row.menu.time, rating: row.menu.rating, ratings: row.menu.ratings } : {}),
                     name: row.name, address: row.address || undefined, source: row.ordering_url || undefined };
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
export async function requestMenuRefresh(idx) {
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
  if (row.refresh_status === 'refreshing' && row.refresh_requested_at > new Date(Date.now() - 15 * 60e3)) return { ok: false, error: 'A refresh is already running for this restaurant' };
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
    let out;
    try {
      const { readMenu } = await import('./_menureader.js');
      out = await readMenu({ orderingUrl: row.ordering_url, website: row.website });
    } catch (e) {
      return fail(idx, `Menu reader could not read ${row.ordering_url}: ${e.message}. Previous menu kept.`, requestId);
    }
    await saveMenuSteps(requestId, out.steps);
    const pub = await publishMenu(idx, requestId, out.menu);
    return pub.ok ? { ...pub, notes: out.notes } : pub;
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
