// Dry-run checkout test for one or more ordering URLs (never pays, never places an order).
//   node --env-file=.env scripts/checkout-test.mjs <url> [url...]
import { testCheckout } from '../api/_menureader.js';
for (const u of process.argv.slice(2)) {
  const r = await testCheckout({ orderingUrl: u });
  console.log(JSON.stringify({ url: u, ok: r.ok, code: r.code, reason: r.reason, platform: r.platform, secs: r.secs, path: r.steps.map(s => s.target).slice(-8) }));
}
process.exit(0);
