// Stripe calls this when a payment completes or a checkout expires. The signature is verified
// with STRIPE_WEBHOOK_SECRET so only Stripe can mark orders paid.
import { sql } from './_db.js';
import { createHmac, timingSafeEqual } from 'node:crypto';

async function rawBody(req) {
  if (typeof req.body === 'string') return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8');
  let raw = '';
  for await (const c of req) raw += c;
  return raw;
}

export function verify(raw, header, secret, toleranceSec = 300) {
  const parts = Object.fromEntries(String(header || '').split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k.trim(), v]));
  const sigs = String(header || '').split(',').filter(p => p.startsWith('v1=')).map(p => p.slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - t) > toleranceSec) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');
  return sigs.some(s => s.length === expected.length && timingSafeEqual(Buffer.from(s), Buffer.from(expected)));
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).end();
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return res.status(503).end('not configured');
  const raw = await rawBody(req);
  if (!verify(raw, req.headers['stripe-signature'], secret)) return res.status(400).end('bad signature');
  const event = JSON.parse(raw);
  const s = event.data?.object || {};
  const code = s.client_reference_id || s.metadata?.order_code;
  if (code && (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded')) {
    if (s.payment_status === 'paid') {
      await sql`UPDATE orders SET status = 'paid', paid_at = now(), amount_paid = ${(s.amount_total || 0) / 100},
                payment_ref = coalesce(${s.payment_intent}, payment_ref)
                WHERE order_code = ${code} AND status IN ('pending', 'expired')`;
    }
  } else if (code && (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed')) {
    await sql`UPDATE orders SET status = 'expired' WHERE order_code = ${code} AND status = 'pending'`;
  } else if (event.type === 'charge.refunded' && s.payment_intent) {
    await sql`UPDATE orders SET status = 'refunded' WHERE payment_ref = ${s.payment_intent} AND status = 'paid'`;
  }
  res.status(200).json({ received: true });
}
