// Stripe calls this when a checkout completes (card authorized), expires, or is refunded.
// The signature is verified with the live or test webhook secret, so only Stripe can move an order.
import { sql } from './_db.js';
import { verify } from './_sign.js';
import { stripeWebhookSecrets } from './_mode.js';
import { onAuthorized, log } from './_orders.js';

export { verify };

// Web-standard handler: the raw body is needed byte-for-byte to check Stripe's signature.
export async function POST(request) {
  const secrets = stripeWebhookSecrets();
  if (!secrets.length) return new Response('not configured', { status: 503 });
  const raw = await request.text();
  if (!secrets.some(s => verify(raw, request.headers.get('stripe-signature'), s))) return new Response('bad signature', { status: 400 });
  const event = JSON.parse(raw);
  const s = event.data?.object || {};
  const code = s.client_reference_id || s.metadata?.order_code;
  try {
    if (code && (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded')) {
      if (s.payment_intent) {
        const out = await onAuthorized({ code, paymentIntentId: s.payment_intent, livemode: !!event.livemode });
        await log(code, 'stripe_event', { type: event.type, id: event.id, result: out });
      }
    } else if (code && (event.type === 'checkout.session.expired' || event.type === 'checkout.session.async_payment_failed')) {
      await sql`UPDATE orders SET status = 'expired' WHERE order_code = ${code} AND status = 'pending'`;
    } else if (event.type === 'charge.refunded' && s.payment_intent) {
      await sql`UPDATE orders SET status = 'refunded' WHERE payment_ref = ${s.payment_intent} AND status IN ('paid', 'confirmed')`;
    } else if (event.type === 'payment_intent.canceled' && s.metadata?.order_code) {
      // e.g. the 7-day authorization expired before anyone resolved a review
      await sql`UPDATE orders SET released_at = coalesce(released_at, now()),
                  status = CASE WHEN status IN ('review', 'authorized', 'placing') THEN 'review' ELSE status END,
                  review_reason = CASE WHEN status IN ('review', 'authorized', 'placing') THEN 'Card hold was canceled by Stripe (expired or canceled)' ELSE review_reason END
                WHERE order_code = ${s.metadata.order_code} AND captured_at IS NULL`;
    }
  } catch (e) {
    console.error('stripe webhook', event.type, e.message);
    return Response.json({ error: 'processing failed' }, { status: 500 }); // Stripe retries; transitions are idempotent
  }
  return Response.json({ received: true });
}
