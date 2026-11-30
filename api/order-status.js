// Lets the kiosk and the customer's phone see when an order has been paid.
import { sql, str, allow } from './_db.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const code = str(req.query.code, 20), session = str(req.query.session, 64);
  if (!code && !session) return res.status(400).json({ error: 'code or session required' });
  const [o] = code
    ? await sql`SELECT order_code, status, restaurant, restaurant_name, delivery, drop_at, items, item_count, total, instructions, paid_at
                FROM orders WHERE order_code = ${code} AND status <> 'placed' LIMIT 1`
    : await sql`SELECT order_code, status, restaurant, restaurant_name, delivery, drop_at, items, item_count, total, instructions, paid_at
                FROM orders WHERE session_id = ${session} AND status = 'paid' AND paid_at > now() - interval '45 minutes'
                ORDER BY paid_at DESC LIMIT 1`;
  if (!o) return res.status(200).json({ order: null });
  res.status(200).json({ order: { ...o, total: +o.total, drop_at: o.drop_at ? new Date(o.drop_at).getTime() : null } });
}
