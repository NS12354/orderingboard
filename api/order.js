// Stores a placed order (simulated payment, real customer action).
import { sql, str, num, MODES, readJson, allow } from './_db.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['POST'])) return;
  const o = readJson(req);
  const restaurant = num(o.restaurant);
  const items = Array.isArray(o.items) ? o.items.slice(0, 50) : [];
  if (restaurant == null || !items.length || num(o.total) == null) return res.status(400).json({ error: 'bad order' });
  const mode = MODES.has(o.mode) ? o.mode : 'demo';
  const [row] = await sql`
    INSERT INTO orders (order_code, device_id, session_id, mode, channel, restaurant, restaurant_name, delivery,
                        drop_at, items, item_count, subtotal, total, instructions, location_id)
    VALUES (${str(o.order_code, 20) || 'LD-?'}, ${str(o.device_id, 64)}, ${str(o.session_id, 64)}, ${mode},
            ${o.channel === 'phone' ? 'phone' : 'kiosk'}, ${restaurant}, ${str(o.restaurant_name, 80) || '?'},
            ${['instant', 'pickup'].includes(o.delivery) ? o.delivery : 'scheduled'},
            ${num(o.drop_at) ? new Date(num(o.drop_at)).toISOString() : null},
            ${JSON.stringify(items)}::jsonb, ${Math.max(0, Math.round(num(o.item_count) || 0))},
            ${num(o.subtotal) || 0}, ${num(o.total)}, ${str(o.instructions, 200)},
            ${Number.isInteger(o.location_id) ? o.location_id : null})
    RETURNING id`;
  res.status(200).json({ ok: true, id: row.id });
}
