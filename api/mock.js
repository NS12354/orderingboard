// Mock external workflows for TEST MODE only (disabled when INTEGRATIONS_MODE=live).
// They follow the same contracts as the real workflows (docs/WEBHOOKS.md), including signatures,
// so the whole flow can be exercised before the real workflows exist.
//   POST /api/mock/menu      (menu creation workflow)
//   POST /api/mock/ordering  (order placement workflow; sends a signed result to /api/ordering-callback)
//
// Test hints
//   menu:     ordering URL containing "mock-fail" -> HTTP 500, "mock-invalid" -> malformed menu,
//             "mock-async" -> 202 then a signed callback
//   ordering: delivery instructions containing "mock:fail" -> restaurant rejects, "mock:timeout" -> no answer,
//             "mock:unclear" -> HTTP 500, "mock:overcharge" -> restaurant total far above expected,
//             "mock:drift" -> agent picks a different option than the customer, "mock:nosteps" -> no steps reported,
//             "mock:offsite" -> agent visits a link outside the restaurant's site
// Both mocks report the agent's steps (every link pulled, every click) like a real agent would.
import { verify, sign } from './_sign.js';
import { isLive, SITE } from './_mode.js';
import { sql } from './_db.js';
import { buildCatalog } from './_menu.js';
import { randomBytes } from 'node:crypto';

const json = (body, status = 200) => Response.json(body, { status });

async function post(url, body, secret) {
  const raw = JSON.stringify(body);
  const r = await fetch(url, { method: 'POST', body: raw, signal: AbortSignal.timeout(20_000),
    headers: { 'Content-Type': 'application/json', 'X-Lobby-Signature': sign(raw, secret) } });
  return r.status;
}

function staticMenu(idx) {
  const { R, getGroups, itemKind } = buildCatalog([], 0);
  const r = R[idx];
  if (!r) return null;
  const cats = r.categories.filter(c => c !== 'Featured items' && c !== 'All items');
  return {
    currency: 'USD',
    restaurant: { name: r.name, cuisine: r.type, description: r.desc },
    categories: cats.map(c => ({
      name: c,
      items: r.items.map((x, j) => [x, j]).filter(([x]) => x[3] === c).map(([x, j]) => ({
        id: `${idx}-${j}`, name: x[0], description: x[2], base_price: x[1], kind: itemKind(idx, j), available: true,
        image_url: x[4] ? `${SITE()}/assets/${x[4]}.jpg` : null,
        modifier_groups: getGroups(idx, j).map(g => ({
          name: g.name, required: !!g.required, max_select: g.multi ? g.options.length : 1,
          options: g.options.map(o => ({ name: o.name, price: o.price, available: true })),
        })),
      })),
    })).filter(c => c.items.length),
  };
}

const sampleMenu = name => ({
  currency: 'USD',
  restaurant: { name, cuisine: 'Mock kitchen', description: 'Sample menu returned by the test-mode menu workflow.' },
  categories: [
    { name: 'Mains', items: [
      { id: 'm1', name: 'Grilled Chicken Plate', description: 'Chicken, rice and salad.', base_price: 14.5, kind: 'entree', available: true,
        modifier_groups: [{ name: 'Sauce', required: true, max_select: 1, options: [{ name: 'Garlic', price: 0, available: true }, { name: 'Spicy', price: 0, available: true }] },
                          { name: 'Add-ons', required: false, max_select: 2, options: [{ name: 'Extra chicken', price: 4, available: true }, { name: 'Avocado', price: 2, available: true }, { name: 'Feta', price: 1.5, available: false }] },
                          { name: 'Comes with', required: false, max_select: 3, options: [{ name: 'Rice', price: 0, available: true, default: true }, { name: 'Salad', price: 0, available: true, default: true }, { name: 'Pickles', price: 0.75, available: true }] }] },
      { id: 'm2', name: 'Falafel Bowl', description: 'Falafel, hummus and pickles.', base_price: 12.95, kind: 'entree', available: true, modifier_groups: [] },
      { id: 'm3', name: 'Seasonal Special', description: 'Sold out today.', base_price: 16, kind: 'entree', available: false, modifier_groups: [] },
    ] },
    { name: 'Sides', items: [{ id: 's1', name: 'Fries', description: '', base_price: 4.5, kind: 'side', available: true, modifier_groups: [] }] },
    { name: 'Drinks', items: [{ id: 'd1', name: 'Lemonade', description: '', base_price: 3.25, kind: 'drink', available: true, modifier_groups: [] }] },
  ],
});

export async function POST(request) {
  if (isLive()) return json({ error: 'mock workflows are disabled in live mode' }, 404);
  const which = new URL(request.url).searchParams.get('w');
  const secret = which === 'menu' ? process.env.MENU_WEBHOOK_SECRET : which === 'ordering' ? process.env.ORDERING_WEBHOOK_SECRET : null;
  if (!secret) return json({ error: 'unknown mock' }, 404);
  const raw = await request.text();
  if (!verify(raw, request.headers.get('x-lobby-signature'), secret)) return json({ error: 'bad signature' }, 401);
  const p = JSON.parse(raw);

  if (which === 'menu') {
    const url = String(p.ordering_url || '');
    if (url.includes('mock-fail')) return json({ status: 'error', error: 'Mock: ordering site unreachable' }, 500);
    // The mock can't read real websites. It returns the built-in menus (restaurants 0–2) and a sample menu only
    // for test URLs (example.com / "mock-"); for a real restaurant it fails instead of publishing a fake menu.
    const testUrl = /^https:\/\/([a-z0-9-]+\.)*example\.com\//i.test(url) || url.includes('mock-');
    if (!staticMenu(p.restaurant?.id) && !testUrl)
      return json({ status: 'error', error: 'Test mode can’t read real ordering sites. Connect the menu workflow (MENU_WEBHOOK_URL with INTEGRATIONS_MODE=live) to pull this restaurant’s real menu' });
    let menu = staticMenu(p.restaurant?.id) || sampleMenu(p.restaurant?.name || 'Mock restaurant');
    const t = Date.now(), at = i => new Date(t + i * 900).toISOString();
    const base = url.replace(/\/$/, '');
    const steps = [
      { seq: 1, ts: at(1), action: 'navigate', url, result: 'ok', target: 'Ordering site home' },
      { seq: 2, ts: at(2), action: 'click', target: 'button: Order online', result: 'ok' },
      { seq: 3, ts: at(3), action: 'navigate', url: base + '/menu', result: 'ok' },
      ...menu.categories.map((c, i) => ({ seq: 4 + i, ts: at(4 + i), action: 'extract_menu', url: base + '/menu#' + encodeURIComponent(c.name),
                                          target: c.name, result: 'ok', detail: { items: c.items.length } })),
    ];
    if (url.includes('mock-invalid')) menu = { currency: 'USD', categories: [{ name: 'Mains', items: [{ name: 'No id or price' }] }] };
    if (url.includes('mock-async')) {
      await post(p.callback_url, { type: 'menu.result', request_id: p.request_id, restaurant_id: p.restaurant.id, status: 'ok', menu, steps }, secret);
      return json({ status: 'accepted' }, 202);
    }
    return json({ status: 'ok', menu, steps });
  }

  // ordering
  const [o] = await sql`SELECT instructions FROM orders WHERE order_code = ${String(p.kiosk_order_id || '')}`;
  const hint = (o?.instructions || '').toLowerCase();
  if (hint.includes('mock:unclear')) return json({ error: 'Mock: internal error' }, 500);
  const placementId = 'MOCK-' + randomBytes(4).toString('hex').toUpperCase();
  // The steps a browser agent would take for this cart.
  const t = Date.now(), at = i => new Date(t + i * 700).toISOString();
  const site = (p.restaurant?.ordering_url || 'https://order.mock-restaurant.test/').replace(/\/$/, '');
  const steps = [{ action: 'navigate', url: site, target: 'Ordering site home' }];
  (p.items || []).forEach((it, n) => {
    steps.push({ action: 'navigate', url: `${site}/item/${encodeURIComponent(it.item_id)}` },
               { action: 'select_item', item_id: it.item_id, item_name: it.name, target: 'card: ' + it.name });
    (it.modifiers || []).forEach((m, k) => {
      const drift = hint.includes('mock:drift') && n === 0 && k === 0;
      steps.push({ action: 'select_modifier', item_id: it.item_id, modifier: { group: m.group, option: drift ? m.option + ' (substituted)' : m.option }, target: 'option: ' + m.option });
    });
    steps.push({ action: 'set_quantity', item_id: it.item_id, quantity: it.quantity }, { action: 'add_to_cart', item_id: it.item_id, target: 'button: Add to order' });
  });
  if (hint.includes('mock:offsite')) steps.push({ action: 'navigate', url: 'https://ads.tracker.test/pixel' });
  steps.push({ action: 'view_cart', url: site + '/cart' }, { action: 'checkout', url: site + '/checkout' },
             { action: 'set_pickup_time', target: 'Pickup ' + (p.fulfillment?.pickup_at || 'ASAP'), detail: { pickup_at: p.fulfillment?.pickup_at || null } },
             { action: 'submit_payment', target: 'Company payment method (on file at the restaurant site)' },
             { action: 'submit_order', target: 'button: Place pickup order' },
             { action: 'read_confirmation', url: site + '/confirmation', target: 'Confirmation page' });
  steps.forEach((st, i) => Object.assign(st, { seq: i + 1, ts: at(i + 1), result: 'ok' }));
  const reported = hint.includes('mock:nosteps') ? [] : steps;
  const half = Math.ceil(reported.length / 2);
  if (half) await post(p.callback_url, { type: 'agent.steps', kiosk_order_id: p.kiosk_order_id, attempt: p.attempt, steps: reported.slice(0, half) }, secret);
  if (!hint.includes('mock:timeout')) {
    const expected = p.expected?.total || 0;
    const result = hint.includes('mock:fail')
      ? { status: 'failed', failure: { code: 'item_unavailable', message: 'Mock: the restaurant is out of an item', retryable: false } }
      : { status: 'confirmed', restaurant_confirmation: {
          confirmation_number: 'MOCK' + randomBytes(3).toString('hex').toUpperCase(),
          restaurant_order_id: placementId, pickup_at: p.fulfillment?.pickup_at || null,
          subtotal: p.expected?.subtotal || 0,
          total_charged: hint.includes('mock:overcharge') ? Math.round(expected * 150) / 100 : expected,
        } };
    await post(p.callback_url, { type: 'order.result', kiosk_order_id: p.kiosk_order_id, attempt: p.attempt, placement_id: placementId, steps: reported.slice(half), ...result }, secret);
  }
  return json({ accepted: true, placement_id: placementId }, 202);
}
