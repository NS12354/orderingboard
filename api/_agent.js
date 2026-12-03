// Automatic order placement agent. Runs inside the local dashboard process (it needs Chrome and the agent's own
// browser profile, where staff have signed in to each restaurant's site and saved the company card there —
// the agent never sees or types card numbers).
//
// For each paid order waiting in "Orders to place" (status to_place) at a restaurant whose checkout is supported
// and marked ready:
//   1. claim it exactly once (to_place -> placing),
//   2. the restaurant's adapter builds the exact cart, sets pickup ASAP + pickup name, and checks the cart and the
//      restaurant total against the order BEFORE submitting (spending cap),
//   3. submits with the saved card, reads the confirmation number and total,
//   4. the normal verification path runs (cart-vs-steps check, total check) and only then the customer is charged.
// Stopped before submitting -> back to the manual queue (customer not charged).
// Unclear after submitting (timeout, unexpected page) -> review; never retried automatically (no double orders).
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { sql } from './_db.js';
import { onPlacementResult, log } from './_orders.js';
import { startRun, recordSteps } from './_audit.js';
import { oneAtATime } from './_polite.js';

export const PROFILE = process.env.AGENT_PROFILE_DIR || join(homedir(), 'Library', 'Application Support', 'OrderingBoardAgent');
export const SHOTS = join(PROFILE, '..', 'OrderingBoardAgentShots');
const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Supported ordering sites (matched on the ordering page's host).
const ADAPTERS = [
  { id: 'sweetgreen', test: h => /(^|\.)order\.sweetgreen\.com$/.test(h), load: () => import('./_agent_sweetgreen.js') },
];
export const adapterFor = url => { try { const h = new URL(url).hostname; return ADAPTERS.find(a => a.test(h)) || null; } catch { return null; } };

export async function agentSettings() {
  const [r] = await sql`SELECT value FROM app_settings WHERE key = 'agent'`;
  return { enabled: false, ...(r?.value || {}) };
}
export async function setAgentEnabled(enabled) {
  await sql`INSERT INTO app_settings (key, value) VALUES ('agent', ${JSON.stringify({ enabled: !!enabled })}::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = app_settings.value || EXCLUDED.value, updated_at = now()`;
  return agentSettings();
}

// The sign-in window (a normal, visible Chrome using the agent's profile) — staff sign in and save the card there.
let signInWindow = null;
const profileInUse = () => !!signInWindow || existsSync(join(PROFILE, 'SingletonLock'));
export function openAgentBrowser(url) {
  if (signInWindow) return { ok: false, error: 'The agent sign-in window is already open. Close it when you are done.' };
  mkdirSync(PROFILE, { recursive: true });
  signInWindow = spawn(CHROME, [`--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check', '--new-window', url], { stdio: 'ignore', detached: false });
  signInWindow.on('exit', () => { signInWindow = null; });
  return { ok: true };
}

async function withAgentBrowser(fn) {
  const { default: puppeteer } = await import('puppeteer-core');
  mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, userDataDir: PROFILE, protocolTimeout: 180000,
    args: ['--no-first-run'], handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1600 });
    page.on('dialog', d => d.dismiss().catch(() => {}));
    return await fn(page);
  } finally { await browser.close().catch(() => {}); }
}

// Runs one adapter for one order. dryRun stops before the final submit (used for testing a restaurant).
async function runAdapter(adapter, order, restaurant, attempt, dryRun) {
  const steps = [];
  const step = s => { steps.push({ seq: steps.length + 1, ts: new Date().toISOString(), result: 'ok', ...s }); };
  const shot = async (page, name) => {
    const f = join(SHOTS, `${order.order_code}-${attempt}-${String(steps.length + 1).padStart(2, '0')}-${name}.png`);
    await page.screenshot({ path: f, fullPage: false }).catch(() => {});
    step({ action: 'screenshot', target: name, detail: { file: f } });
  };
  const mod = await adapter.load();
  const result = await oneAtATime(() => withAgentBrowser(page => mod.placeOrder({ page, order, restaurant, step, shot, dryRun })))
    .catch(e => ({ status: steps.some(s => s.action === 'submit_order') ? 'unclear' : 'not_placed', reason: e.message }));
  // Store the agent's steps for the audit and the cart check (steps carry our item ids and option names).
  const clean = steps.map(s => ({ seq: s.seq, step_ts: s.ts, action: s.action, url: s.url || null, host: s.url ? new URL(s.url).hostname : null,
    target: s.target ? String(s.target).slice(0, 300) : null, item_id: s.item_id || null, item_name: s.item_name || null, modifier: s.modifier || null,
    quantity: Number.isInteger(s.quantity) ? s.quantity : null, result: s.result || null, screenshot_url: null, detail: s.detail || null }));
  await recordSteps('order', order.order_code, attempt, clean).catch(e => console.error('[agent] steps', e.message));
  return result;
}

// One pass: place at most one waiting order. Called every few seconds by the dashboard.
let busy = false;
export async function agentTick() {
  if (busy) return null;
  const settings = await agentSettings();
  if (!settings.enabled || profileInUse()) return null;
  busy = true;
  try {
    const waiting = await sql`
      SELECT o.order_code, r.ordering_url FROM orders o JOIN restaurants r ON r.idx = o.restaurant
      WHERE o.status = 'to_place' AND r.agent_ready AND r.ordering_url IS NOT NULL
        AND NOT coalesce(o.restaurant_confirmation ? 'agent_gave_up', false)
      ORDER BY o.ts LIMIT 5`;
    const next = waiting.find(w => adapterFor(w.ordering_url));
    if (!next) return null;
    return await placeWithAgent(next.order_code);
  } finally { busy = false; }
}

export async function placeWithAgent(code, { dryRun = false } = {}) {
  const [o0] = await sql`SELECT o.*, r.ordering_url, r.name AS rname, r.address AS raddress FROM orders o JOIN restaurants r ON r.idx = o.restaurant WHERE o.order_code = ${code}`;
  if (!o0) return { error: 'unknown order' };
  const adapter = adapterFor(o0.ordering_url);
  if (!adapter) return { error: 'No automatic checkout for this restaurant yet' };
  let order = o0, attempt = (o0.placement_attempts || 0) + 1;
  if (!dryRun) {
    const [claimed] = await sql`UPDATE orders SET status = 'placing', placement_status = 'agent', placement_attempts = placement_attempts + 1,
                                  placement_requested_at = now(), review_reason = NULL
                                WHERE order_code = ${code} AND status = 'to_place' AND captured_at IS NULL AND released_at IS NULL RETURNING *`;
    if (!claimed) return { duplicate: true };
    order = { ...o0, ...claimed }; attempt = claimed.placement_attempts;
    await startRun({ kind: 'order', ref: code, attempt, restaurant: order.restaurant, orderingUrl: order.ordering_url,
                     cartSig: (await import('./_audit.js')).cartSignature(order.items) });
    await log(code, 'agent_started', { adapter: adapter.id, attempt });
  }
  const restaurant = { idx: order.restaurant, name: o0.rname, address: o0.raddress, ordering_url: o0.ordering_url };
  const res = await runAdapter(adapter, order, restaurant, attempt, dryRun);
  if (dryRun) return res;
  await log(code, 'agent_result', { status: res.status, reason: res.reason || null, confirmation: res.confirmation_number || null, total: res.total_charged ?? null });

  if (res.status === 'confirmed') {
    // The usual verified path: cart rebuilt from the agent's steps must equal the customer's cart,
    // the restaurant total must be within tolerance; only then is the customer's card captured.
    const [status, body] = await onPlacementResult({ type: 'order.result', kiosk_order_id: code, attempt, status: 'confirmed',
      restaurant_confirmation: { confirmation_number: res.confirmation_number, total_charged: res.total_charged, placed_by: 'agent', pickup_at: res.pickup_at || null } });
    return { status: body.status || status, ...body };
  }
  if (res.status === 'not_placed') {
    // Stopped before submitting: nothing was ordered. Back to staff, customer not charged.
    await sql`UPDATE orders SET status = 'to_place', placement_status = 'agent_stopped',
                review_reason = ${('Agent stopped before ordering: ' + (res.reason || 'unknown') + '. Place it manually.').slice(0, 500)},
                restaurant_confirmation = coalesce(restaurant_confirmation, '{}'::jsonb) || '{"agent_gave_up": true}'::jsonb
              WHERE order_code = ${code} AND status = 'placing'`;
    return { status: 'to_place', reason: res.reason };
  }
  // Unclear after the order may have been submitted: a person must check the restaurant's site. Never retried.
  await sql`UPDATE orders SET status = 'review', placement_status = 'agent_unclear',
              review_reason = ${('Agent outcome unclear after submitting (' + (res.reason || 'no confirmation found') + '). Check the restaurant site/account before doing anything.').slice(0, 500)}
            WHERE order_code = ${code} AND status = 'placing'`;
  return { status: 'review', reason: res.reason };
}

// Recent screenshots for the dashboard (newest first).
export function recentShots(code) {
  if (!existsSync(SHOTS)) return [];
  return readdirSync(SHOTS).filter(f => f.startsWith(code + '-') && f.endsWith('.png'))
    .map(f => ({ f, t: statSync(join(SHOTS, f)).mtimeMs })).sort((a, b) => a.t - b.t).map(x => x.f);
}
