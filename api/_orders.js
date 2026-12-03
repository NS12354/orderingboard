// Order lifecycle after payment. Contract for the ordering workflow: docs/WEBHOOKS.md.
//
//   pending ──(Stripe authorizes card)──> authorized ──(placement webhook sent)──> placing
//   placing ──(signed callback: confirmed)──> capturing ──> confirmed   (card captured, added to courier batch)
//   placing ──(signed callback: failed)─────> releasing ──> canceled    (card hold released, nothing charged)
//   placing ──(no/unclear answer, timeout)──> review                    (a person checks before any retry)
//
// Every transition is a conditional UPDATE on the current status, so duplicate webhook deliveries
// (Stripe or the ordering workflow) can never place, capture or release an order twice.
import { sql } from './_db.js';
import { orderingWebhook, orderingMethod, SITE } from './_mode.js';
import { sign } from './_sign.js';
import { stripe } from './_stripe.js';
import { startRun, finishRun, recordSteps, cleanSteps, cartSignature, checkOrderRun } from './_audit.js';

export const PLACEMENT_TIMEOUT_MIN = Number(process.env.PLACEMENT_TIMEOUT_MIN) || 10;
export const PICKUP_LEAD_MIN = Number(process.env.PICKUP_LEAD_MIN) || 25;
export const ACTIVE = ['authorized', 'to_place', 'placing', 'capturing', 'releasing', 'review'];

export async function log(code, kind, detail = null) {
  try { await sql`INSERT INTO order_log (order_code, kind, detail) VALUES (${code}, ${kind}, ${detail && JSON.stringify(detail)}::jsonb)`; }
  catch (e) { console.error('order_log', e.message); }
}

async function toReview(code, reason, from = ['placing', 'authorized', 'capturing', 'releasing']) {
  const [o] = await sql`UPDATE orders SET status = 'review', review_reason = ${reason.slice(0, 500)}
                        WHERE order_code = ${code} AND status = ANY(${from}) RETURNING order_code`;
  if (o) await log(code, 'review', { reason });
  return !!o;
}

// Stripe reported checkout.session.completed: verify the PaymentIntent is really authorized for this order
// and the right amount, then move pending -> authorized (exactly once) and send the order to the restaurant.
export async function onAuthorized({ code, paymentIntentId, livemode }) {
  const test = !livemode;
  const [o] = await sql`SELECT order_code, status, total, test_mode FROM orders WHERE order_code = ${code}`;
  if (!o) return { ignored: 'unknown order' };
  if (o.test_mode !== test) return { ignored: 'mode mismatch' };
  const pi = await stripe(test, `payment_intents/${encodeURIComponent(paymentIntentId)}`);
  const expected = Math.round(Number(o.total) * 100);
  if (pi.metadata?.order_code !== code) return { ignored: 'payment intent belongs to another order' };
  if (pi.status === 'succeeded') {
    // Checkout created before manual capture was turned on: money already captured. A person must decide.
    await sql`UPDATE orders SET payment_ref = ${pi.id}, amount_paid = ${pi.amount_received / 100}, paid_at = now(), authorized_at = now()
              WHERE order_code = ${code} AND status IN ('pending', 'expired')`;
    await toReview(code, 'Payment was captured immediately (older checkout). Place or refund manually.', ['pending', 'expired']);
    return { review: true };
  }
  if (pi.status !== 'requires_capture') return { ignored: `payment intent status ${pi.status}` };
  const [moved] = await sql`
    UPDATE orders SET status = 'authorized', authorized_at = now(), payment_ref = ${pi.id}
    WHERE order_code = ${code} AND status IN ('pending', 'expired') RETURNING order_code`;
  if (!moved) return { duplicate: true };
  await log(code, 'authorized', { payment_intent: pi.id, amount: pi.amount_capturable });
  if (pi.amount_capturable !== expected) {
    await toReview(code, `Authorized ${pi.amount_capturable / 100} but the order total is ${expected / 100}`, ['authorized']);
    return { review: true };
  }
  return placeOrder(code);
}

function placementPayload(o, r, loc, attempt, live) {
  return {
    type: 'order.place', version: 1, kiosk_order_id: o.order_code, attempt, test_mode: !live,
    callback_url: `${SITE()}/api/ordering-callback`,
    restaurant: { id: o.restaurant, name: o.restaurant_name, address: r?.address || null, ordering_url: r?.ordering_url || null },
    fulfillment: {
      type: 'pickup',
      pickup_at: o.pickup_at ? new Date(o.pickup_at).toISOString() : null, // null = as soon as possible
      picked_up_by: o.delivery === 'pickup' ? 'customer' : 'courier',
      timezone: loc?.timezone || 'America/Los_Angeles',
      pickup_name: `Lobby ${o.order_code}`,
    },
    items: (o.items || []).map(l => ({
      item_id: l.item_id, name: l.item, quantity: l.qty,
      base_unit_price: l.base_price, modifiers: l.modifiers || [],
    })),
    expected: {
      currency: 'USD',
      subtotal: Number(o.restaurant_subtotal),
      total: Number(o.restaurant_expected_total), // base subtotal + estimated tax; the restaurant computes the real tax
    },
    // No card data ever leaves this server. The workflow uses the company's approved payment method on its side.
    payment: { method: 'company_approved_method' },
  };
}

// Sends the order placement webhook. Allowed from 'authorized' (first try) or 'review' (manual retry).
// The kiosk order ID is the idempotency key, so the workflow must never place it twice.
export async function placeOrder(code, { retry = false } = {}) {
  // Manual ordering: hand the order to staff ("Orders to place" in the dashboard). Exactly once per order.
  if (orderingMethod() === 'manual') {
    const [m] = await sql`UPDATE orders SET status = 'to_place', placement_status = 'manual', placement_attempts = placement_attempts + 1,
                            placement_requested_at = now(), review_reason = NULL
                          WHERE order_code = ${code} AND status = ANY(${retry ? ['review'] : ['authorized']}) AND released_at IS NULL AND captured_at IS NULL
                          RETURNING order_code`;
    if (!m) return { duplicate: true };
    await log(code, 'sent_to_staff', { method: 'manual' });
    return { manual: true };
  }
  const hook = orderingWebhook();
  const [o] = await sql`
    UPDATE orders SET status = 'placing', placement_status = 'sending', placement_attempts = placement_attempts + 1,
                      placement_requested_at = now(), placement_error = NULL, review_reason = NULL
    WHERE order_code = ${code} AND status = ANY(${retry ? ['review'] : ['authorized']}) AND released_at IS NULL AND captured_at IS NULL
    RETURNING *`;
  if (!o) return { duplicate: true };
  if (o.test_mode === hook.live) return { review: await toReview(code, `Order was paid in ${o.test_mode ? 'test' : 'live'} mode but integrations are in ${hook.live ? 'live' : 'test'} mode`) };
  if (!hook.url || !hook.secret) return { review: await toReview(code, 'Ordering webhook is not configured') };
  const [[r], [loc]] = await Promise.all([
    sql`SELECT address, ordering_url FROM restaurants WHERE idx = ${o.restaurant}`,
    sql`SELECT timezone FROM locations WHERE id = ${o.location_id}`,
  ]);
  if (hook.live && !r?.ordering_url) return { review: await toReview(code, 'Restaurant has no ordering URL. Add it under Restaurants & menus.', ['placing']) };
  const body = JSON.stringify(placementPayload(o, r, loc, o.placement_attempts, hook.live));
  await startRun({ kind: 'order', ref: code, attempt: o.placement_attempts, restaurant: o.restaurant, orderingUrl: r?.ordering_url, cartSig: cartSignature(o.items) });
  await log(code, 'placement_sent', { attempt: o.placement_attempts, retry });
  let res, data;
  try {
    res = await fetch(hook.url, {
      method: 'POST', body, signal: AbortSignal.timeout(20_000),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': code, 'X-Lobby-Signature': sign(body, hook.secret) },
    });
    data = await res.json().catch(() => null);
  } catch (e) {
    // Unclear: the workflow may or may not have started. Never auto-retry; a person checks first.
    return { review: await toReview(code, `Ordering workflow did not answer (${e.name === 'TimeoutError' ? 'timed out' : e.message})`, ['placing']) };
  }
  if (!res.ok || data?.accepted !== true) {
    return { review: await toReview(code, `Ordering workflow did not accept the order (HTTP ${res.status}${data?.error ? ': ' + String(data.error).slice(0, 200) : ''})`, ['placing']) };
  }
  // Accepted is NOT confirmation. The order stays 'placing' until a signed result callback arrives.
  await sql`UPDATE orders SET placement_status = 'accepted', placement_id = ${String(data.placement_id || '').slice(0, 120) || null}
            WHERE order_code = ${code} AND status = 'placing'`;
  await log(code, 'placement_accepted', { placement_id: data.placement_id || null });
  return { accepted: true };
}

const money = n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n < 10000;

// Signed result callback from the ordering workflow (already signature-verified by the caller).
export async function onPlacementResult(p) {
  const code = String(p?.kiosk_order_id || '');
  const [o] = await sql`SELECT * FROM orders WHERE order_code = ${code}`;
  if (!o) return [404, { error: 'unknown kiosk_order_id' }];
  await log(code, 'placement_result', { status: p.status, placement_id: p.placement_id, confirmation: p.restaurant_confirmation, failure: p.failure });
  const attempt = Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : o.placement_attempts || 1;
  if (p.steps != null) {
    const c = cleanSteps(p.steps);
    if (c.error) return [400, { error: c.error }];
    await recordSteps('order', code, attempt, c.steps);
  }
  if (o.placement_id && p.placement_id && o.placement_id !== String(p.placement_id))
    return [409, { error: 'placement_id does not match this order' }];

  if (p.status === 'confirmed') {
    const c = p.restaurant_confirmation || {};
    const number = typeof c.confirmation_number === 'string' ? c.confirmation_number.trim().slice(0, 80) : '';
    if (!number || !money(c.total_charged)) {
      await toReview(code, 'Confirmation is missing a confirmation_number or total_charged', ['placing']);
      return [200, { status: 'review' }];
    }
    const expected = Number(o.restaurant_expected_total);
    const tolerance = Math.max(1, expected * 0.05);
    if (c.total_charged > expected + tolerance) {
      await sql`UPDATE orders SET restaurant_confirmation = ${JSON.stringify(c)}::jsonb WHERE order_code = ${code}`;
      await toReview(code, `Restaurant charged $${c.total_charged.toFixed(2)}, expected about $${expected.toFixed(2)}`, ['placing', 'review']);
      return [200, { status: 'review' }];
    }
    // Determinism check: the agent's own steps must rebuild exactly the cart the customer chose on the kiosk.
    const check = await checkOrderRun(code, attempt);
    if (!check.ok) {
      await sql`UPDATE orders SET restaurant_confirmation = ${JSON.stringify(c)}::jsonb WHERE order_code = ${code}`;
      await toReview(code, 'Agent check failed: ' + check.problems.join('; '), ['placing', 'review']);
      await finishRun('order', code, attempt, 'review');
      return [200, { status: 'review', check: check.problems }];
    }
    const confirmation = { ...c, confirmation_number: number, placement_id: p.placement_id || o.placement_id || null, verified_at: new Date().toISOString(), agent_fingerprint: check.fingerprint };
    const out = await confirmAndCapture(code, confirmation, ['placing', 'review']);
    if (!out.duplicate) await finishRun('order', code, attempt, out.status);
    return [200, out];
  }

  if (p.status === 'failed') {
    const reason = String(p.failure?.message || p.failure?.code || 'Restaurant could not take the order').slice(0, 300);
    const [moved] = await sql`UPDATE orders SET status = 'releasing', placement_status = 'failed', placement_error = ${reason}
                              WHERE order_code = ${code} AND status IN ('placing', 'review') RETURNING order_code`;
    if (!moved) return [200, { duplicate: true, status: o.status }];
    await finishRun('order', code, attempt, 'failed');
    return [200, await release(code, reason)];
  }

  await toReview(code, `Unclear result from ordering workflow: ${String(p.status).slice(0, 40)}`, ['placing']);
  return [200, { status: 'review' }];
}

// Verified restaurant confirmation -> capture the held payment -> add to the courier batch.
export async function confirmAndCapture(code, confirmation, from) {
  const [o] = await sql`UPDATE orders SET status = 'capturing', placement_status = 'confirmed', confirmed_at = now(),
                          restaurant_confirmation = ${JSON.stringify(confirmation)}::jsonb, review_reason = NULL
                        WHERE order_code = ${code} AND status = ANY(${from}) AND released_at IS NULL RETURNING *`;
  if (!o) {
    const [cur] = await sql`SELECT status, released_at FROM orders WHERE order_code = ${code}`;
    if (cur?.released_at && cur.status !== 'review') {
      // Restaurant confirmed after we already released the hold: someone must cancel the restaurant order.
      await sql`UPDATE orders SET status = 'review', review_reason = 'Restaurant confirmed AFTER the card hold was released. Cancel the restaurant order.',
                restaurant_confirmation = ${JSON.stringify(confirmation)}::jsonb WHERE order_code = ${code}`;
      await log(code, 'late_confirmation', confirmation);
    }
    return { duplicate: true, status: cur?.status };
  }
  await log(code, 'confirmed', confirmation);
  try {
    const pi = await stripe(o.test_mode, `payment_intents/${encodeURIComponent(o.payment_ref)}/capture`, { method: 'POST', params: {}, idempotencyKey: `capture-${code}` });
    const batch = await addToBatch(o);
    await sql`UPDATE orders SET status = 'confirmed', captured_at = now(), paid_at = now(), amount_paid = ${pi.amount_received / 100}, batch_id = ${batch}
              WHERE order_code = ${code} AND status = 'capturing'`;
    await log(code, 'captured', { amount: pi.amount_received / 100, batch_id: batch });
    return { status: 'confirmed' };
  } catch (e) {
    await toReview(code, `Restaurant confirmed but capturing the payment failed: ${e.message}`, ['capturing']);
    return { status: 'review' };
  }
}

export async function release(code, reason) {
  const [o] = await sql`SELECT payment_ref, test_mode FROM orders WHERE order_code = ${code}`;
  try {
    await stripe(o.test_mode, `payment_intents/${encodeURIComponent(o.payment_ref)}/cancel`, { method: 'POST', params: { cancellation_reason: 'abandoned' }, idempotencyKey: `cancel-${code}` });
  } catch (e) {
    if (e.code !== 'payment_intent_unexpected_state') {
      await toReview(code, `Order failed (${reason}) but releasing the card hold failed: ${e.message}`, ['releasing']);
      return { status: 'review' };
    }
  }
  await sql`UPDATE orders SET status = 'canceled', released_at = now(), review_reason = NULL WHERE order_code = ${code} AND status = 'releasing'`;
  await log(code, 'released', { reason });
  return { status: 'canceled' };
}

// Admin action from the dashboard: release a held payment for an order under review.
export async function adminRelease(code, reason = 'Released by admin') {
  const [moved] = await sql`UPDATE orders SET status = 'releasing', placement_error = coalesce(placement_error, ${reason})
                            WHERE order_code = ${code} AND status IN ('review', 'authorized', 'to_place') AND captured_at IS NULL RETURNING order_code`;
  if (!moved) return { error: 'Order is not waiting for review' };
  return release(code, reason);
}

async function addToBatch(o) {
  if (o.delivery === 'pickup') return null; // customer collects at the restaurant; no courier
  if (o.delivery === 'scheduled' && o.drop_at) {
    const [b] = await sql`
      INSERT INTO courier_batches (location_id, restaurant, drop_at) VALUES (${o.location_id}, ${o.restaurant}, ${o.drop_at})
      ON CONFLICT (coalesce(location_id, 0), restaurant, drop_at) WHERE drop_at IS NOT NULL DO UPDATE SET status = courier_batches.status
      RETURNING id`;
    return b.id;
  }
  const [b] = await sql`INSERT INTO courier_batches (location_id, restaurant, drop_at, status) VALUES (${o.location_id}, ${o.restaurant}, NULL, 'asap') RETURNING id`;
  return b.id;
}

// Orders stuck waiting are flagged for review (never retried automatically).
export async function sweepOrders() {
  const stuck = await sql`
    UPDATE orders SET status = 'review', review_reason = CASE status
        WHEN 'placing' THEN ${`No restaurant confirmation within ${PLACEMENT_TIMEOUT_MIN} minutes`}
        WHEN 'authorized' THEN 'Payment authorized but the order was never sent to the restaurant'
        ELSE 'Stopped while ' || status || ' the payment' END
    WHERE (status = 'placing' AND placement_requested_at < now() - make_interval(mins => ${PLACEMENT_TIMEOUT_MIN}))
       OR (status = 'authorized' AND authorized_at < now() - interval '3 minutes')
       OR (status IN ('capturing', 'releasing') AND coalesce(confirmed_at, placement_requested_at, authorized_at) < now() - interval '5 minutes')
    RETURNING order_code, review_reason`;
  for (const s of stuck) await log(s.order_code, 'review', { reason: s.review_reason });
  return stuck.length;
}
