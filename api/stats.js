// Real order counts per restaurant and drop, for the "neighbors ordered" line on the kiosk.
import { sql, allow } from './_db.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const rows = await sql`
    SELECT restaurant, drop_at, count(*)::int AS orders
    FROM orders
    WHERE mode IN ('kiosk', 'phone') AND delivery = 'scheduled' AND drop_at >= now() - interval '2 hours'
    GROUP BY restaurant, drop_at`;
  res.setHeader('Cache-Control', 's-maxage=10, stale-while-revalidate=20');
  res.status(200).json({ drops: rows.map(r => ({ restaurant: r.restaurant, drop_at: new Date(r.drop_at).getTime(), orders: r.orders })) });
}
