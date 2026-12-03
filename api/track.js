// Records kiosk interaction events (taps, screen views, funnel steps) in batches.
import { sql, str, num, MODES, readJson, allow, isBot } from './_db.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['POST'])) return;
  if (isBot(req.headers['user-agent'])) return res.status(200).json({ ok: true, stored: 0, ignored: 'automated browser' });
  const b = readJson(req);
  const mode = MODES.has(b.mode) ? b.mode : 'demo';
  const device = str(b.device_id, 64);
  const loc = Number.isInteger(b.location_id) ? b.location_id : null;
  if (!device || !Array.isArray(b.events) || !b.events.length) return res.status(400).json({ error: 'bad batch' });
  const rows = b.events.slice(0, 200).map(e => ({
    client_ts: num(e.t) ? new Date(num(e.t)).toISOString() : null,
    session_id: str(e.session_id ?? b.session_id, 64),
    kind: str(e.kind, 40) || 'unknown',
    view: str(e.view, 40),
    x: num(e.x),
    y: num(e.y),
    target: str(e.target, 120),
    data: e.data && typeof e.data === 'object' ? JSON.stringify(e.data).slice(0, 2000) : null,
  }));
  await sql`
    INSERT INTO events (client_ts, device_id, session_id, mode, kind, view, x, y, target, data, location_id)
    SELECT r.client_ts, ${device}, r.session_id, ${mode}, r.kind, r.view, r.x, r.y, r.target, r.data::jsonb, ${loc}
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS r(client_ts timestamptz, session_id text, kind text, view text, x real, y real, target text, data text)`;
  res.status(200).json({ ok: true, stored: rows.length });
}
