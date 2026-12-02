// End-to-end test of menu + order webhooks against the real database, with Stripe stubbed and the
// mock workflows / callbacks called in-process (no network). Rows use device_id 'selftest' and restaurant
// idx 900 and are deleted at the end.   Run: npm run test:webhooks
process.env.INTEGRATIONS_MODE = 'test';
process.env.PUBLIC_BASE_URL = 'http://local.test';
process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_selftest';
process.env.STRIPE_TEST_WEBHOOK_SECRET = 'whsec_selftest';
process.env.ORDERING_WEBHOOK_SECRET = 'ordering_selftest';
process.env.MENU_WEBHOOK_SECRET = 'menu_selftest';
delete process.env.ORDERING_WEBHOOK_URL_TEST; delete process.env.MENU_WEBHOOK_URL_TEST;

const { sql } = await import('../api/_db.js');
const { sign } = await import('../api/_sign.js');
const checkout = (await import('../api/checkout.js')).default;
const stripeWebhook = await import('../api/stripe-webhook.js');
const callback = await import('../api/callback.js');
const mock = await import('../api/mock.js');
const menus = await import('../api/_menus.js');
const orders = await import('../api/_orders.js');
const { priceCart } = await import('../api/_menu.js');

let pass = 0, fail = 0;
const ok = (cond, name, extra = '') => { cond ? pass++ : fail++; console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`); };
const stripeCalls = [];
let captureFails = false;

// ---- network stub: Stripe + our own endpoints in-process ----
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  url = String(url);
  if (url.startsWith('https://api.stripe.com/v1/')) {
    const path = url.slice(26), method = init.method || 'GET';
    stripeCalls.push({ path, method, idem: init.headers?.['Idempotency-Key'] });
    const params = init.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
    if (path === 'checkout/sessions') {
      if (params['payment_intent_data[capture_method]'] !== 'manual') return Response.json({ error: { message: 'expected manual capture' } }, { status: 400 });
      return Response.json({ id: 'cs_test_' + params.client_reference_id, url: 'https://checkout.stripe.test/' + params.client_reference_id });
    }
    let m = path.match(/^payment_intents\/pi_(LD-[A-F0-9]{6})(\/capture|\/cancel)?$/);
    if (m) {
      const [o] = await sql`SELECT total FROM orders WHERE order_code = ${m[1]}`;
      const amount = Math.round(Number(o.total) * 100);
      if (m[2] === '/capture') return captureFails ? Response.json({ error: { message: 'card declined' } }, { status: 402 }) : Response.json({ id: 'pi_' + m[1], status: 'succeeded', amount_received: amount });
      if (m[2] === '/cancel') return Response.json({ id: 'pi_' + m[1], status: 'canceled' });
      return Response.json({ id: 'pi_' + m[1], status: 'requires_capture', amount_capturable: amount, metadata: { order_code: m[1] } });
    }
    return Response.json({ error: { message: 'unstubbed ' + path } }, { status: 404 });
  }
  if (url.startsWith('http://local.test/')) {
    const u = new URL(url);
    const req = new Request(url, init);
    if (u.pathname === '/api/mock/ordering') return mock.POST(new Request('http://local.test/api/mock?w=ordering', req));
    if (u.pathname === '/api/mock/menu') return mock.POST(new Request('http://local.test/api/mock?w=menu', req));
    if (u.pathname === '/api/ordering-callback') return callback.POST(new Request('http://local.test/api/callback?kind=ordering', req));
    if (u.pathname === '/api/menu-callback') return callback.POST(new Request('http://local.test/api/callback?kind=menu', req));
  }
  return realFetch(url, init);
};

function callNode(handler, body) {
  return new Promise(resolve => {
    const res = { headers: {}, statusCode: 200, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.statusCode = c; return this; },
                  json(b) { resolve({ status: this.statusCode, body: b }); return this; } };
    handler({ method: 'POST', body, headers: { host: 'local.test' }, query: {} }, res);
  });
}
const stripeEvent = (code, id = 'evt_' + Math.random().toString(36).slice(2)) => {
  const raw = JSON.stringify({ id, type: 'checkout.session.completed', livemode: false,
    data: { object: { client_reference_id: code, payment_intent: 'pi_' + code, payment_status: 'unpaid', metadata: { order_code: code } } } });
  return stripeWebhook.POST(new Request('http://local.test/api/stripe-webhook', { method: 'POST', body: raw, headers: { 'stripe-signature': sign(raw, 'whsec_selftest') } }));
};
const order = async code => (await sql`SELECT * FROM orders WHERE order_code = ${code}`)[0];
async function newOrder(instructions = '', cart = [[0, 1, 2, ['0:0']], [0, 52, 1, []]]) {
  const r = await callNode(checkout, { cart, delivery: 'scheduled', drop_at: Date.now() + 3 * 3600e3, device_id: 'selftest', session_id: 'selftest-' + Math.random(),
                                       location_id: 1, mode: 'phone', instructions, menu_version: 'static' });
  if (r.status !== 200) throw new Error('checkout failed: ' + JSON.stringify(r.body));
  return r.body.order_code;
}

try {
  // ---- pricing ----
  const p = await priceCart([[0, 1, 2, ['0:0']], [0, 52, 1, []]], 'scheduled', 'static');
  const bc = p.lines[0], coke = p.lines[1];
  ok(bc.kind === 'entree' && bc.unit_cents === 1849 && bc.base_unit_cents === 1649, 'entrée gets +$2 (Butter Chicken 16.49 -> 18.49)');
  ok(coke.kind === 'drink' && coke.unit_cents === coke.base_unit_cents, 'drink price unchanged');
  ok(p.markup_total === 400 && p.restaurant_subtotal === 1649 * 2 + 274, 'markup total = $2 × 2 entrée units; base subtotal kept separate');
  const withMod = await priceCart([[0, 0, 1, ['0:0', '1:1']]], 'scheduled', 'static');
  ok(withMod.lines[0].unit_cents - withMod.lines[0].base_unit_cents === 200, 'modifier prices not marked up');
  let threw = null; try { await priceCart([[0, 1, 1, ['0:0']]], 'scheduled', 'not-a-version'); } catch (e) { threw = e.message; }
  ok(/menu was just updated/.test(threw || ''), 'stale menu version rejected');

  // ---- menu webhook ----
  ok(!!menus.checkOrderingUrl('https://www.ubereats.com/store/x'), 'marketplace URLs rejected');
  await sql`INSERT INTO restaurants (idx, name, address, ordering_url) VALUES (900, 'Selftest Kitchen', '1 Test St', 'https://example.com/selftest') ON CONFLICT (idx) DO UPDATE SET menu = NULL, ordering_url = EXCLUDED.ordering_url`;
  let m = await menus.requestMenuRefresh(900);
  let [rr] = await sql`SELECT * FROM restaurants WHERE idx = 900`;
  ok(m.ok && rr.refresh_status === 'ok' && rr.menu.items.length === 4, 'menu published (sold-out item excluded)', JSON.stringify(m));
  ok(rr.menu.items.find(x => x[0] === 'Grilled Chicken Plate')[5].g[1].options.length === 2, 'unavailable modifier option excluded');
  const v1 = rr.menu_version;
  const pm = await priceCart([[900, 0, 1, ['0:0', '1:0']]], 'scheduled', v1);
  ok(pm.lines[0].unit_cents === 1450 + 200 + 400 && pm.lines[0].base_unit_cents === 1450 + 400, 'webhook menu priced: base + $2 entrée + modifier');
  for (const [url, label] of [['https://example.com/mock-invalid', 'invalid menu'], ['https://example.com/mock-fail', 'workflow HTTP 500']]) {
    await sql`UPDATE restaurants SET ordering_url = ${url} WHERE idx = 900`;
    m = await menus.requestMenuRefresh(900);
    [rr] = await sql`SELECT * FROM restaurants WHERE idx = 900`;
    ok(!m.ok && rr.refresh_status === 'error' && rr.menu_version === v1 && rr.refresh_error, `${label}: error shown, last valid menu kept`, rr.refresh_error?.slice(0, 90));
  }
  await sql`UPDATE restaurants SET ordering_url = 'https://example.com/mock-async' WHERE idx = 900`;
  m = await menus.requestMenuRefresh(900);
  [rr] = await sql`SELECT * FROM restaurants WHERE idx = 900`;
  ok(m.pending && rr.refresh_status === 'ok', 'async refresh: 202 then signed callback publishes');
  const stale = JSON.stringify({ type: 'menu.result', request_id: 'old', restaurant_id: 900, status: 'ok', menu: {} });
  let r = await callback.POST(new Request('http://local.test/api/callback?kind=menu', { method: 'POST', body: stale, headers: { 'x-lobby-signature': sign(stale, 'menu_selftest') } }));
  ok(r.status === 409, 'menu callback with stale request_id rejected');
  r = await callback.POST(new Request('http://local.test/api/callback?kind=menu', { method: 'POST', body: stale, headers: { 'x-lobby-signature': sign(stale, 'wrong') } }));
  ok(r.status === 401, 'menu callback with bad signature rejected');

  // ---- happy path ----
  let code = await newOrder();
  let o = await order(code);
  ok(o.status === 'pending' && +o.markup_total === 4 && +o.restaurant_subtotal === 35.72, 'checkout: pending order with base prices stored', `total ${o.total}`);
  r = await stripeEvent(code);
  o = await order(code);
  ok(r.status === 200 && o.status === 'confirmed' && o.captured_at && o.batch_id && o.restaurant_confirmation?.confirmation_number, 'authorized -> placed -> confirmed -> captured -> batched');
  const attempts = o.placement_attempts;
  r = await stripeEvent(code);
  o = await order(code);
  ok(o.placement_attempts === attempts && stripeCalls.filter(c => c.path.endsWith(code + '/capture')).length === 1, 'duplicate Stripe webhook: no second placement or capture');
  const dupe = JSON.stringify({ type: 'order.result', kiosk_order_id: code, status: 'confirmed', restaurant_confirmation: { confirmation_number: 'X', total_charged: 1 } });
  r = await callback.POST(new Request('http://local.test/api/callback?kind=ordering', { method: 'POST', body: dupe, headers: { 'x-lobby-signature': sign(dupe, 'ordering_selftest') } }));
  ok((await r.json()).duplicate === true, 'duplicate ordering callback ignored');
  const badSig = await callback.POST(new Request('http://local.test/api/callback?kind=ordering', { method: 'POST', body: dupe, headers: { 'x-lobby-signature': 't=1,v1=00' } }));
  ok(badSig.status === 401, 'ordering callback with bad signature rejected');
  const happy = code;

  // ---- restaurant rejects ----
  code = await newOrder('mock:fail'); await stripeEvent(code); o = await order(code);
  ok(o.status === 'canceled' && o.released_at && !o.captured_at && stripeCalls.some(c => c.path.endsWith(code + '/cancel')), 'confirmed failure -> authorization released, not captured');

  // ---- unclear answer -> review, retry, release ----
  code = await newOrder('mock:unclear'); await stripeEvent(code); o = await order(code);
  ok(o.status === 'review' && !o.captured_at, 'unclear workflow answer -> review (no auto-retry)', o.review_reason);
  const again = await orders.placeOrder(code); o = await order(code);
  ok(again.duplicate && o.placement_attempts === 1, 'automatic re-placement blocked while under review');
  await orders.placeOrder(code, { retry: true }); o = await order(code);
  ok(o.status === 'review' && o.placement_attempts === 2, 'admin retry re-sends with same kiosk order ID');
  await orders.adminRelease(code); o = await order(code);
  ok(o.status === 'canceled' && o.released_at, 'admin release -> canceled');

  // ---- timeout ----
  code = await newOrder('mock:timeout'); await stripeEvent(code); o = await order(code);
  ok(o.status === 'placing' && o.placement_status === 'accepted', 'accepted but no confirmation -> stays placing (not shown as success)');
  await sql`UPDATE orders SET placement_requested_at = now() - interval '11 minutes' WHERE order_code = ${code}`;
  await orders.sweepOrders(); o = await order(code);
  ok(o.status === 'review', 'no confirmation within timeout -> review', o.review_reason);
  await orders.confirmAndCapture(code, { confirmation_number: 'MANUAL1', total_charged: 30, manual: true }, ['review']); o = await order(code);
  ok(o.status === 'confirmed' && o.captured_at, 'manual confirmation from review -> captured');

  // ---- overcharge ----
  code = await newOrder('mock:overcharge'); await stripeEvent(code); o = await order(code);
  ok(o.status === 'review' && !o.captured_at, 'restaurant total far above expected -> review, not captured', o.review_reason);
  await orders.adminRelease(code);

  // ---- capture failure ----
  captureFails = true; code = await newOrder(); await stripeEvent(code); o = await order(code); captureFails = false;
  ok(o.status === 'review' && /capturing the payment failed/.test(o.review_reason || ''), 'capture failure after confirmation -> review');

  // ---- payload sanity ----
  const [log] = await sql`SELECT count(*)::int AS n FROM order_log WHERE order_code = ${happy}`;
  ok(log.n >= 5, 'order log written');
  ok(!JSON.stringify(stripeCalls).includes('4242'), 'no card data anywhere in outbound calls');
} catch (e) {
  fail++; console.error('ERROR', e);
} finally {
  const codes = (await sql`SELECT order_code FROM orders WHERE device_id = 'selftest'`).map(r => r.order_code);
  await sql`DELETE FROM order_log WHERE order_code = ANY(${codes})`;
  await sql`DELETE FROM courier_batches b WHERE EXISTS (SELECT 1 FROM orders o WHERE o.batch_id = b.id AND o.device_id = 'selftest')
            AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.batch_id = b.id AND o.device_id <> 'selftest')`;
  await sql`DELETE FROM orders WHERE device_id = 'selftest'`;
  await sql`DELETE FROM restaurants WHERE idx = 900`;
  console.log(`\n${pass} passed, ${fail} failed (cleaned up ${codes.length} selftest orders)`);
  process.exit(fail ? 1 : 0);
}
