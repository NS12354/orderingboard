// Agent audit trail: every link the menu/ordering agents pull and every step they take, stored per run,
// and a deterministic cross-check of the ordering agent's steps against what the customer chose on the
// touch screen (the cart stored with the order). Contract: docs/WEBHOOKS.md, "Agent steps".
import { createHash } from 'node:crypto';
import { sql } from './_db.js';

export const ACTIONS = new Set([
  'navigate', 'fetch', 'click', 'type', 'select_item', 'select_modifier', 'set_quantity', 'add_to_cart',
  'remove_from_cart', 'view_cart', 'checkout', 'set_pickup_time', 'submit_payment', 'submit_order',
  'read_confirmation', 'extract_menu', 'screenshot', 'wait', 'error', 'other',
  // written by this server (source = 'board')
  'request_menu', 'request_order',
]);
const SUBMIT = new Set(['submit_order']);
const s = (v, max) => (v == null || v === '' ? null : String(v).slice(0, max));
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 12);
const norm = t => String(t ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

export function hostOf(u) { try { return new URL(u).hostname.toLowerCase(); } catch { return null; } }
// A link is "on site" if it is the ordering site's host, a subdomain of it, or listed in AGENT_ALLOWED_HOSTS
// (e.g. the restaurant's payment provider).
export function onSite(host, allowed) {
  if (!host) return true;
  const base = (allowed || '').replace(/^www\./, '');
  const extra = (process.env.AGENT_ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
  return !!base && (host === base || host.endsWith('.' + base)) || extra.some(h => host === h || host.endsWith('.' + h));
}

// Validate + normalize steps from a workflow. Unknown actions are kept as 'other' (original in detail).
export function cleanSteps(steps) {
  if (!Array.isArray(steps)) return { error: 'steps must be an array' };
  if (steps.length > 500) return { error: 'too many steps (max 500 per delivery)' };
  const out = [];
  for (const [i, st] of steps.entries()) {
    if (!st || typeof st !== 'object') return { error: `steps[${i}] must be an object` };
    if (!Number.isInteger(st.seq) || st.seq < 1 || st.seq > 100000) return { error: `steps[${i}].seq must be a positive integer` };
    const known = ACTIONS.has(st.action) && !['request_menu', 'request_order'].includes(st.action);
    const ts = st.ts && !Number.isNaN(Date.parse(st.ts)) ? new Date(st.ts).toISOString() : null;
    let detail = st.detail && typeof st.detail === 'object' ? st.detail : null;
    if (!known) detail = { ...(detail || {}), original_action: s(st.action, 60) };
    if (detail && JSON.stringify(detail).length > 4000) detail = { truncated: true };
    const mod = st.modifier && typeof st.modifier === 'object' ? { group: s(st.modifier.group, 80), option: s(st.modifier.option, 80) } : null;
    out.push({
      seq: st.seq, step_ts: ts, action: known ? st.action : 'other', url: s(st.url, 2000), host: st.url ? hostOf(st.url) : null,
      target: s(st.target, 300), item_id: s(st.item_id, 80), item_name: s(st.item_name, 120), modifier: mod,
      quantity: Number.isInteger(st.quantity) ? st.quantity : null,
      result: ['ok', 'error'].includes(st.result) ? st.result : null,
      screenshot_url: /^https:\/\//.test(st.screenshot_url || '') ? s(st.screenshot_url, 1000) : null, detail,
    });
  }
  return { steps: out };
}

// Idempotent: the same (run, attempt, source, seq) is stored once, so re-delivered steps are ignored.
export async function recordSteps(kind, ref, attempt, steps, source = 'agent') {
  if (!steps.length) return 0;
  const rows = await sql`
    INSERT INTO agent_steps (run_kind, run_ref, attempt, source, seq, step_ts, action, url, host, target, item_id, item_name, modifier, quantity, result, screenshot_url, detail)
    SELECT ${kind}, ${ref}, ${attempt}, ${source}, x.seq, x.step_ts, x.action, x.url, x.host, x.target, x.item_id, x.item_name, x.modifier, x.quantity, x.result, x.screenshot_url, x.detail
    FROM jsonb_to_recordset(${JSON.stringify(steps)}::jsonb) AS x(seq int, step_ts timestamptz, action text, url text, host text, target text,
         item_id text, item_name text, modifier jsonb, quantity int, result text, screenshot_url text, detail jsonb)
    ON CONFLICT (run_kind, run_ref, attempt, source, seq) DO NOTHING RETURNING id`;
  return rows.length;
}

export async function startRun({ kind, ref, attempt = 1, restaurant, orderingUrl, cartSig = null }) {
  const allowed = hostOf(orderingUrl);
  await sql`INSERT INTO agent_runs (run_kind, run_ref, attempt, restaurant, allowed_host, cart_sig)
            VALUES (${kind}, ${ref}, ${attempt}, ${restaurant}, ${allowed}, ${cartSig})
            ON CONFLICT (run_kind, run_ref, attempt) DO UPDATE SET started_at = now(), status = 'running'`;
  await recordSteps(kind, ref, attempt, [{ seq: 0, step_ts: new Date().toISOString(), action: kind === 'menu' ? 'request_menu' : 'request_order',
    url: orderingUrl || null, host: allowed, target: 'Workflow asked to ' + (kind === 'menu' ? 'pull the menu from' : 'order on') + ' this link',
    item_id: null, item_name: null, modifier: null, quantity: null, result: 'ok', screenshot_url: null, detail: null }], 'board');
}
export const finishRun = (kind, ref, attempt, status) =>
  sql`UPDATE agent_runs SET status = ${status}, finished_at = now() WHERE run_kind = ${kind} AND run_ref = ${ref} AND attempt = ${attempt}`;

// What the customer chose on the touch screen, as comparable lines.
export const cartLines = items => (items || []).map(l => ({
  item_id: l.item_id || null, item: l.item, qty: l.qty,
  mods: (l.modifiers || []).map(m => norm(m.group) + '=' + norm(m.option)).sort(),
}));
export const cartSignature = items => hash(cartLines(items).map(l => [l.item_id || norm(l.item), l.qty, l.mods]).sort());

// Rebuild the cart the agent built from its steps: select_item opens a line, select_modifier / set_quantity
// change it, add_to_cart puts it in the cart, remove_from_cart takes the latest matching line out.
export function agentLines(steps) {
  const lines = [], dangling = [];
  let cur = null;
  for (const st of [...steps].sort((a, b) => a.seq - b.seq)) {
    if (st.action === 'select_item') { if (cur) dangling.push(cur); cur = { item_id: st.item_id, item: st.item_name, qty: null, mods: [], seqs: [st.seq] }; }
    else if (st.action === 'select_modifier' && cur && st.modifier) { cur.mods.push(norm(st.modifier.group) + '=' + norm(st.modifier.option)); cur.seqs.push(st.seq); }
    else if (st.action === 'set_quantity' && cur) { cur.qty = st.quantity; cur.seqs.push(st.seq); }
    else if (st.action === 'add_to_cart' && cur) { cur.qty = cur.qty ?? st.quantity ?? 1; cur.mods.sort(); cur.seqs.push(st.seq); lines.push(cur); cur = null; }
    else if (st.action === 'remove_from_cart') {
      const k = lines.map(l => sameItem(l, { item_id: st.item_id, item: st.item_name })).lastIndexOf(true);
      if (k >= 0) lines.splice(k, 1);
    }
  }
  if (cur) dangling.push(cur);
  return { lines, dangling };
}
const sameItem = (a, b) => (a.item_id && b.item_id ? a.item_id === b.item_id : norm(a.item) === norm(b.item));
const label = l => `${l.qty ?? '?'} × ${l.item}${l.mods.length ? ' · ' + l.mods.map(m => m.split('=')[1]).join(', ') : ''}`;

// Deterministic comparison. Blocking problems stop the payment capture and send the order to review.
export function reconcile(order, steps, allowedHost) {
  const agentSteps = steps.filter(x => x.source !== 'board');
  const expected = cartLines(order.items);
  const { lines: got, dangling } = agentLines(agentSteps);
  const used = new Set(), rows = [];
  for (const e of expected) {
    let k = got.findIndex((g, i) => !used.has(i) && sameItem(e, g) && g.qty === e.qty && JSON.stringify(g.mods) === JSON.stringify(e.mods));
    let status = 'match';
    if (k < 0) {
      k = got.findIndex((g, i) => !used.has(i) && sameItem(e, g));
      status = k < 0 ? 'missing' : got[k].qty !== e.qty ? 'quantity differs' : 'options differ';
    }
    if (k >= 0) used.add(k);
    rows.push({ customer: label(e), agent: k >= 0 ? label(got[k]) : '—', status, agent_steps: k >= 0 ? got[k].seqs : [] });
  }
  got.forEach((g, i) => { if (!used.has(i)) rows.push({ customer: '—', agent: label(g), status: 'extra item', agent_steps: g.seqs }); });

  const problems = [], warnings = [];
  if (!agentSteps.length) problems.push('The agent reported no steps');
  const bad = rows.filter(r => r.status !== 'match');
  if (bad.length) problems.push(`Agent cart differs from the customer's cart (${bad.map(r => r.status).join(', ')})`);
  if (agentSteps.length && !agentSteps.some(x => SUBMIT.has(x.action))) problems.push('No submit_order step reported');
  const offsite = agentSteps.filter(x => x.url && !onSite(x.host, allowedHost));
  if (offsite.length) warnings.push(`${offsite.length} link(s) outside ${allowedHost || 'the ordering site'}: ${[...new Set(offsite.map(x => x.host))].join(', ')}`);
  if (dangling.length) warnings.push(`${dangling.length} item(s) selected but never added to the cart`);
  const errs = agentSteps.filter(x => x.result === 'error').length;
  if (errs) warnings.push(`${errs} step(s) reported an error`);
  const seqs = agentSteps.map(x => x.seq).sort((a, b) => a - b);
  if (seqs.length && seqs[seqs.length - 1] !== seqs.length) warnings.push('Step numbers have gaps (some steps may be missing)');

  // Same cart -> same path. URLs and timestamps are left out so only the decisions are compared.
  const fingerprint = hash(agentSteps.filter(x => x.action !== 'wait' && x.action !== 'screenshot')
    .sort((a, b) => a.seq - b.seq).map(x => [x.action, x.item_id || norm(x.item_name), x.modifier ? norm(x.modifier.option) : null, x.quantity]));
  return { ok: !problems.length, problems, warnings, rows, fingerprint, steps: agentSteps.length, links: agentSteps.filter(x => x.url).length, offsite: offsite.length };
}

export async function checkOrderRun(code, attempt) {
  const [o] = await sql`SELECT order_code, items, restaurant FROM orders WHERE order_code = ${code}`;
  const [run] = await sql`SELECT * FROM agent_runs WHERE run_kind = 'order' AND run_ref = ${code} AND attempt = ${attempt}`;
  const steps = await sql`SELECT * FROM agent_steps WHERE run_kind = 'order' AND run_ref = ${code} AND attempt = ${attempt} ORDER BY seq`;
  const result = reconcile(o, steps, run?.allowed_host);
  // Earlier runs with the same restaurant and cart should have taken the same path.
  const prior = run?.cart_sig ? await sql`
    SELECT DISTINCT fingerprint FROM agent_runs WHERE run_kind = 'order' AND restaurant = ${o.restaurant} AND cart_sig = ${run.cart_sig}
      AND fingerprint IS NOT NULL AND NOT (run_ref = ${code} AND attempt = ${attempt})` : [];
  result.consistent_with_previous = prior.length ? prior.every(p => p.fingerprint === result.fingerprint) : null;
  if (result.consistent_with_previous === false) result.warnings.push('Same cart took a different path in an earlier order');
  await sql`UPDATE agent_runs SET check_result = ${JSON.stringify(result)}::jsonb, fingerprint = ${result.fingerprint}
            WHERE run_kind = 'order' AND run_ref = ${code} AND attempt = ${attempt}`;
  return result;
}
