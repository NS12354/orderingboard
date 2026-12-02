// Lets the kiosk and the customer's phone follow an order: pending (paying) -> authorized/placing
// (sending to the restaurant) -> confirmed (restaurant confirmed, card charged) or canceled (hold released).
import { sql, str, allow } from './_db.js';
import { sweepOrders } from './_orders.js';


export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const code = str(req.query.code, 20), session = str(req.query.session, 64);
  if (!code && !session) return res.status(400).json({ error: 'code or session required' });
  await sweepOrders().catch(e => console.error('sweep', e.message));
  const [o] = code
    ? await sql`SELECT order_code, status, restaurant, restaurant_name, delivery, drop_at, items, item_count, total, instructions, paid_at,
                       restaurant_confirmation->>'confirmation_number' AS confirmation_number
                FROM orders WHERE order_code = ${code} AND status <> 'placed' LIMIT 1`
    : await sql`SELECT order_code, status, restaurant, restaurant_name, delivery, drop_at, items, item_count, total, instructions, paid_at,
                       restaurant_confirmation->>'confirmation_number' AS confirmation_number
                FROM orders WHERE session_id = ${session} AND status NOT IN ('pending', 'expired', 'failed', 'placed')
                  AND ts > now() - interval '45 minutes'
                ORDER BY ts DESC LIMIT 1`;
  if (!o) return res.status(200).json({ order: null });
  // Customers only see a simplified status; review details stay in the dashboard.
  res.status(200).json({ order: { ...o, total: +o.total, drop_at: o.drop_at ? new Date(o.drop_at).getTime() : null } });
}
