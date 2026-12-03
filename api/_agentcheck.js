// "Can the ordering agent order here?" Runs the dry-run checkout test (api/_menureader.js testCheckout) for a
// restaurant and stores the result. Only restaurants that pass (agent_ready) take orders on a live kiosk and are
// put on a kiosk by discovery: we never want a person to have to place an order by hand.
// Runs in the local dashboard (it needs Chrome). The test never pays and never places an order.
import { randomUUID } from 'node:crypto';
import { sql } from './_db.js';
import { startRun, recordSteps, finishRun } from './_audit.js';

export const AGENT_RETEST_DAYS = 7; // sites change: passing restaurants are tested again weekly

export async function runCheckoutTest(idx) {
  const [r] = await sql`SELECT idx, name, ordering_url FROM restaurants WHERE idx = ${idx}`;
  if (!r) return { error: 'Unknown restaurant' };
  if (!r.ordering_url) return saveResult(idx, { ok: false, code: 'no_ordering_url', reason: 'No ordering link' });
  const { testCheckout } = await import('./_menureader.js');
  const ref = 'ct' + randomUUID().replace(/-/g, '').slice(0, 14);
  await startRun({ kind: 'checkout_test', ref, restaurant: idx, orderingUrl: r.ordering_url });
  const res = await testCheckout({ orderingUrl: r.ordering_url }).catch(e => ({ ok: false, code: 'error', reason: e.message, steps: [] }));
  const steps = (res.steps || []).map(s => ({ seq: s.seq, step_ts: s.ts, action: s.action, url: s.url || null, host: s.url ? new URL(s.url).hostname : null,
    target: s.target ? String(s.target).slice(0, 300) : null, item_id: null, item_name: s.item_name || null, modifier: null, quantity: null,
    result: s.result || null, screenshot_url: null, detail: s.detail || null }));
  await recordSteps('checkout_test', ref, 1, steps).catch(() => {});
  await finishRun('checkout_test', ref, 1, res.ok ? 'passed' : 'failed').catch(() => {});
  return saveResult(idx, res, ref);
}

async function saveResult(idx, res, ref = null) {
  const note = (res.ok ? 'Agent can check out as a guest' : 'Agent can’t order here: ' + res.reason).slice(0, 400);
  await sql`UPDATE restaurants SET agent_ready = ${!!res.ok}, agent_code = ${res.code}, agent_note = ${note},
              agent_platform = coalesce(${res.platform || null}, agent_platform), agent_checked_at = now() WHERE idx = ${idx}`;
  return { idx, ok: !!res.ok, code: res.code, note, platform: res.platform || null, run_ref: ref, secs: res.secs ?? null };
}
