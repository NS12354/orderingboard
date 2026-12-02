// Signed callbacks from the external workflows (contract: docs/WEBHOOKS.md).
//   POST /api/ordering-callback  -> restaurant order result (confirmed / failed)
//   POST /api/menu-callback      -> menu for an earlier 202-accepted refresh request
// Header X-Lobby-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, `${t}.${rawBody}`)>, max 5 minutes old.
// Web-standard handler so the raw body is available for the signature check.
import { verify } from './_sign.js';
import { onPlacementResult } from './_orders.js';
import { publishMenu } from './_menus.js';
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
    const out = await publishMenu(idx, String(p.request_id || ''), p.menu);
    return json(out, out.ok ? 200 : out.stale ? 409 : 422);
  } catch (e) {
    console.error('callback', kind, e.message);
    return json({ error: 'processing failed' }, 500);
  }
}
