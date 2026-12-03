// Kiosk configuration: which location this device belongs to, its time zone, restaurants and drop
// schedule, plus the server clock so kiosks never depend on the device's own clock or time zone.
// Locations and device assignments are edited in the local dashboard.
import { sql, str, allow, isBot } from './_db.js';
import { paymentsStatus, markup, servicePct, isLive } from './_mode.js';
import { publishedMenus, menusVersion } from './_menu.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const device = str(req.query.device, 64);
  const slug = str(req.query.loc, 64);
  let loc = null;
  if (device && !isBot(req.headers['user-agent'])) {
    // register / touch the device, then use its assigned location
    const [d] = await sql`
      INSERT INTO devices (device_id, user_agent) VALUES (${device}, ${str(req.headers['user-agent'], 200)})
      ON CONFLICT (device_id) DO UPDATE SET last_seen = now(), user_agent = EXCLUDED.user_agent
      RETURNING location_id`;
    if (d?.location_id && !slug) [loc] = await sql`SELECT * FROM locations WHERE id = ${d.location_id}`;
  }
  if (!loc && slug) [loc] = await sql`SELECT * FROM locations WHERE slug = ${slug}`;
  if (!loc) [loc] = await sql`SELECT * FROM locations WHERE slug = 'default'`;
  if (!loc) [loc] = await sql`SELECT * FROM locations ORDER BY id LIMIT 1`;
  // Live kiosks only list restaurants where the ordering agent passed its checkout test.
  if (loc && isLive() && Array.isArray(loc.restaurants)) {
    const ready = new Set((await sql`SELECT idx FROM restaurants WHERE agent_ready`).map(r => r.idx));
    loc = { ...loc, restaurants: loc.restaurants.filter(x => ready.has(x.r)) };
  }
  res.status(200).json({
    server_now: Date.now(),
    payments: paymentsStatus(),
    pricing: { entree_markup: markup(), service_pct: servicePct() },
    menus_version: menusVersion(await publishedMenus()),
    location: loc && {
      id: loc.id, slug: loc.slug, name: loc.name, brand: loc.brand, address: loc.address,
      timezone: loc.timezone, cutoff_min: loc.cutoff_min, lat: loc.lat, lon: loc.lon, fulfillment: loc.fulfillment || 'drops', restaurants: loc.restaurants, active: loc.active,
      updated_at: loc.updated_at,
    },
  });
}
