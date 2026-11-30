// Local analytics dashboard for the ordering board.
// Run from the project folder:  npm run dashboard   ->  http://localhost:4100
// Reads DATABASE_URL from .env (never committed). Listens on 127.0.0.1 only.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { neon } from '@neondatabase/serverless';

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL missing. Put it in .env and run: npm run dashboard');
  process.exit(1);
}
const sql = neon(process.env.DATABASE_URL);
const PORT = Number(process.env.PORT) || 4100;
const RANGES = { today: null, '7d': '7 days', '30d': '30 days', all: '100 years' };
const MODE_SETS = { real: ['kiosk', 'phone'], kiosk: ['kiosk'], phone: ['phone'], demo: ['demo'], all: ['kiosk', 'phone', 'demo'] };

async function summary(q) {
  const tz = /^[A-Za-z_\/+-]{1,40}$/.test(q.get('tz') || '') ? q.get('tz') : 'UTC';
  const range = RANGES.hasOwnProperty(q.get('range')) ? q.get('range') : 'today';
  const modes = MODE_SETS[q.get('modes')] || MODE_SETS.real;
  const view = (q.get('view') || 'home').slice(0, 40);
  const [{ since }] = range === 'today'
    ? await sql`SELECT (date_trunc('day', now() AT TIME ZONE ${tz}) AT TIME ZONE ${tz}) AS since`
    : await sql`SELECT now() - ${RANGES[range]}::interval AS since`;

  const [kpi, funnel, ordersByHour, tapsByHour, byRestaurant, targets, views, heat, recentOrders, feed, devices] = await Promise.all([
    sql`WITH s AS (
          SELECT session_id, min(ts) AS a, max(ts) AS b FROM events
          WHERE ts >= ${since} AND mode = ANY(${modes}) AND session_id IS NOT NULL GROUP BY session_id)
        SELECT
          (SELECT count(*)::int FROM orders WHERE ts >= ${since} AND mode = ANY(${modes})) AS orders,
          (SELECT coalesce(sum(total),0)::float FROM orders WHERE ts >= ${since} AND mode = ANY(${modes})) AS revenue,
          (SELECT coalesce(sum(item_count),0)::int FROM orders WHERE ts >= ${since} AND mode = ANY(${modes})) AS items,
          (SELECT count(*)::int FROM s) AS sessions,
          (SELECT coalesce(round(avg(extract(epoch FROM b - a)))::int,0) FROM s WHERE b > a) AS avg_session_s,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'tap') AS taps,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'session_start' AND target = 'attract_tap') AS wakeups,
          (SELECT count(*)::int FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'abandoned') AS abandoned,
          (SELECT max(ts) FROM events WHERE mode = ANY(${modes})) AS last_seen`,
    sql`SELECT
          count(DISTINCT session_id)::int AS sessions,
          count(DISTINCT session_id) FILTER (WHERE kind = 'view' AND view IN ('menu','customize'))::int AS menu,
          count(DISTINCT session_id) FILTER (WHERE kind = 'add_to_cart')::int AS cart,
          count(DISTINCT session_id) FILTER (WHERE kind = 'view' AND view = 'checkout')::int AS checkout,
          (SELECT count(DISTINCT coalesce(session_id, order_code))::int FROM orders WHERE ts >= ${since} AND mode = ANY(${modes})) AS ordered
        FROM events WHERE ts >= ${since} AND mode = ANY(${modes}) AND session_id IS NOT NULL`,
    sql`SELECT extract(hour FROM ts AT TIME ZONE ${tz})::int AS h, count(*)::int AS n FROM orders
        WHERE ts >= ${since} AND mode = ANY(${modes}) GROUP BY 1 ORDER BY 1`,
    sql`SELECT extract(hour FROM ts AT TIME ZONE ${tz})::int AS h, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'tap' GROUP BY 1 ORDER BY 1`,
    sql`SELECT restaurant_name AS name, count(*)::int AS orders, sum(total)::float AS revenue FROM orders
        WHERE ts >= ${since} AND mode = ANY(${modes}) GROUP BY 1 ORDER BY 2 DESC`,
    sql`SELECT target, view, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'tap' AND target IS NOT NULL
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 15`,
    sql`SELECT view, count(*)::int AS n FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'tap' GROUP BY 1 ORDER BY 2 DESC`,
    sql`SELECT x, y FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) AND kind = 'tap' AND view = ${view}
          AND x BETWEEN 0 AND 1 AND y BETWEEN 0 AND 1
        ORDER BY ts DESC LIMIT 5000`,
    sql`SELECT ts, order_code, channel, mode, restaurant_name, delivery, drop_at, item_count, total, items, instructions
        FROM orders WHERE ts >= ${since} AND mode = ANY(${modes}) ORDER BY ts DESC LIMIT 50`,
    sql`SELECT ts, mode, kind, view, target, device_id FROM events
        WHERE mode = ANY(${modes}) AND kind <> 'tap' ORDER BY ts DESC LIMIT 30`,
    sql`SELECT device_id, mode, max(ts) AS last_seen, count(*)::int AS events FROM events
        WHERE ts >= ${since} AND mode = ANY(${modes}) GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 20`,
  ]);
  return { since, range, tz, view, kpi: kpi[0], funnel: funnel[0], ordersByHour, tapsByHour, byRestaurant, targets, views, heat, recentOrders, feed, devices };
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/api/summary') {
      const data = await summary(url.searchParams);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(data));
    }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(await readFile(new URL('./index.html', import.meta.url)));
    }
    res.writeHead(404).end('not found');
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: e.message }));
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Ordering board dashboard: http://localhost:${PORT}`));
