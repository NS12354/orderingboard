// End-to-end test of menu + order webhooks against the real database, with Stripe stubbed and the
// mock workflows / callbacks called in-process (no network). Rows use device_id 'selftest' and restaurant
// idx 900 and are deleted at the end.   Run: npm run test:webhooks
process.env.INTEGRATIONS_MODE = 'test';
process.env.PUBLIC_BASE_URL = 'http://local.test';
process.env.STRIPE_TEST_SECRET_KEY = 'sk_test_selftest';
process.env.STRIPE_TEST_WEBHOOK_SECRET = 'whsec_selftest';
process.env.ORDERING_WEBHOOK_SECRET = 'ordering_selftest';
process.env.MENU_WEBHOOK_SECRET = 'menu_selftest';
delete process.env.ORDERING_WEBHOOK_URL_TEST; delete process.env.MENU_WEBHOOK_URL_TEST; delete process.env.ORDERING_METHOD;
delete process.env.MENU_WEBHOOK_URL; delete process.env.ORDERING_WEBHOOK_URL;

const { sql } = await import('../api/_db.js');
const { sign } = await import('../api/_sign.js');
const checkout = (await import('../api/checkout.js')).default;
const stripeWebhook = await import('../api/stripe-webhook.js');
const callback = await import('../api/callback.js');
const mock = await import('../api/mock.js');
const menus = await import('../api/_menus.js');
const orders = await import('../api/_orders.js');
const { priceCart } = await import('../api/_menu.js');
const audit = await import('../api/_audit.js');
const disc = await import('../api/_discover.js');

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
                                       location_id: DROPS_LOC, mode: 'phone', instructions, menu_version: 'static' });
  if (r.status !== 200) throw new Error('checkout failed: ' + JSON.stringify(r.body));
  return r.body.order_code;
}

// Tests use their own lobby-drop location so they never depend on how real locations are set up.
const [{ id: DROPS_LOC }] = await sql`INSERT INTO locations (slug, name, timezone, cutoff_min, restaurants, active, fulfillment)
  VALUES ('selftest-drops-' || floor(random() * 1e9)::text, 'Selftest drops', 'America/Los_Angeles', 30, '[{"r":0,"drops":["12:00"]}]', false, 'drops') RETURNING id`;
try {
  // ---- pricing ----
  const p = await priceCart([[0, 1, 2, ['0:0']], [0, 52, 1, []]], 'scheduled', 'static');
  const bc = p.lines[0], coke = p.lines[1];
  ok(bc.kind === 'entree' && bc.unit_cents === 1649 && bc.base_unit_cents === 1649 && bc.service_fee_cents === 400, 'entrée keeps the restaurant price; $2 × 2 service fee goes to Taxes & Fees');
  ok(coke.kind === 'drink' && coke.unit_cents === coke.base_unit_cents && coke.service_fee_cents === 0, 'drinks: restaurant price, no service fee');
  ok(p.markup_total === 400 && p.service_fee === 400 && p.restaurant_subtotal === 1649 * 2 + 274 && p.subtotal === p.restaurant_subtotal, 'subtotal = restaurant prices; service fee = $2 × 2 entrée units');
  ok(p.taxes_and_fees === p.tax + 400 && p.total === p.subtotal + p.tax + 400 + p.fee, '"Taxes & Fees" = sales tax + service fee, included in the total');
  // hybrid: whichever is greater, $2 per entrée or 10% of the subtotal
  const big = await priceCart([[0, 1, 1, ['0:0']], [0, 52, 5, []]], 'scheduled', 'static'); // 1 entrée + 5 drinks: 10% > $2
  ok(big.service_fee === Math.round(big.subtotal * 0.10) && big.service_fee > 200, 'hybrid fee: 10% when it is more than $2 per entrée', `${big.subtotal / 100} → fee ${big.service_fee / 100}`);
  ok(p.service_fee === 400 && Math.round(p.subtotal * 0.10) < 400, 'hybrid fee: $2 per entrée when it is more than 10%', `${p.subtotal / 100} → fee ${p.service_fee / 100}`);
  const withMod = await priceCart([[0, 0, 1, ['0:0', '1:1']]], 'scheduled', 'static');
  ok(withMod.lines[0].unit_cents === withMod.lines[0].base_unit_cents && withMod.lines[0].service_fee_cents === 200, 'modifiers at restaurant price; one $2 fee for one entrée');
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
  ok(pm.lines[0].unit_cents === 1450 + 400 && pm.lines[0].base_unit_cents === 1450 + 400 && pm.lines[0].service_fee_cents === 200, 'webhook menu priced at restaurant price + modifier; $2 fee separate');
  // included (default) ingredients: removing costs nothing and is sent as "No …"; extras cost their price
  const dm = await priceCart([[900, 0, 1, ['0:0', '2:1', '2:2']]], 'scheduled', v1);
  ok(dm.lines[0].options === 'Garlic · No Rice · Add Pickles' && dm.lines[0].base_unit_cents === 1450 + 75, 'defaults: removing is free, adding costs; changes described', dm.lines[0].options);
  ok(dm.lines[0].modifiers.some(m => m.option === 'No Rice' && m.removed) && !dm.lines[0].modifiers.some(m => m.option === 'Salad'), 'restaurant gets only the changes (No Rice, Add Pickles)');
  const dd = await priceCart([[900, 0, 1, ['0:0', '2:0', '2:1']]], 'scheduled', v1);
  ok(dd.lines[0].options === 'Garlic' || dd.lines[0].options.startsWith('Garlic'), 'unchanged defaults are implied, not listed', dd.lines[0].options);
  // opening hours: parsing, open-now, and no payment while closed
  const H = await import('../api/_hours.js');
  const sg = H.parseHours('Mon - Thu 10:00am - 9:00pm Fri - Sun 11:00am - 9:00pm');
  const at = x => new Date(x).getTime();
  ok(!H.openStatus(sg, at('2026-12-02T21:30:00-08:00'), 'America/Los_Angeles', 30).open && H.closedLabel(H.openStatus(sg, at('2026-12-02T21:30:00-08:00'), 'America/Los_Angeles', 30)) === 'Opens tomorrow 10 AM', 'hours: closed at 9:30pm, opens tomorrow 10 AM');
  ok(H.openStatus(sg, at('2026-12-02T12:00:00-08:00'), 'America/Los_Angeles', 30).open && !H.openStatus(sg, at('2026-12-02T20:45:00-08:00'), 'America/Los_Angeles', 30).open, 'hours: open at noon, closed 30 min before closing');
  ok(JSON.stringify(H.parseHours('WEDNESDAY - SUNDAY 5PM-9:30PM').mo) === undefined && H.parseHours('WEDNESDAY - SUNDAY 5PM-9:30PM').we[0][0] === 1020, 'hours: "Wednesday - Sunday 5PM-9:30PM" (closed Mon/Tue)');
  await sql`UPDATE restaurants SET hours = '{"mo":[[0,1]]}'::jsonb WHERE idx = 900`; // effectively always closed
  const closedTry = await callNode(checkout, { cart: [[900, 0, 1, ['0:0']]], delivery: 'pickup', device_id: 'selftest', location_id: 1, mode: 'phone', menu_version: v1 });
  ok(closedTry.status === 409 && closedTry.body.closed === true, 'checkout refused while the restaurant is closed (no payment taken)', closedTry.body.error);
  await sql`UPDATE restaurants SET hours = NULL WHERE idx = 900`;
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

  // ---- agent audit: steps vs the customer's touch-screen cart ----
  const run = async c => (await sql`SELECT * FROM agent_runs WHERE run_kind = 'order' AND run_ref = ${c} ORDER BY attempt DESC LIMIT 1`)[0];
  const steps = async c => sql`SELECT * FROM agent_steps WHERE run_kind = 'order' AND run_ref = ${c} ORDER BY source, seq`;
  let hr = await run(happy), hs = await steps(happy);
  ok(hr.check_result?.ok === true && hr.status === 'confirmed', 'happy path: agent steps rebuild the customer cart', JSON.stringify(hr.check_result?.rows?.map(r => r.status)));
  ok(hs.some(x => x.source === 'board' && x.action === 'request_order') && hs.filter(x => x.source === 'agent').length >= 10, 'board request + streamed agent steps stored', `${hs.length} steps`);
  ok(hs.filter(x => x.url).length >= 4, 'links pulled recorded', hs.filter(x => x.url).map(x => x.url).slice(0, 2).join(' '));
  const raw = JSON.stringify({ type: 'agent.steps', kiosk_order_id: happy, attempt: 1, steps: [{ seq: 1, action: 'navigate', url: 'https://x.test/' }] });
  r = await callback.POST(new Request('http://local.test/api/callback?kind=ordering', { method: 'POST', body: raw, headers: { 'x-lobby-signature': sign(raw, 'ordering_selftest') } }));
  ok((await r.json()).recorded === 0 && (await steps(happy)).length === hs.length, 're-delivered steps ignored (idempotent)');
  const same = await newOrder(); await stripeEvent(same); const sr = await run(same);
  ok(sr.check_result?.ok && sr.fingerprint === hr.fingerprint && sr.check_result.consistent_with_previous === true, 'same cart -> same path fingerprint', sr.fingerprint);
  code = await newOrder('mock:drift'); await stripeEvent(code); o = await order(code); let dr = await run(code);
  ok(o.status === 'review' && !o.captured_at && /options differ/.test(o.review_reason), 'agent picked a different option -> review, not charged', o.review_reason);
  ok(dr.check_result.rows[0].customer !== dr.check_result.rows[0].agent, 'mismatch shown side by side', `${dr.check_result.rows[0].customer}  vs  ${dr.check_result.rows[0].agent}`);
  await orders.adminRelease(code);
  code = await newOrder('mock:nosteps'); await stripeEvent(code); o = await order(code);
  ok(o.status === 'review' && /no steps/.test(o.review_reason), 'no steps reported -> review', o.review_reason);
  await orders.adminRelease(code);
  code = await newOrder('mock:offsite'); await stripeEvent(code); o = await order(code); dr = await run(code);
  ok(o.status === 'confirmed' && (await steps(code)).some(x => x.host === 'ads.tracker.test') && dr.check_result.warnings.some(w => /ads\.tracker\.test/.test(w)) && dr.check_result.consistent_with_previous === false, 'off-site link + changed path flagged as warnings', dr.check_result.warnings.join('; '));
  const recon = audit.reconcile({ items: [{ item_id: 'a', item: 'A', qty: 1, modifiers: [] }] },
    [{ seq: 1, action: 'select_item', item_id: 'a', item_name: 'A' }, { seq: 2, action: 'add_to_cart' }, { seq: 3, action: 'select_item', item_id: 'b', item_name: 'B' },
     { seq: 4, action: 'add_to_cart' }, { seq: 5, action: 'remove_from_cart', item_id: 'b' }, { seq: 6, action: 'submit_order' }], null);
  ok(recon.ok, 'agent removing an extra item before submitting still matches');
  const recon2 = audit.reconcile({ items: [{ item_id: 'a', item: 'A', qty: 2, modifiers: [] }] }, [{ seq: 1, action: 'select_item', item_id: 'a' }, { seq: 2, action: 'add_to_cart', quantity: 1 }, { seq: 3, action: 'submit_order' }], null);
  ok(!recon2.ok && recon2.rows[0].status === 'quantity differs', 'quantity mismatch detected');
  const ms = await sql`SELECT count(*)::int AS n FROM agent_steps s JOIN agent_runs r USING (run_kind, run_ref, attempt) WHERE r.run_kind = 'menu' AND r.restaurant = 900 AND s.url IS NOT NULL`;
  ok(ms[0].n >= 4, 'menu pulls record every link', `${ms[0].n} links`);

  // ---- discovery: own-site ordering only ----
  const noop = async () => {};
  ok((await disc.findOrdering({ name: 'T', website: 'https://www.toasttab.com/some-place' }, noop)).platform === 'Toast', 'direct-ordering provider recognised (Toast)');
  ok((await disc.findOrdering({ name: 'U', website: 'https://www.ubereats.com/store/x' }, noop)).status === 'marketplace_only', 'marketplace website rejected');
  ok((await disc.findOrdering({ name: 'L', website: 'http://127.0.0.1:4100/' }, noop)).status === 'unreachable', 'private addresses never fetched');

  // ---- pickup-only location: order any time, no drop, no courier ----
  const [pl] = await sql`INSERT INTO locations (slug, name, timezone, cutoff_min, restaurants, active, fulfillment)
    VALUES ('selftest-pickup', 'Selftest pickup', 'America/Los_Angeles', 30, '[{"r":0,"drops":[]}]', false, 'pickup') RETURNING id`;
  try {
    const bad = await callNode(checkout, { cart: [[0, 52, 1, []]], delivery: 'scheduled', drop_at: Date.now() + 3600e3, device_id: 'selftest', location_id: pl.id, mode: 'phone', menu_version: 'static' });
    ok(bad.status === 400, 'scheduled checkout refused at a pickup-only location');
    const pk = await callNode(checkout, { cart: [[0, 1, 1, ['0:0']]], delivery: 'pickup', device_id: 'selftest', session_id: 'selftest-pk', location_id: pl.id, mode: 'phone', menu_version: 'static' });
    code = pk.body.order_code; await stripeEvent(code); o = await order(code);
    ok(pk.status === 200 && o.delivery === 'pickup' && !o.drop_at && !o.pickup_at && +o.delivery_fee === 0, 'pickup order: no drop time, ASAP, no fee');
    ok(o.status === 'confirmed' && o.batch_id == null, 'pickup order confirmed and charged, not added to a courier batch');
    const pd = await callNode(checkout, { cart: [[0, 52, 1, []]], delivery: 'pickup', device_id: 'selftest', location_id: DROPS_LOC, mode: 'phone', menu_version: 'static' });
    ok(pd.status === 400, 'pickup checkout refused at a drop-schedule location');
  } finally { await sql`DELETE FROM locations WHERE id = ${pl.id}`; }

  // ---- manual ordering: staff place the order, card charged only after they confirm ----
  process.env.ORDERING_METHOD = 'manual';
  const { paymentsStatus } = await import('../api/_mode.js');
  ok(paymentsStatus().enabled && paymentsStatus().ordering === 'manual', 'manual mode enables payments without an ordering webhook');
  code = await newOrder(); r = await stripeEvent(code); o = await order(code);
  ok(o.status === 'to_place' && !o.captured_at, 'paid order goes to "Orders to place", card only held');
  await stripeEvent(code); o = await order(code);
  ok(o.status === 'to_place' && o.placement_attempts === 1, 'duplicate Stripe event does not queue it twice');
  let st = await (await import('../api/order-status.js')).default;
  await orders.confirmAndCapture(code, { confirmation_number: 'A-1042', total_charged: 38.5, manual: true, placed_by: 'staff' }, ['review', 'to_place']); o = await order(code);
  ok(o.status === 'confirmed' && o.captured_at && o.restaurant_confirmation.confirmation_number === 'A-1042', 'staff confirmation -> card charged, order confirmed');
  code = await newOrder(); await stripeEvent(code); await orders.adminRelease(code, 'Restaurant closed'); o = await order(code);
  ok(o.status === 'canceled' && o.released_at && !o.captured_at, 'staff "can\'t take it" -> hold released, not charged');
  delete process.env.ORDERING_METHOD;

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
  await sql`DELETE FROM agent_steps WHERE run_ref = ANY(${codes}) OR run_ref IN (SELECT run_ref FROM agent_runs WHERE run_kind = 'menu' AND restaurant = 900)`;
  await sql`DELETE FROM agent_runs WHERE run_ref = ANY(${codes}) OR (run_kind = 'menu' AND restaurant = 900)`;
  await sql`DELETE FROM restaurants WHERE idx = 900`;
  await sql`DELETE FROM courier_batches WHERE location_id = ${DROPS_LOC}`;
  await sql`DELETE FROM locations WHERE id = ${DROPS_LOC}`;
  console.log(`\n${pass} passed, ${fail} failed (cleaned up ${codes.length} selftest orders)`);
  process.exit(fail ? 1 : 0);
}
