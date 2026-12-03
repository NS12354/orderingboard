// Creates a pending order and a Stripe Checkout session for it. The card is only AUTHORIZED here
// (capture_method=manual). api/stripe-webhook.js sends the order to the restaurant once Stripe confirms
// the authorization, and the payment is captured only after the restaurant confirms (api/_orders.js).
import { sql, str, num, MODES, readJson, allow } from './_db.js';
import { priceCart, MenuChanged } from './_menu.js';
import { paymentsStatus, isLive } from './_mode.js';
import { stripe } from './_stripe.js';
import { PICKUP_LEAD_MIN } from './_orders.js';
import { openStatus, closedLabel } from './_hours.js';
import { randomBytes } from 'node:crypto';

const code = () => 'LD-' + randomBytes(4).toString('hex').toUpperCase().slice(0, 6);

export default async function handler(req, res) {
  if (!allow(req, res, ['POST'])) return;
  if (!paymentsStatus().enabled) return res.status(503).json({ error: 'Payments are not available right now' });
  const test = !isLive();
  const b = readJson(req);
  let priced;
  try { priced = await priceCart(b.cart, b.delivery, typeof b.menu_version === 'string' ? b.menu_version : null); }
  catch (e) { return res.status(e instanceof MenuChanged ? 409 : 400).json({ error: e.message, menu_changed: e instanceof MenuChanged }); }

  // Never take payment while the restaurant is closed (orders stop 30 minutes before closing).
  {
    const [h] = await sql`SELECT r.hours, r.agent_ready, (SELECT timezone FROM locations WHERE id = ${Number.isInteger(b.location_id) ? b.location_id : null}) AS tz
                          FROM restaurants r WHERE r.idx = ${priced.restaurant}`;
    const st = openStatus(h?.hours || null, Date.now(), h?.tz || 'America/Los_Angeles', 30);
    // Live: only restaurants where the ordering agent has passed its checkout test take orders (never placed by hand).
    if (!test && !h?.agent_ready) return res.status(409).json({ error: `${priced.restaurant_name} isn’t taking kiosk orders right now. You have not been charged.`, not_orderable: true });
    if (!st.open) return res.status(409).json({ error: `${priced.restaurant_name} is closed right now · ${closedLabel(st)}. You have not been charged.`, closed: true });
  }
  if (priced.total < 50) return res.status(400).json({ error: 'Card payments need an order of at least $0.50. Please add something else.' }); // Stripe minimum
  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  let back = str(b.return_url, 2000);
  if (!back || !back.startsWith(origin + '/')) back = origin + '/';
  const loc = Number.isInteger(b.location_id) ? b.location_id : null;
  // Pickup-only locations: order any time, the customer collects at the restaurant (no drop, no courier).
  const [l] = loc ? await sql`SELECT fulfillment FROM locations WHERE id = ${loc}` : [];
  const pickupOnly = l?.fulfillment === 'pickup';
  if (pickupOnly !== (b.delivery === 'pickup'))
    return res.status(400).json({ error: 'This location’s ordering options changed. Please go back and check out again.' });
  const delivery = pickupOnly ? 'pickup' : b.delivery === 'instant' ? 'instant' : 'scheduled';
  const dropAt = num(b.drop_at);
  const dropOk = delivery === 'scheduled' && dropAt && dropAt > Date.now() && dropAt < Date.now() + 8 * 864e5;
  if (delivery === 'scheduled' && !dropOk) return res.status(400).json({ error: 'That drop time has passed. Please go back and check out again.' });
  const pickupAt = dropOk ? new Date(dropAt - PICKUP_LEAD_MIN * 60e3).toISOString() : null;
  const orderCode = code();
  const mode = MODES.has(b.mode) ? b.mode : 'phone';
  const items = priced.lines.map(l => ({
    item: l.item, item_id: l.item_id, kind: l.kind, qty: l.qty, options: l.options, modifiers: l.modifiers,
    price: l.unit_cents / 100, base_price: l.base_unit_cents / 100,
  }));

  const [order] = await sql`
    INSERT INTO orders (order_code, device_id, session_id, mode, channel, restaurant, restaurant_name, delivery, drop_at, pickup_at,
                        items, cart, menu_version, item_count, subtotal, tax, delivery_fee, total, markup_total,
                        restaurant_subtotal, restaurant_expected_total, instructions, location_id, status, test_mode)
    VALUES (${orderCode}, ${str(b.device_id, 64)}, ${str(b.session_id, 64)}, ${mode}, 'phone', ${priced.restaurant},
            ${priced.restaurant_name}, ${delivery},
            ${dropOk ? new Date(dropAt).toISOString() : null}, ${pickupAt},
            ${JSON.stringify(items)}::jsonb, ${JSON.stringify(b.cart)}::jsonb, ${priced.menu_version},
            ${priced.item_count}, ${priced.subtotal / 100}, ${priced.tax / 100}, ${priced.fee / 100}, ${priced.total / 100},
            ${priced.markup_total / 100}, ${priced.restaurant_subtotal / 100}, ${priced.restaurant_expected_total / 100},
            ${str(b.instructions, 200)}, ${loc}, 'pending', ${test})
    RETURNING id`;

  const line_items = priced.lines.map(l => ({
    quantity: l.qty,
    price_data: { currency: 'usd', unit_amount: l.unit_cents, product_data: { name: l.item, description: l.options } },
  }));
  if (priced.taxes_and_fees) line_items.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: priced.taxes_and_fees, product_data: { name: 'Taxes & Fees' } } });
  if (priced.fee) line_items.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: priced.fee, product_data: { name: 'ASAP delivery' } } });

  let session;
  try {
    session = await stripe(test, 'checkout/sessions', {
      method: 'POST', idempotencyKey: orderCode,
      params: {
        mode: 'payment',
        client_reference_id: orderCode,
        success_url: `${origin}/?order=${orderCode}`,
        cancel_url: back,
        expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
        metadata: { order_code: orderCode, order_id: order.id },
        payment_intent_data: {
          capture_method: 'manual', // hold only; captured after the restaurant confirms
          metadata: { order_code: orderCode },
          description: `${priced.restaurant_name} lobby order ${orderCode}`,
        },
        custom_text: { submit: { message: 'Your card is only charged once the restaurant confirms your order.' } },
        line_items: Object.fromEntries(line_items.map((l, i) => [i, l])),
      },
    });
  } catch (e) {
    await sql`UPDATE orders SET status = 'failed' WHERE id = ${order.id}`;
    console.error('stripe error', e.message);
    return res.status(502).json({ error: 'Could not start payment. Please try again.' });
  }
  await sql`UPDATE orders SET payment_ref = ${session.id} WHERE id = ${order.id}`;
  res.status(200).json({ url: session.url, order_code: orderCode, total: priced.total / 100 });
}
