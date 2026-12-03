import { neon } from '@neondatabase/serverless';

export const sql = neon(process.env.DATABASE_URL);

export const str = (v, max = 200) => (v == null ? null : String(v).slice(0, max));
export const num = v => (Number.isFinite(+v) ? +v : null);
export const MODES = new Set(['kiosk', 'phone', 'demo']);
// Automated browsers (link previews, crawlers, headless test runs) are never registered as kiosks or counted.
export const isBot = ua => /HeadlessChrome|bot\b|crawler|spider|preview|facebookexternalhit|slackbot|vercel-screenshot|lighthouse/i.test(String(ua || ''));

export function readJson(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  try { return JSON.parse(req.body || '{}'); } catch { return {}; }
}

export function allow(req, res, methods) {
  res.setHeader('Cache-Control', 'no-store');
  if (!methods.includes(req.method)) {
    res.status(405).json({ error: 'method not allowed' });
    return false;
  }
  return true;
}
