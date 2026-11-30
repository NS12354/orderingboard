// Creates a pending order and a Stripe Checkout session for it. The customer pays on their phone;
// api/stripe-webhook.js marks the order paid when Stripe confirms the payment.
import { sql, str, num, MODES, readJson, allow } from './_db.js';
import { priceCart } from './_menu.js';
import { randomBytes } from 'node:crypto';

const code = () => 'LD-' + randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
const form = (obj, prefix = '', out = new URLSearchParams()) => {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v == null) continue;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
};

export default async function handler(req, res) {
  if (!allow(req, res, ['POST'])) return;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return res.status(503).json({ error: 'Payments are not set up yet' });
  const b = readJson(req);
  let priced;
  try { priced = priceCart(b.cart, b.delivery); } catch (e) { return res.status(400).json({ error: e.message }); }

  const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
  let back = str(b.return_url, 2000);
  if (!back || !back.startsWith(origin + '/')) back = origin + '/';
  const dropAt = num(b.drop_at);
  const dropOk = b.delivery !== 'instant' && dropAt && dropAt > Date.now() - 36e5 && dropAt < Date.now() + 8 * 864e5;
  const orderCode = code();
  const mode = MODES.has(b.mode) ? b.mode : 'phone';
  const loc = Number.isInteger(b.location_id) ? b.location_id : null;

  const [order] = await sql`
    INSERT INTO orders (order_code, device_id, session_id, mode, channel, restaurant, restaurant_name, delivery, drop_at,
                        items, item_count, subtotal, tax, delivery_fee, total, instructions, location_id, status)
    VALUES (${orderCode}, ${str(b.device_id, 64)}, ${str(b.session_id, 64)}, ${mode}, 'phone', ${priced.restaurant},
            ${priced.restaurant_name}, ${b.delivery === 'instant' ? 'instant' : 'scheduled'},
            ${dropOk ? new Date(dropAt).toISOString() : null},
            ${JSON.stringify(priced.lines.map(l => ({ item: l.item, qty: l.qty, options: l.options, price: l.unit_cents / 100 })))}::jsonb,
            ${priced.item_count}, ${priced.subtotal / 100}, ${priced.tax / 100}, ${priced.fee / 100}, ${priced.total / 100},
            ${str(b.instructions, 200)}, ${loc}, 'pending')
    RETURNING id`;

  const line_items = priced.lines.map(l => ({
    quantity: l.qty,
    price_data: { currency: 'usd', unit_amount: l.unit_cents, product_data: { name: l.item, description: l.options } },
  }));
  if (priced.tax) line_items.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: priced.tax, product_data: { name: 'Sales tax' } } });
  if (priced.fee) line_items.push({ quantity: 1, price_data: { currency: 'usd', unit_amount: priced.fee, product_data: { name: 'ASAP delivery' } } });

  const params = form({
    mode: 'payment',
    client_reference_id: orderCode,
    success_url: `${origin}/?order=${orderCode}`,
    cancel_url: back,
    expires_at: Math.floor(Date.now() / 1000) + 31 * 60,
    metadata: { order_code: orderCode, order_id: order.id },
    payment_intent_data: { metadata: { order_code: orderCode }, description: `${priced.restaurant_name} lobby order ${orderCode}` },
    line_items: Object.fromEntries(line_items.map((l, i) => [i, l])),
  });
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': orderCode },
    body: params,
  });
  const session = await r.json();
  if (!r.ok) {
    await sql`UPDATE orders SET status = 'failed' WHERE id = ${order.id}`;
    console.error('stripe error', session.error?.message);
    return res.status(502).json({ error: 'Could not start payment. Please try again.' });
  }
  await sql`UPDATE orders SET payment_ref = ${session.id} WHERE id = ${order.id}`;
  res.status(200).json({ url: session.url, order_code: orderCode, total: priced.total / 100 });
}
