// Built-in menu reader (the menu workflow when no external MENU_WEBHOOK_URL is configured).
// Builds a restaurant's menu from its OWN ordering site and company website, reading public pages the way a
// customer's browser shows them:
//   1. opens the ordering page in Chrome (local, headless), scrolls it fully, and reads every orderable item:
//      category, name, price, description, photo, sold-out state;
//   2. reads the company website's menu page (plain HTML) to fill in missing descriptions;
//   3. skips catering / bulk categories, which a lobby kiosk shouldn't sell.
// It never signs in, never adds anything to a bag and never submits anything. Item options are not read in
// this version (the restaurant's defaults apply). Every page it opens is reported as a step for the audit.
// Runs where Chrome is installed (the local dashboard), not on Vercel.
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { politeWait, noteResponse, noteBlocked, oneAtATime, RateLimited } from './_polite.js';

const CHROME = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(p => existsSync(p));
const SKIP_CATEGORY = /cater|shareable|tray|lunch bags?|6-?pack|party|bulk|family meal|gift card|merch/i;
const norm = t => String(t || '').toLowerCase().replace(/^\s*\d+\.\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const slug = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

const DRINK = /\b(drinks?|beverages?|soda|pop|juice|coffee|tea|lemonade|energy|water|lassi|smoothie|cola|sprite)\b/i;
const DESSERT = /\b(desserts?|cookies?|brownies?|sweets?|cake|ice cream|bar)\b/i;
const SIDE = /\b(sides?|side of|chips|fries|combos?|bread|naan|rice|soup|extras?|add[- ]ons?|sauces?|trio)\b/i;
// The item's own name decides first; a mixed category ("Chips, Drinks & Combos") only decides when the name doesn't.
function kindOf(category, name) {
  for (const t of [name, category]) {
    const hits = [DRINK.test(t) && 'drink', DESSERT.test(t) && 'dessert', SIDE.test(t) && 'side'].filter(Boolean);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return t === name ? hits[0] : 'side';
  }
  return 'entree';
}
// Party bundles and catering items hidden inside ordinary categories.
const BULK_ITEM = t => /\b(bundle|catering|platter|tray|party pack)\b/i.test(t.name) || /\b(feeds|serves) (up to )?\d{2,}/i.test(t.desc);

// Runs inside the page: finds price-anchored item cards and the category heading above each.
function extractInPage() {
  const PRICE = /^(\$\s?\d{1,3}(\.\d{2})?|\d{1,3}\.\d{2})\s*\+?$/;
  const visible = e => !!(e.offsetParent || e.getClientRects().length);
  const priceEls = [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && PRICE.test(e.textContent.trim()) && visible(e));
  const countPrices = el => priceEls.filter(p => el.contains(p)).length;
  const cards = new Map();
  for (const p of priceEls) {
    let card = p;
    while (card.parentElement && card.parentElement !== document.body && countPrices(card.parentElement) === 1) card = card.parentElement;
    if (!cards.has(card)) cards.set(card, p);
  }
  const HEAD = 'h1,h2,h3,h4,[role=heading],[class*=category-name],[class*=category-title],[class*=section-title],[class*=category-header]';
  const heads = [...document.querySelectorAll(HEAD)].filter(h => visible(h) && h.textContent.trim().length > 1 && h.textContent.trim().length < 60 && ![...cards.keys()].some(c => c.contains(h)));
  const all = [...heads.map(h => ({ h })), ...[...cards].map(([c, p]) => ({ c, p }))]
    .sort((a, b) => ((a.h || a.c).compareDocumentPosition(b.h || b.c) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  let category = 'Menu';
  const items = [];
  for (const x of all) {
    if (x.h) { category = x.h.textContent.replace(/\s+/g, ' ').trim(); continue; }
    const c = x.c, priceText = x.p.textContent.trim();
    const nameEl = c.querySelector('[class*=name],[class*=title],h1,h2,h3,h4,h5,strong,b');
    const lines = c.innerText.split('\n').map(s => s.trim()).filter(Boolean);
    const name = (nameEl && nameEl.textContent.trim()) || lines.find(l => !PRICE.test(l) && l.length < 80) || '';
    const descEl = c.querySelector('[class*=desc]');
    const desc = (descEl ? descEl.innerText : lines.filter(l => l !== name && !PRICE.test(l) && !/^(order|add|\+)$/i.test(l)).sort((a, b) => b.length - a.length)[0] || '').trim();
    const img = [...c.querySelectorAll('img')].map(i => i.currentSrc || i.src).find(s => /^https:\/\//.test(s)) || null;
    const soldOut = /sold out|unavailable|not available/i.test(c.innerText);
    if (name) items.push({ category, name, price: Number(priceText.replace(/[^0-9.]/g, '')), desc, img, soldOut });
  }
  return { title: document.title, items };
}

async function websiteDescriptions(website, step) {
  if (!website) return new Map();
  const out = new Map();
  const base = website.replace(/\/$/, '');
  for (const url of [base + '/menu/', base + '/menu', base]) {
    try {
      await politeWait(url);
      const r = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (menu reader)' } });
      noteResponse(url, r.status, r.headers.get('retry-after'));
      step({ action: 'fetch', url, target: 'Company website menu', result: r.ok ? 'ok' : 'error', detail: { status: r.status } });
      if (!r.ok) continue;
      const html = (await r.text()).replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ');
      const lines = html.replace(/<[^>]+>/g, '\n').replace(/&amp;/g, '&').replace(/&#8217;|&rsquo;/g, '’').replace(/&#039;|&#39;/g, "'").replace(/&quot;/g, '"')
        .split('\n').map(s => s.replace(/\s+/g, ' ').trim()).filter(Boolean);
      lines.forEach((l, i) => { if (l.length < 80 && lines[i + 1] && lines[i + 1].length > 20 && !out.has(norm(l))) out.set(norm(l), lines[i + 1].slice(0, 300)); });
      if (out.size > 5) break;
    } catch (e) {
      step({ action: 'fetch', url, target: 'Company website menu', result: 'error', detail: { error: e.message } });
    }
  }
  return out;
}

export const readMenu = args => oneAtATime(() => readMenuNow(args));

async function readMenuNow({ orderingUrl, website }) {
  const steps = [];
  const step = s => steps.push({ seq: steps.length + 1, ts: new Date().toISOString(), result: 'ok', ...s });
  if (!CHROME) throw new Error('Chrome is not installed on this computer (set CHROME_PATH)');
  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--disable-extensions'] });
  let page, data;
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1800 });
    step({ action: 'navigate', url: orderingUrl, target: 'Ordering page' });
    await politeWait(orderingUrl);
    const resp = await page.goto(orderingUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    noteResponse(orderingUrl, resp?.status(), resp?.headers()['retry-after']);
    if (resp && (resp.status() === 429 || resp.status() === 503)) throw new RateLimited(`The site is rate limiting us (HTTP ${resp.status()}); it will be left alone for a while`);
    // A bot check means the site doesn't want automated visitors: stop, don't retry around it.
    if (await page.evaluate(() => /performing security verification|verify you are (not a bot|human)|checking your browser|captcha/i.test(document.body.innerText.slice(0, 2000)))) {
      noteBlocked(orderingUrl);
      throw new Error('The site shows a bot check, so automated reading isn’t allowed there. Add this menu another way');
    }
    // Scroll to the bottom so lazily rendered categories load.
    for (let i = 0, last = 0; i < 40; i++) {
      const h = await page.evaluate(() => { window.scrollBy(0, 1600); return document.body.scrollHeight; });
      await new Promise(r => setTimeout(r, 350));
      if (h === last && i > 3) break; last = h;
    }
    step({ action: 'wait', target: 'Scrolled the full menu' });
    data = await page.evaluate(extractInPage);
    step({ action: 'extract_menu', url: page.url(), target: 'Items read from the ordering page', detail: { items: data.items.length } });
    // A landing page that only links onward ("Order online" -> the real ordering page): follow one such link.
    if (data.items.length < 3) {
      const next = await page.evaluate(() => {
        const here = location.href.replace(/[#?].*$/, '').replace(/\/$/, '');
        const c = [...document.querySelectorAll('a[href]')].map(a => ({ href: a.href, t: (a.innerText + ' ' + (a.getAttribute('aria-label') || '')).toLowerCase() }))
          .filter(a => /^https:/.test(a.href) && a.href.replace(/[#?].*$/, '').replace(/\/$/, '') !== here && /order|pick ?up|menu/.test(a.t + ' ' + a.href.toLowerCase())
                    && !/cater|gift|ubereats|doordash|grubhub|postmates|seamless|order\.online/.test(a.href.toLowerCase() + ' ' + a.t));
        c.sort((a, b) => (/order/.test(b.t) - /order/.test(a.t)) || (/order/.test(b.href) - /order/.test(a.href)));
        return c[0]?.href || null;
      });
      if (next) {
        step({ action: 'navigate', url: next, target: 'Followed the page’s ordering link' });
        await politeWait(next);
        const r2 = await page.goto(next, { waitUntil: 'networkidle2', timeout: 60000 });
        noteResponse(next, r2?.status(), r2?.headers()['retry-after']);
        for (let i = 0; i < 25; i++) { await page.evaluate(() => window.scrollBy(0, 1600)); await new Promise(r => setTimeout(r, 300)); }
        const d2 = await page.evaluate(extractInPage);
        step({ action: 'extract_menu', url: page.url(), target: 'Items read from the linked ordering page', detail: { items: d2.items.length } });
        if (d2.items.length > data.items.length) data = d2;
      }
    }
    // Many ordering widgets (Popmenu, Toast, ...) load the menu inside an embedded frame.
    if (data.items.length < 3) {
      for (const f of page.frames().filter(f => f !== page.mainFrame() && /^https:/.test(f.url()))) {
        const d = await f.evaluate(extractInPage).catch(() => null);
        step({ action: 'extract_menu', url: f.url(), target: 'Items read from an embedded ordering frame', detail: { items: d?.items.length ?? 0 } });
        if (d && d.items.length > data.items.length) data = d;
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }
  if (!data.items.length) throw new Error('No priced items found on the ordering page');

  const site = await websiteDescriptions(website, step);
  const categories = new Map(), seen = new Set(), skipped = new Set(), ids = new Set();
  let enriched = 0;
  for (const it of data.items) {
    if (SKIP_CATEGORY.test(it.category)) { skipped.add(it.category); continue; }
    if (BULK_ITEM(it)) { skipped.add(it.category + ' → ' + it.name); continue; }
    if (!(it.price > 0) || it.price > 500) continue;
    const key = norm(it.name) + '|' + it.price;
    if (seen.has(key)) continue; // the same item listed in several categories
    seen.add(key);
    let description = it.desc.replace(/\r/g, '').replace(/\n{2,}/g, ' ').replace(/\s+/g, ' ').trim();
    if (!description && site.has(norm(it.name))) { description = site.get(norm(it.name)); enriched++; }
    let id = slug(it.name) || createHash('sha1').update(it.name).digest('hex').slice(0, 10);
    while (ids.has(id)) id += '-2';
    ids.add(id);
    const cat = /^(featured items|all items)$/i.test(it.category.trim()) ? 'Popular' : it.category; // names the kiosk reserves
    if (!categories.has(cat)) categories.set(cat, []);
    categories.get(cat).push({
      id, name: it.name.slice(0, 120), description: description.slice(0, 300), base_price: Math.round(it.price * 100) / 100,
      kind: kindOf(it.category, it.name), available: !it.soldOut, image_url: it.img, modifier_groups: [],
    });
  }
  if (skipped.size) step({ action: 'other', target: 'Skipped catering / bulk categories', detail: { categories: [...skipped] } });
  if (site.size) step({ action: 'other', target: 'Matched company website descriptions', detail: { website_items: site.size, descriptions_filled: enriched } });
  const menu = {
    currency: 'USD',
    restaurant: { description: data.title || undefined },
    categories: [...categories].slice(0, 40).map(([name, items]) => ({ name: name.slice(0, 60), items })),
  };
  return { status: 'ok', menu, steps, notes: ['Item options (e.g. bread choice) are not read yet; the restaurant’s defaults apply.'] };
}
