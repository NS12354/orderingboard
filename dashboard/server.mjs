// Local analytics dashboard for the ordering board.
// Run from the project folder:  npm run dashboard   ->  http://localhost:4100
// Reads DATABASE_URL from .env (never committed). Listens on 127.0.0.1 only.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { neon } from '@neondatabase/serverless';
import { requestMenuRefresh, sweepMenuRefreshes, checkOrderingUrl, abandonInterruptedRefreshes, verifyAddress, applyHours } from '../api/_menus.js';
import { parseHours, openStatus, closedLabel } from '../api/_hours.js';
import { ACTIVE, sweepOrders, placeOrder, adminRelease, confirmAndCapture, log } from '../api/_orders.js';
import { reconcile, onSite } from '../api/_audit.js';
import { startDiscovery, discoveryStatus, addCandidate, findOrdering } from '../api/_discover.js';
import { runCheckoutTest, AGENT_RETEST_DAYS } from '../api/_agentcheck.js';
import { isLive, paymentsStatus, menuWebhook, orderingWebhook, markup, servicePct } from '../api/_mode.js';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL missing. Put it in .env and run: npm run dashboard');
  process.exit(1);
}
const sql = neon(process.env.DATABASE_URL);
const PORT = Number(process.env.PORT) || 4100;
const RANGES = { today: null, '7d': '7 days', '30d': '30 days', all: '100 years' };
const MODE_SETS = { real: ['kiosk', 'phone'], kiosk: ['kiosk'], phone: ['phone'], demo: ['demo'], all: ['kiosk', 'phone', 'demo'] };

async function summary(q) {
  const tz = /^[A-Za-z_\/+-]{1,40}$/.test(q.get('tz') || '') ? q.get('tz') : 'UTC';
  const range = RANGES.hasOwnProperty(q.get('range')) ? q.get('range') : 'today';
  const modes = MODE_SETS[q.get('modes')] || MODE_SETS.real;
  const view = (q.get('view') || 'home').slice(0, 40);
  const locParam = Number.parseInt(q.get('loc'), 10);
  const loc = Number.isInteger(locParam) ? locParam : null;
  const [{ since }] = range === 'today'
    ? await sql`SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AS since`
    : await sql`SELECT now() - ${RANGES[range]}::interval AS since`;

  const [kpi, funnel, ordersByHour, tapsByHour, byRestaurant, targets, views, heat, recentOrders, feed, devices] = await Promise.all([
    sql`WITH s AS (
          SELECT session_id, min(ts) AS a, max(ts) AS b FROM events
          WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND session_id IS NOT NULL GROUP BY session_id)
        SELECT
          (SELECT count(*)::int FROM orders WHERE status IN ('placed', 'paid', 'confirmed') AND ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc})) AS orders,
          (SELECT coalesce(sum(total),0)::float FROM orders WHERE status IN ('placed', 'paid', 'confirmed') AND ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc})) AS revenue,
          (SELECT coalesce(sum(item_count),0)::int FROM orders WHERE status IN ('placed', 'paid', 'confirmed') AND ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc})) AS items,
          (SELECT count(*)::int FROM s) AS sessions,
          (SELECT coalesce(round(avg(extract(epoch FROM b - a)))::int,0) FROM s WHERE b > a) AS avg_session_s,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'tap') AS taps,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'session_start' AND target = 'attract_tap') AS wakeups,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'abandoned') AS abandoned,
          (SELECT max(ts) FROM events WHERE mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc})) AS last_seen`,
    sql`SELECT
          count(DISTINCT session_id)::int AS sessions,
          count(DISTINCT session_id) FILTER (WHERE kind = 'view' AND view IN ('menu','customize'))::int AS menu,
          count(DISTINCT session_id) FILTER (WHERE kind = 'add_to_cart')::int AS cart,
          count(DISTINCT session_id) FILTER (WHERE kind = 'view' AND view = 'checkout')::int AS checkout,
          (SELECT count(DISTINCT coalesce(session_id, order_code))::int FROM orders WHERE status IN ('placed', 'paid', 'confirmed') AND ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc})) AS ordered
        FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND session_id IS NOT NULL`,
    sql`SELECT extract(hour FROM ts AT TIME ZONE ${tz})::int AS h, count(*)::int AS n FROM orders
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) GROUP BY 1 ORDER BY 1`,
    sql`SELECT extract(hour FROM ts AT TIME ZONE ${tz})::int AS h, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'tap' GROUP BY 1 ORDER BY 1`,
    sql`SELECT restaurant_name AS name, count(*)::int AS orders, sum(total)::float AS revenue FROM orders
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) GROUP BY 1 ORDER BY 2 DESC`,
    sql`SELECT target, view, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'tap' AND target IS NOT NULL
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 15`,
    sql`SELECT view, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'tap' GROUP BY 1 ORDER BY 2 DESC`,
    sql`SELECT x, y FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind = 'tap' AND view = ${view}
          AND x BETWEEN 0 AND 1 AND y BETWEEN 0 AND 1
        ORDER BY ts DESC LIMIT 5000`,
    sql`SELECT ts, order_code, channel, mode, status, review_reason, restaurant_confirmation->>'confirmation_number' AS confirmation_number, restaurant_name, delivery, drop_at, item_count, total, items, instructions
        FROM orders WHERE ts >= ${since} AND mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) ORDER BY ts DESC LIMIT 50`,
    sql`SELECT ts, mode, kind, view, target, device_id FROM events
        WHERE mode = ANY(${modes}) AND (${loc}::int IS NULL OR location_id = ${loc}) AND kind <> 'tap' ORDER BY ts DESC LIMIT 30`,
    sql`SELECT e.device_id, e.mode, max(e.ts) AS last_seen, count(*)::int AS events, max(d.label) AS label, max(l.name) AS location
        FROM events e LEFT JOIN devices d USING (device_id) LEFT JOIN locations l ON l.id = e.location_id
        WHERE e.ts >= ${since} AND e.mode = ANY(${modes}) AND (${loc}::int IS NULL OR e.location_id = ${loc}) GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
  ]);
  return { since, range, tz, view, loc, kpi: kpi[0], funnel: funnel[0], ordersByHour, tapsByHour, byRestaurant, targets, views, heat, recentOrders, feed, devices };
}


// ---------- Locations & devices management ----------
async function restaurantCatalog() {
  const src = await readFile(new URL('../menu-data.js', import.meta.url), 'utf8');
  const ctx = {};
  vm.runInNewContext(src + '\n;globalThis.__R = R;', ctx);
  const list = ctx.__R.map((r, i) => ({ r: i, name: r.name, type: r.type, img: r.img, address: r.address, ready: true }));
  // Restaurants added in the dashboard; they show on kiosks once a menu has been published.
  for (const row of await sql`SELECT idx, name, address, lat, lon, menu IS NOT NULL AS ready, menu->>'type' AS type FROM restaurants ORDER BY idx`) {
    const c = list.find(x => x.r === row.idx);
    if (c) Object.assign(c, { name: row.name, ready: c.ready || row.ready, lat: row.lat, lon: row.lon, address: row.address || c.address });
    else list.push({ r: row.idx, name: row.name, type: row.type || 'Restaurant', img: 'lobby', address: row.address, lat: row.lat, lon: row.lon, ready: row.ready });
  }
  return list;
}

// Every location gets map coordinates from its address, so restaurant distances can be shown everywhere.
async function locateLocation(row) {
  if (!row.address || (Number.isFinite(row.lat) && Number.isFinite(row.lon))) return row;
  const geo = await verifyAddress(row.address).catch(() => null);
  if (!geo) return { ...row, geocode_error: 'Address not found on the map; add the city and ZIP for distances' };
  const [r] = await sql`UPDATE locations SET lat = ${geo.lat}, lon = ${geo.lon} WHERE id = ${row.id} RETURNING *`;
  return r;
}

// ---------- Agent audit: every link pulled, every step, cross-checked with the touch screen ----------
async function auditRuns() {
  return sql`
    SELECT r.run_kind, r.run_ref, r.attempt, r.status, r.started_at, r.finished_at, r.allowed_host, r.fingerprint, r.check_result,
           coalesce(rs.name, o.restaurant_name, l.name) AS restaurant_name, o.status AS order_status,
           (SELECT count(*)::int FROM agent_steps s WHERE s.run_kind = r.run_kind AND s.run_ref = r.run_ref AND s.attempt = r.attempt AND s.source <> 'board') AS steps,
           (SELECT count(*)::int FROM agent_steps s WHERE s.run_kind = r.run_kind AND s.run_ref = r.run_ref AND s.attempt = r.attempt AND s.url IS NOT NULL) AS links
    FROM agent_runs r LEFT JOIN restaurants rs ON rs.idx = r.restaurant
      LEFT JOIN orders o ON r.run_kind = 'order' AND o.order_code = r.run_ref
      LEFT JOIN locations l ON r.run_kind = 'discovery' AND l.id = r.restaurant
    ORDER BY r.started_at DESC LIMIT 100`;
}
async function auditLinks() {
  const rows = await sql`
    SELECT s.received_at, s.step_ts, s.run_kind, s.run_ref, s.attempt, s.source, s.seq, s.action, s.url, s.host, s.result, r.allowed_host
    FROM agent_steps s LEFT JOIN agent_runs r USING (run_kind, run_ref, attempt)
    WHERE s.url IS NOT NULL ORDER BY s.received_at DESC, s.seq DESC LIMIT 300`;
  return rows.map(x => ({ ...x, on_site: x.run_kind === 'discovery' || x.source === 'board' ? null : onSite(x.host, x.allowed_host) }));
}
async function auditRun(kind, ref, attempt) {
  const [run] = await sql`SELECT * FROM agent_runs WHERE run_kind = ${kind} AND run_ref = ${ref} AND attempt = ${attempt}`;
  if (!run) return { error: 'not found' };
  const steps = await sql`SELECT * FROM agent_steps WHERE run_kind = ${kind} AND run_ref = ${ref} AND attempt = ${attempt} ORDER BY source = 'board' DESC, seq`;
  const out = { run, steps: steps.map(x => ({ ...x, on_site: x.source === 'board' || kind === 'discovery' ? null : onSite(x.host, run.allowed_host) })) };
  if (kind !== 'order') return out;
  const [order] = await sql`SELECT order_code, ts, status, session_id, device_id, restaurant_name, items, total, restaurant_expected_total, review_reason,
                                   restaurant_confirmation FROM orders WHERE order_code = ${ref}`;
  out.order = order;
  // What the customer actually did on the touch screen in the session that produced this order.
  out.touch = order?.session_id ? await sql`
    SELECT ts, kind, view, target, data FROM events
    WHERE session_id = ${order.session_id} AND kind IN ('tap', 'view', 'add_to_cart', 'cart_change', 'cart_final', 'payment_started', 'session_start')
    ORDER BY ts LIMIT 400` : [];
  const finalCart = [...out.touch].reverse().find(e => e.kind === 'cart_final')?.data?.cart || null;
  out.check = reconcile(order, steps, run.allowed_host);
  // Touch screen vs order record: the cart shown on the kiosk at checkout must equal what was sent to the agent.
  const key = l => `${l.item_id}|${l.qty}|${l.options ?? ''}`;
  out.touch_vs_order = finalCart ? {
    kiosk_cart: finalCart,
    matches: JSON.stringify(finalCart.map(key).sort()) === JSON.stringify((order.items || []).map(l => key({ ...l, options: l.options })).sort()),
  } : null;
  out.log = await sql`SELECT ts, kind, detail FROM order_log WHERE order_code = ${ref} ORDER BY ts`;
  return out;
}

// ---------- Restaurants, menus and orders that need a person ----------
function integrations() {
  const m = menuWebhook(), o = orderingWebhook(), p = paymentsStatus();
  return { mode: isLive() ? 'live' : 'test', entree_markup: markup(), service_pct: servicePct(), payments: p,
           menu_webhook: !!(m.url && m.secret), ordering_webhook: !!(o.url && o.secret),
           menu_url_host: m.url ? new URL(m.url).host : null, ordering_url_host: o.url ? new URL(o.url).host : null };
}
function cleanRestaurant(b) {
  const name = String(b.name || '').trim().slice(0, 80);
  const address = String(b.address || '').trim().slice(0, 200) || null;
  const ordering_url = String(b.ordering_url || '').trim().slice(0, 500) || null;
  const website = String(b.website || '').trim().slice(0, 500) || null;
  const errors = [];
  if (website && !/^https?:\/\/[^\s]+\.[^\s]+$/.test(website)) errors.push('Website must be a full https:// address');
  if (!name) errors.push('Name is required');
  if (ordering_url) { const bad = checkOrderingUrl(ordering_url); if (bad) errors.push(bad); }
  return { errors, v: { name, address, ordering_url, website } };
}
async function restaurantsList() {
  await sweepMenuRefreshes();
  const rows = await sql`SELECT idx, name, address, lat, lon, ordering_url, website, hours, hours_text, hours_source, hours_manual, menu_version, menu_published_at, refresh_status, refresh_error, refresh_requested_at, refresh_progress, agent_ready, agent_code, agent_note, agent_platform, agent_checked_at,
                    jsonb_array_length(coalesce(menu->'items', '[]'::jsonb)) AS item_count,
                    (SELECT count(*)::int FROM jsonb_array_elements(coalesce(menu->'items', '[]'::jsonb)) x WHERE x->5->>'k' = 'entree') AS entree_count
             FROM restaurants ORDER BY idx`;
  // Open now? (kiosk locations here use their own time zone; orders stop 30 minutes before closing)
  const [tz] = await sql`SELECT timezone FROM locations ORDER BY id LIMIT 1`;
  return rows.map(r => { const st = openStatus(r.hours, Date.now(), tz?.timezone || 'America/Los_Angeles', 30);
    return { ...r, hours_known: st.known, open_now: st.open, hours_label: st.known ? (st.open ? 'Open now' : closedLabel(st)) : 'Hours unknown' }; });
}
async function attention() {
  await sweepOrders();
  const orders = await sql`
    SELECT order_code, ts, status, restaurant, location_id, restaurant_name, total, subtotal, tax, restaurant_subtotal, restaurant_expected_total, markup_total, delivery, drop_at, pickup_at, test_mode, instructions,
           placement_requested_at, (SELECT ordering_url FROM restaurants r WHERE r.idx = o.restaurant) AS ordering_url,
           (SELECT address FROM restaurants r WHERE r.idx = o.restaurant) AS restaurant_address,
           placement_attempts, placement_id, placement_error, review_reason, restaurant_confirmation, authorized_at, items,
           (SELECT json_agg(json_build_object('ts', l.ts, 'kind', l.kind, 'detail', l.detail) ORDER BY l.ts DESC)
              FROM (SELECT * FROM order_log WHERE order_code = o.order_code ORDER BY ts DESC LIMIT 6) l) AS log
    FROM orders o WHERE status = ANY(${ACTIVE}) ORDER BY ts`;
  const batches = await sql`
    SELECT b.id, b.drop_at, b.status, b.restaurant, l.name AS location, max(o.restaurant_name) AS restaurant_name,
           count(o.*)::int AS orders, coalesce(sum(o.item_count), 0)::int AS items
    FROM courier_batches b LEFT JOIN orders o ON o.batch_id = b.id AND o.status = 'confirmed' LEFT JOIN locations l ON l.id = b.location_id
    WHERE b.drop_at IS NULL AND b.created_at > now() - interval '1 day' OR b.drop_at > now() - interval '2 hours'
    GROUP BY b.id, l.name ORDER BY b.drop_at NULLS FIRST LIMIT 30`;
  return { orders, batches, integrations: integrations() };
}
const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
const validTz = tz => { try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } };
const slugify = t => String(t).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'location';

function cleanLocation(b, catalog) {
  const errors = [];
  const name = String(b.name || '').trim().slice(0, 80);
  if (!name) errors.push('Name is required');
  const timezone = String(b.timezone || '').trim();
  if (!validTz(timezone)) errors.push('Pick a valid time zone');
  const cutoff = Math.round(Number(b.cutoff_min));
  if (!Number.isFinite(cutoff) || cutoff < 0 || cutoff > 240) errors.push('Order cutoff must be 0–240 minutes');
  const seen = new Set();
  const restaurants = (Array.isArray(b.restaurants) ? b.restaurants : []).filter(x => {
    if (!catalog.some(c => c.r === x.r) || seen.has(x.r)) return false;
    seen.add(x.r); return true;
  }).map(x => ({ r: x.r, drops: [...new Set((x.drops || []).map(String).filter(t => TIME_RE.test(t)))].sort((a, b) => {
    const m = t => { const [h, mm] = t.split(':').map(Number); return h * 60 + mm; }; return m(a) - m(b); }) }));
  return {
    errors,
    value: {
      name, timezone, cutoff_min: cutoff, restaurants,
      brand: String(b.brand || 'RESIDENT DINING').trim().slice(0, 40) || 'RESIDENT DINING',
      address: String(b.address || '').trim().slice(0, 200) || null,
      active: b.active !== false,
      fulfillment: b.fulfillment === 'pickup' ? 'pickup' : 'drops',
      slug: slugify(b.slug || name),
    },
  };
}

async function readBody(req) {
  let raw = '';
  for await (const c of req) { raw += c; if (raw.length > 100_000) throw Object.assign(new Error('too large'), { code: 413 }); }
  try { return JSON.parse(raw || '{}'); } catch { throw Object.assign(new Error('bad json'), { code: 400 }); }
}

async function management(req, url) {
  const p = url.pathname;
  if (p === '/api/locations' && req.method === 'GET') {
    const [locations, devices, catalog] = await Promise.all([
      sql`SELECT l.*, (SELECT count(*)::int FROM devices d WHERE d.location_id = l.id) AS device_count FROM locations l ORDER BY l.id`,
      sql`SELECT d.*, l.name AS location_name FROM devices d LEFT JOIN locations l ON l.id = d.location_id ORDER BY d.last_seen DESC`,
      restaurantCatalog(),
    ]);
    return [200, { locations, devices, catalog }];
  }
  if (p === '/api/locations' && req.method === 'POST') {
    const catalog = await restaurantCatalog();
    const { errors, value: v } = cleanLocation(await readBody(req), catalog);
    if (errors.length) return [400, { error: errors.join('. ') }];
    let slug = v.slug;
    for (let n = 2; (await sql`SELECT 1 FROM locations WHERE slug = ${slug}`).length; n++) slug = v.slug + '-' + n;
    const [row] = await sql`INSERT INTO locations (slug, name, brand, address, timezone, cutoff_min, restaurants, active, fulfillment)
      VALUES (${slug}, ${v.name}, ${v.brand}, ${v.address}, ${v.timezone}, ${v.cutoff_min}, ${JSON.stringify(v.restaurants)}::jsonb, ${v.active}, ${v.fulfillment}) RETURNING *`;
    return [200, await locateLocation(row)];
  }
  let m = p.match(/^\/api\/locations\/(\d+)$/);
  if (m && req.method === 'PUT') {
    const catalog = await restaurantCatalog();
    const { errors, value: v } = cleanLocation(await readBody(req), catalog);
    if (errors.length) return [400, { error: errors.join('. ') }];
    // A new address must be geocoded again for restaurant discovery.
    await sql`UPDATE locations SET lat = NULL, lon = NULL WHERE id = ${+m[1]} AND address IS DISTINCT FROM ${v.address}`;
    const [row] = await sql`UPDATE locations SET name = ${v.name}, brand = ${v.brand}, address = ${v.address}, timezone = ${v.timezone},
      cutoff_min = ${v.cutoff_min}, restaurants = ${JSON.stringify(v.restaurants)}::jsonb, active = ${v.active}, fulfillment = ${v.fulfillment}, updated_at = now()
      WHERE id = ${+m[1]} RETURNING *`;
    return row ? [200, await locateLocation(row)] : [404, { error: 'not found' }];
  }
  m = p.match(/^\/api\/locations\/(\d+)\/fulfillment$/);
  if (m && req.method === 'POST') {
    // One-click switch between scheduled lobby drops and pickup only (order any time).
    const b = await readBody(req);
    const f = b.fulfillment === 'pickup' ? 'pickup' : 'drops';
    const [row] = await sql`UPDATE locations SET fulfillment = ${f}, updated_at = now() WHERE id = ${+m[1]} RETURNING *`;
    return row ? [200, row] : [404, { error: 'not found' }];
  }
  m = p.match(/^\/api\/locations\/(\d+)$/);
  if (m && req.method === 'DELETE') {
    const [{ n }] = await sql`SELECT count(*)::int AS n FROM locations`;
    if (n <= 1) return [400, { error: 'Keep at least one location' }];
    const [row] = await sql`DELETE FROM locations WHERE id = ${+m[1]} AND slug <> 'default' RETURNING id`;
    return row ? [200, { ok: true }] : [400, { error: 'The default location cannot be deleted' }];
  }
  m = p.match(/^\/api\/devices\/([A-Za-z0-9_-]{1,64})$/);
  if (m && req.method === 'PUT') {
    const b = await readBody(req);
    const locId = b.location_id == null || b.location_id === '' ? null : Number.parseInt(b.location_id, 10);
    if (locId != null && !(await sql`SELECT 1 FROM locations WHERE id = ${locId}`).length) return [400, { error: 'Unknown location' }];
    const [row] = await sql`UPDATE devices SET location_id = ${locId}, label = ${String(b.label || '').trim().slice(0, 60) || null}
      WHERE device_id = ${m[1]} RETURNING *`;
    return row ? [200, row] : [404, { error: 'not found' }];
  }
  if (p === '/api/restaurants' && req.method === 'GET') return [200, { restaurants: await restaurantsList(), integrations: integrations() }];
  if (p === '/api/restaurants' && req.method === 'POST') {
    const { errors, v } = cleanRestaurant(await readBody(req));
    if (errors.length) return [400, { error: errors.join('. ') }];
    // Only a website given? Find the restaurant's own online-ordering page on it.
    let found = null;
    if (!v.ordering_url && v.website) {
      found = await findOrdering({ name: v.name, website: v.website }, async () => {}).catch(() => null);
      if (found?.ordering_url && !checkOrderingUrl(found.ordering_url)) v.ordering_url = found.ordering_url;
    }
    const [row] = await sql`INSERT INTO restaurants (idx, name, address, ordering_url, website, source)
      VALUES ((SELECT coalesce(max(idx), -1) + 1 FROM restaurants WHERE idx < 900), ${v.name}, ${v.address}, ${v.ordering_url}, ${v.website}, 'manual') RETURNING idx`;
    // Every new restaurant gets its full ordering flow read straight away: menu, prices, photos, address,
    // customizations (defaults, rules, add-on prices), logo and brand look.
    const refresh = v.ordering_url ? await requestMenuRefresh(row.idx) : { ok: false, error: found?.note || 'No online ordering found on that website' };
    return [200, { idx: row.idx, ordering_url: v.ordering_url, refresh }];
  }
  m = p.match(/^\/api\/restaurants\/(\d+)$/);
  if (m && req.method === 'PUT') {
    const { errors, v } = cleanRestaurant(await readBody(req));
    if (errors.length) return [400, { error: errors.join('. ') }];
    const [before] = await sql`SELECT ordering_url, website FROM restaurants WHERE idx = ${+m[1]}`;
    const [row] = await sql`UPDATE restaurants SET name = ${v.name}, address = ${v.address}, ordering_url = ${v.ordering_url}, website = ${v.website}, updated_at = now()
      WHERE idx = ${+m[1]} RETURNING idx`;
    if (!row) return [404, { error: 'not found' }];
    // A new ordering link or website means a new ordering flow: read it again automatically.
    const changed = before && (before.ordering_url !== v.ordering_url || before.website !== v.website);
    const refresh = changed && v.ordering_url ? await requestMenuRefresh(row.idx) : null;
    return [200, { ...row, refresh }];
  }
  m = p.match(/^\/api\/restaurants\/(\d+)\/checkout-test$/);
  if (m && req.method === 'POST') return [200, await runCheckoutTest(+m[1])];
  m = p.match(/^\/api\/restaurants\/(\d+)\/refresh$/);
  if (m && req.method === 'POST') return [200, await requestMenuRefresh(+m[1])];
  m = p.match(/^\/api\/restaurants\/(\d+)\/hours$/);
  if (m && req.method === 'PUT') {
    // Hours typed by staff always win over hours found online. Empty = go back to the hours found online.
    const text = String((await readBody(req)).text || '').trim().slice(0, 300);
    if (!text) { await sql`UPDATE restaurants SET hours_manual = NULL WHERE idx = ${+m[1]}`; return [200, { ok: true, cleared: true }]; }
    const h = parseHours(text);
    if (!h) return [400, { error: 'Could not read those hours. Example: Mon-Fri 11am-9pm; Sat-Sun 12pm-8pm' }];
    await sql`UPDATE restaurants SET hours_manual = ${text} WHERE idx = ${+m[1]}`;
    await applyHours(+m[1], { hours: h, text, source: 'set in dashboard' });
    return [200, { ok: true, hours: h }];
  }
  if (p === '/api/attention' && req.method === 'GET') return [200, await attention()];
  if (p === '/api/discover' && req.method === 'POST') {
    const b = await readBody(req);
    const loc = Number.parseInt(b.location_id, 10);
    const miles = Number(b.radius_mi);
    if (!Number.isFinite(miles) || miles < 0.05 || miles > 5) return [400, { error: 'Radius must be between 0.05 and 5 miles' }];
    const radius = Math.round(miles * 1609.344);
    const limit = Math.min(150, Math.max(1, Math.round(Number(b.limit) || 100)));
    const mode = ['all', 'closest', 'none'].includes(b.mode) ? b.mode : 'all';
    const addCount = Math.min(50, Math.max(1, Math.round(Number(b.add_count) || 5)));
    try { return [200, await startDiscovery(loc, { radius, limit, mode, addCount, showOnKiosk: b.show_on_kiosk === true })]; }
    catch (e) { return [400, { error: e.message }]; }
  }
  if (p === '/api/discover/status' && req.method === 'GET') {
    const loc = Number.parseInt(url.searchParams.get('loc'), 10);
    return [200, { run: Number.isInteger(loc) ? await discoveryStatus(loc) : null }];
  }
  if (p === '/api/candidates' && req.method === 'GET') {
    const loc = Number.parseInt(url.searchParams.get('loc'), 10);
    return [200, { candidates: await sql`SELECT * FROM restaurant_candidates WHERE (${Number.isInteger(loc) ? loc : null}::int IS NULL OR location_id = ${Number.isInteger(loc) ? loc : null}) ORDER BY location_id, distance_m LIMIT 200` }];
  }
  m = p.match(/^\/api\/candidates\/(\d+)\/(add|dismiss)$/);
  if (m && req.method === 'POST') {
    if (m[2] === 'dismiss') { await sql`UPDATE restaurant_candidates SET status = 'dismissed' WHERE id = ${+m[1]} AND status <> 'added'`; return [200, { ok: true }]; }
    const out = await addCandidate(+m[1]);
    return out.error ? [400, out] : [200, out];
  }
  if (p === '/api/audit' && req.method === 'GET') return [200, await auditRuns()];
  if (p === '/api/audit/links' && req.method === 'GET') return [200, await auditLinks()];
  m = p.match(/^\/api\/audit\/(order|menu|discovery|checkout_test)\/([A-Za-z0-9_-]{1,80})\/(\d+)$/);
  if (m && req.method === 'GET') return [200, await auditRun(m[1], m[2], +m[3])];
  m = p.match(/^\/api\/orders\/(LD-[A-F0-9]{6})\/(retry|release|confirm)$/);
  if (m && req.method === 'POST') {
    const [code, action] = [m[1], m[2]];
    const b = await readBody(req);
    await log(code, 'admin_' + action, { note: String(b.note || '').slice(0, 200) || null });
    if (action === 'retry') {
      const out = await placeOrder(code, { retry: true });
      return out.duplicate ? [400, { error: 'Only orders under review can be retried' }] : [200, out];
    }
    if (action === 'release') return [200, await adminRelease(code, String(b.note || 'Released by admin').slice(0, 200))];
    const number = String(b.confirmation_number || '').trim().slice(0, 80);
    const total = Number(b.total_charged);
    if (!number || !Number.isFinite(total) || total < 0) return [400, { error: 'Enter the restaurant confirmation number and the total it charged' }];
    const out = await confirmAndCapture(code, { confirmation_number: number, total_charged: total, manual: true, placed_by: 'staff', verified_at: new Date().toISOString() }, ['review', 'to_place']);
    return out.duplicate ? [400, { error: 'Only orders under review can be confirmed manually' }] : [200, out];
  }
  return null;
}

await abandonInterruptedRefreshes().catch(e => console.error(e.message));

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // Writes only from this dashboard page (blocks other websites from changing settings via localhost)
    if (req.method !== 'GET') {
      const origin = req.headers.origin || '';
      if (!/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin) || !(req.headers['content-type'] || '').includes('application/json'))
        return res.writeHead(403).end('forbidden');
    }
    const managed = await management(req, url);
    if (managed) {
      res.writeHead(managed[0], { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(managed[1]));
    }
    if (url.pathname === '/api/summary') {
      const data = await summary(url.searchParams);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(data));
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('./index.html', import.meta.url)));
    }
    res.writeHead(404).end('not found');
  } catch (e) {
    if (e.code === 400 || e.code === 413) return res.writeHead(e.code, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
    console.error(e);
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Ordering board dashboard: http://localhost:${PORT}`));

// Keeps every kiosk menu current without anyone asking: each morning (AUTO_REFRESH_HOUR, default 5 AM local time)
// all restaurants shown on an active kiosk are re-read in full, and any restaurant whose menu was never read
// (or is older than 2 days) is read as soon as the dashboard notices.
const AUTO_HOUR = Number.isFinite(Number(process.env.AUTO_REFRESH_HOUR)) ? Number(process.env.AUTO_REFRESH_HOUR) : 5;
let lastDaily = null;
async function autoRefresh() {
  try {
    const now = new Date(), today = now.toDateString();
    const shown = await sql`SELECT DISTINCT (x->>'r')::int AS idx FROM locations l, jsonb_array_elements(l.restaurants) x WHERE l.active`;
    // Never retry a failed read within 24 h (e.g. a site behind a bot check), so nothing is hammered.
    const rows = await sql`SELECT idx, name, ordering_url, menu_published_at, refresh_status FROM restaurants WHERE ordering_url IS NOT NULL
      AND refresh_status NOT IN ('refreshing', 'queued') AND NOT (refresh_status = 'error' AND refresh_requested_at > now() - interval '24 hours')`;
    const onKiosk = new Set(shown.map(s => s.idx));
    const due = rows.filter(r => !r.menu_published_at || r.menu_published_at < new Date(Date.now() - 2 * 864e5)
      || (now.getHours() === AUTO_HOUR && lastDaily !== today && onKiosk.has(r.idx) && r.menu_published_at < new Date(Date.now() - 12 * 3600e3)));
    if (now.getHours() === AUTO_HOUR) lastDaily = today;
    for (const r of due) {
      const out = await requestMenuRefresh(r.idx).catch(e => ({ error: e.message }));
      console.log(`[auto-refresh] ${r.name}: ${out.pending ? 'queued' : out.error || 'done'}`);
    }
    // Ordering sites change: re-run the agent's checkout test (dry run) on kiosk restaurants weekly, never tested ones at once.
    const stale = await sql`SELECT idx, name FROM restaurants WHERE ordering_url IS NOT NULL AND menu_version IS NOT NULL
      AND (agent_checked_at IS NULL OR agent_checked_at < now() - make_interval(days => ${AGENT_RETEST_DAYS})) ORDER BY agent_checked_at NULLS FIRST LIMIT 2`;
    for (const r of stale.filter(r => onKiosk.has(r.idx))) {
      const t = await runCheckoutTest(r.idx).catch(e => ({ note: e.message }));
      console.log(`[agent-test] ${r.name}: ${t.note}`);
    }
  } catch (e) { console.error('[auto-refresh]', e.message); }
}
setTimeout(autoRefresh, 60_000);
setInterval(autoRefresh, 10 * 60_000);
