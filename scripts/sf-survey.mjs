// Estimates how many San Francisco restaurants the ordering agent could order from automatically.
//   1. every restaurant / fast food / cafe in San Francisco on OpenStreetMap (and how many list a website),
//   2. a random sample of those websites is checked for online ordering on the restaurant's own site,
//   3. a random sample of those ordering sites gets the dry-run checkout test (never pays, never orders).
// Writes one JSON line per result to the output file, then a summary.
//   node --env-file=.env scripts/sf-survey.mjs <out.jsonl> [websiteSample=150] [checkoutSample=40]
import { appendFileSync, writeFileSync } from 'node:fs';
import { findOrdering } from '../api/_discover.js';
import { testCheckout } from '../api/_menureader.js';

const [out, nSites = '150', nTests = '40'] = process.argv.slice(2);
writeFileSync(out, '');
const log = o => appendFileSync(out, JSON.stringify(o) + '\n');
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };

const q = '[out:json][timeout:90];area["name"="San Francisco"]["admin_level"="8"]->.sf;nwr["amenity"~"^(restaurant|fast_food|cafe)$"](area.sf);out center tags;';
let data = null;
for (const host of ['https://overpass-api.de', 'https://overpass.private.coffee', 'https://overpass.kumi.systems']) {
  try {
    const r = await fetch(host + '/api/interpreter', { method: 'POST', body: 'data=' + encodeURIComponent(q), signal: AbortSignal.timeout(120000),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'orderingboard-survey/1.0' } });
    if (r.ok) { data = await r.json(); break; }
  } catch {}
}
if (!data) throw new Error('OpenStreetMap search failed');
const all = data.elements.filter(e => e.tags?.name);
const byType = {}; all.forEach(e => { byType[e.tags.amenity] = (byType[e.tags.amenity] || 0) + 1; });
const withSite = all.map(e => ({ name: e.tags.name, amenity: e.tags.amenity, website: e.tags.website || e.tags['contact:website'] })).filter(x => x.website);
// Chains share one website: count each website once for sampling.
const seen = new Set(), sites = withSite.filter(x => { const k = x.website.replace(/^https?:\/\/(www\.)?/, '').replace(/\/.*$/, ''); if (seen.has(k)) return false; seen.add(k); return true; });
log({ stage: 'osm', total: all.length, by_type: byType, with_website: withSite.length, distinct_websites: sites.length });

const sample = shuffle(sites).slice(0, +nSites);
const audit = async () => {};
const found = [];
let i = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (i < sample.length) {
    const c = sample[i++];
    const r = await findOrdering(c, audit).catch(e => ({ status: 'error', note: e.message }));
    log({ stage: 'site', name: c.name, website: c.website, status: r.status, platform: r.platform || null, ordering_url: r.ordering_url || null, note: r.note || null });
    if (r.status === 'found') found.push({ ...c, ...r });
  }
}));

for (const c of shuffle(found).slice(0, +nTests)) {
  const r = await testCheckout({ orderingUrl: c.ordering_url }).catch(e => ({ ok: false, code: 'error', reason: e.message }));
  log({ stage: 'checkout', name: c.name, ordering_url: c.ordering_url, ok: r.ok, code: r.code, reason: r.reason, platform: r.platform || c.platform, secs: r.secs });
}
log({ stage: 'done' });
process.exit(0);
