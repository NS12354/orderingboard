// Signed callbacks from the external workflows (contract: docs/WEBHOOKS.md).
//   POST /api/ordering-callback  -> restaurant order result (confirmed / failed)
//   POST /api/menu-callback      -> menu for an earlier 202-accepted refresh request
// Header X-Lobby-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>, max 5 minutes old.
// Web-standard handler so the raw body is available for the signature check.
import { verify } from './_sign.js';
import { onPlacementResult } from './_orders.js';
import { publishMenu, saveMenuSteps } from './_menus.js';
import { cleanSteps, recordSteps } from './_audit.js';
import { sql } from './_db.js';

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request) {
  const kind = new URL(request.url).searchParams.get('kind');
  const secret = kind === 'menu' ? process.env.MENU_WEBHOOK_SECRET : kind === 'ordering' ? process.env.ORDERING_WEBHOOK_SECRET : null;
  if (!secret) return json({ error: 'unknown callback' }, 404);
  const raw = await request.text();
  if (!verify(raw, request.headers.get('x-lobby-signature'), secret)) return json({ error: 'bad signature' }, 401);
  let p;
  try { p = JSON.parse(raw); } catch { return json({ error: 'invalid JSON' }, 400); }
  try {
    // Progress reports: steps can be streamed while the agent works, then the rest sent with the result.
    if (p.type === 'agent.steps') {
      if (kind === 'menu') {
        const out = await saveMenuSteps(String(p.request_id || ''), p.steps);
        return out.error ? json(out, out.error === 'Unknown request_id' ? 404 : 400) : json(out);
      }
      const code = String(p.kiosk_order_id || '');
      const [o] = await sql`SELECT placement_attempts FROM orders WHERE order_code = ${code}`;
      if (!o) return json({ error: 'unknown kiosk_order_id' }, 404);
      const c = cleanSteps(p.steps);
      if (c.error) return json({ error: c.error }, 400);
      const attempt = Number.isInteger(p.attempt) && p.attempt >= 1 ? p.attempt : o.placement_attempts || 1;
      return json({ recorded: await recordSteps('order', code, attempt, c.steps) });
    }
    if (kind === 'ordering') {
      if (p.type !== 'order.result') return json({ error: 'type must be order.result' }, 400);
      const [status, body] = await onPlacementResult(p);
      return json(body, status);
    }
    if (p.type !== 'menu.result') return json({ error: 'type must be menu.result' }, 400);
    const idx = Number(p.restaurant_id);
    if (!Number.isInteger(idx)) return json({ error: 'restaurant_id required' }, 400);
    if (p.status === 'error') {
      const [r] = await sql`UPDATE restaurants SET refresh_status = 'error', updated_at = now(),
                              refresh_error = ${'Menu workflow error: ' + String(p.error || 'unknown').slice(0, 300) + '. Previous menu kept.'}
                            WHERE idx = ${idx} AND refresh_request_id = ${String(p.request_id || '')} RETURNING idx`;
      return r ? json({ ok: true }) : json({ error: 'Stale or unknown request_id' }, 409);
    }
    if (p.steps != null) {
      const st = await saveMenuSteps(String(p.request_id || ''), p.steps);
      if (st.error && st.error !== 'Unknown request_id') return json(st, 400);
    }
    const out = await publishMenu(idx, String(p.request_id || ''), p.menu);
    return json(out, out.ok ? 200 : out.stale ? 409 : 422);
  } catch (e) {
    console.error('callback', kind, e.message);
    return json({ error: 'processing failed' }, 500);
  }
}
