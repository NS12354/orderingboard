// Built-in menu reader (the menu workflow when no external MENU_WEBHOOK_URL is configured).
// Builds a restaurant's menu from its OWN ordering site and company website, reading public pages the way a
// customer's browser shows them:
//   1. opens the ordering page in Chrome (local, headless), scrolls it fully, and reads every orderable item:
//      category, name, price, description, photo, sold-out state;
//   2. opens each item and reads its option groups (required minimum, maximum, choices, extra prices,
//      sold-out choices). If the site only shows options inside an order, it starts a takeout/ASAP order first;
//   3. reads the company website's menu page (plain HTML) to fill in missing descriptions;
//   4. skips catering / bulk categories, which a lobby kiosk shouldn't sell.
// It never signs in, never adds anything to a bag and never submits anything. Every page it opens is reported
// as a step for the audit. Runs where Chrome is installed (the local dashboard), not on Vercel.
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { politeWait, noteResponse, noteBlocked, oneAtATime, RateLimited } from './_polite.js';

const CHROME = process.env.CHROME_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium']
  .find(p => existsSync(p));
const SKIP_CATEGORY = /cater|shareable|tray|lunch bags?|6-?pack|party|bulk|family meal|gift card|merch/i;
const OPTION_GAP_MS = Number(process.env.MENU_OPTION_GAP_MS) || 900; // pause between opening items
const norm = t => String(t || '').toLowerCase().replace(/^\s*\d+\.\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();
const slug = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
const sleep = ms => new Promise(r => setTimeout(r, ms));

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
// Each card gets a data-lobby-card number so the reader can open it again to read its options.
function extractInPage() {
  const PRICE = /^(\$\s?\d{1,3}(\.\d{2})?|\d{1,3}\.\d{2})\s*(\+|[-–]\s*\$?\s?\d{1,3}(\.\d{2})?)?$/;
  const visible = e => !!(e.offsetParent || e.getClientRects().length);
  const priceEls = [...document.querySelectorAll('body *')].filter(e => e.children.length === 0 && PRICE.test(e.textContent.trim()) && visible(e)
    && !e.closest('[role=dialog],[aria-modal=true]'));
  const priceCount = new Map(); // how many prices each ancestor contains (one pass, fast on big pages)
  for (const p of priceEls) for (let a = p.parentElement; a && a !== document.body; a = a.parentElement) priceCount.set(a, (priceCount.get(a) || 0) + 1);
  const cards = new Map();
  for (const p of priceEls) {
    let card = p;
    while (card.parentElement && card.parentElement !== document.body && priceCount.get(card.parentElement) === 1) card = card.parentElement;
    if (!cards.has(card)) cards.set(card, p);
  }
  document.querySelectorAll('[data-lobby-c]').forEach(e => e.removeAttribute('data-lobby-c'));
  for (const c of cards.keys()) c.setAttribute('data-lobby-c', '1');
  // Text elements and their visual weight: names are the most prominent text on a card, headings are bigger still.
  const BADGE = /^(new|popular|high protein|best ?seller|limited( time)?|seasonal|spicy|vegan|vegetarian|veggie|gf|gluten[- ]free|featured|favorite|chef'?s (pick|special)|hot|sold out|\d+% off)$/i;
  const fs = e => parseFloat(getComputedStyle(e).fontSize) || 0, fw = e => parseInt(getComputedStyle(e).fontWeight, 10) || 400;
  const textLeaves = root => [...root.querySelectorAll('*')].filter(e => visible(e) && [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim()));
  const nameOf = c => {
    const cands = textLeaves(c).map(e => ({ e, t: e.textContent.replace(/\s+/g, ' ').trim() }))
      .filter(x => x.t.length >= 2 && x.t.length <= 80 && !PRICE.test(x.t) && !BADGE.test(x.t) && !/^[\d.,\s]+(g|cal|kcal|oz|mg)?$/i.test(x.t) && !/^(order|add|add to (cart|bag|order)|\+|customize|view)$/i.test(x.t));
    cands.sort((a, b) => fs(b.e) - fs(a.e) || fw(b.e) - fw(a.e));
    return cands[0] ? cands[0] : null;
  };
  const named = [...cards.keys()].map(c => nameOf(c)).filter(Boolean);
  const nameSizes = named.map(n => fs(n.e)).sort((a, b) => a - b);
  const medName = nameSizes[Math.floor(nameSizes.length / 2)] || 16;
  const inCard = e => !!e.closest('[data-lobby-c]');
  const inNav = e => !!e.closest('nav,header,footer,[role=navigation],[role=tablist],[role=menubar],[class*=nav],[class*=sidebar],[class*=tabs]');
  const HEAD = 'h1,h2,h3,h4,[role=heading],[class*=category-name],[class*=category-title],[class*=section-title],[class*=category-header]';
  const headSet = new Set([...document.querySelectorAll(HEAD)].filter(h => visible(h) && !inNav(h)));
  // Section titles styled without heading tags: text clearly bigger than item names, outside cards and navigation.
  for (const e of textLeaves(document.body)) if (!inCard(e) && e.textContent.length < 60 && fs(e) >= Math.max(18, medName * 1.25) && !inNav(e)) headSet.add(e);
  const heads = [...headSet].filter(h => { const t = h.textContent.trim(); return t.length > 1 && t.length < 60 && !PRICE.test(t) && !inCard(h) && !h.querySelector('h1,h2,h3,h4,[role=heading]'); });
  const all = [...heads.map(h => ({ h })), ...[...cards].map(([c, p]) => ({ c, p }))]
    .sort((a, b) => ((a.h || a.c).compareDocumentPosition(b.h || b.c) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  let category = 'Menu', n = 0;
  const items = [];
  for (const x of all) {
    if (x.h) { category = x.h.textContent.replace(/\s+/g, ' ').trim(); continue; }
    const c = x.c, priceText = x.p.textContent.trim();
    const nm = nameOf(c);
    const name = nm ? nm.t : '';
    const descEl = c.querySelector('[class*=desc]');
    const longest = textLeaves(c).map(e => e.textContent.replace(/\s+/g, ' ').trim()).filter(t => t !== name && !PRICE.test(t) && !BADGE.test(t) && t.length > 20).sort((a, b) => b.length - a.length)[0] || '';
    const desc = (descEl ? descEl.innerText : longest).trim();
    const okImg = s => /^https:\/\//.test(s || '') && !/generic|placeholder|default[-_.]|no[-_]?image|blank|spacer|logo|icon/i.test(s);
    let img = [...c.querySelectorAll('img')].map(i => i.currentSrc || i.src).find(okImg) || null;
    if (!img) { // some sites (e.g. Square) set dish photos as CSS background images
      for (const e of [c, ...c.querySelectorAll('*')]) { const m = getComputedStyle(e).backgroundImage.match(/url\(["']?(https:[^"')]+)/); if (m && okImg(m[1])) { img = m[1]; break; } }
    }
    const soldOut = /sold out|unavailable|not available/i.test(c.innerText);
    const low = Number((priceText.match(/\d{1,3}(\.\d{1,2})?/) || ['0'])[0]); // a range ("$16.50 - $21.00") starts at its lowest price
    if (name) { c.setAttribute('data-lobby-card', String(n)); items.push({ card: n++, category, name, price: low, desc, img, soldOut }); }
  }
  // The restaurant's street address: structured data first, then a street-address pattern in the page text.
  let address = null;
  for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const walk = o => { if (!o || typeof o !== 'object' || address) return; const a = o.address; if (a && a.streetAddress) address = [a.streetAddress, a.addressLocality, [a.addressRegion, a.postalCode].filter(Boolean).join(' ')].filter(Boolean).join(', '); Object.values(o).forEach(walk); };
      walk(JSON.parse(sc.textContent));
    } catch (e) {}
  }
  if (!address) {
    // Open panels (store info) first, then the start and end of the page, where addresses usually are.
    const panels = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].filter(visible).map(d => d.innerText).join(' ');
    const body = document.body.innerText;
    const text = (panels + ' ' + body.slice(0, 20000) + ' ' + body.slice(-8000)).replace(/\s*\n\s*/g, ' ');
    const m = text.match(/\b\d{2,5}\s+(?:[A-Z0-9][\w.'-]*\s){0,5}(?:St|Street|Ave|Avenue|Way|Blvd|Boulevard|Rd|Road|Dr|Drive|Ln|Lane|Pl|Place|Ct|Court|Pkwy|Parkway|Ter|Terrace|Plaza|Sq|Square)\b\.?(?:\s*(?:#|Suite|Ste\.?|Unit)\s*\w+)?,?\s*[A-Z][A-Za-z .]+,?\s*[A-Z]{2},?\s*\d{5}\b/);
    if (m) address = m[0].replace(/\s+,/g, ',').trim();
  }
  // Runs inside the page: the restaurant's logo (and its own featured image) for when no dish photos exist.
  function brandImagesInPage() {
    const abs = u => { try { const x = new URL(u, location.href); return x.protocol === 'https:' ? x.href : null; } catch { return null; } };
    const vis = e => e.getClientRects().length;
    const PLATFORM = /lavu|menudrive|toast|square|olo\\b|chownow|paytronix|popmenu|bento|wix|clover|spoton|menufy|owner\\.com|powered|gloriafood|grubhub|doordash|ubereats|thanx|ordering/i; // the ordering provider's own logo is not the restaurant's
  const logos = [...document.querySelectorAll('img')].filter(i => vis(i) && !PLATFORM.test(i.src + ' ' + i.alt) && /logo/i.test(i.className + ' ' + i.id + ' ' + i.alt + ' ' + i.src + ' ' + (i.closest('[class*=logo],[id*=logo]') ? 'logo' : '')))
      .map(i => ({ src: abs(i.currentSrc || i.src), area: i.naturalWidth * i.naturalHeight, w: i.naturalWidth })).filter(x => x.src && x.w >= 40).sort((a, b) => b.area - a.area);
    let logo = logos[0]?.src || null;
    if (!logo) for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { const d = JSON.parse(sc.textContent); const l = [d].flat().map(o => o.logo?.url || o.logo).find(x => typeof x === 'string'); if (l) { logo = abs(l); break; } } catch (e) {}
    }
    if (!logo) { const t = document.querySelector('link[rel~="apple-touch-icon"]'); if (t) logo = abs(t.href); }
    const og = document.querySelector('meta[property="og:image"],meta[name="og:image"]')?.content;
    return { logo, ogImage: og ? abs(og) : null };
  }
  return { title: document.title, items, address, ...brandImagesInPage() };
}


// Runs inside the page: reads the option groups of the open item dialog. Returns null if no dialog is open.
function readDialogInPage(itemName, wholePage) {
  const vis = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const dialogs = [...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].filter(vis)
    .filter(d => norm(d.innerText).includes(norm(itemName).slice(0, 18)));
  // Some sites open an item on its own page instead of a panel: then the page's main content is the "dialog".
  const dlg = dialogs.sort((a, b) => a.innerText.length - b.innerText.length)[0]
    || (wholePage && norm(document.body.innerText).includes(norm(itemName).slice(0, 18)) ? (document.querySelector('main') || document.body) : null);
  if (!dlg) return null;
  const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
  const priceOf = t => { const m = String(t).match(/\+\s*\$?\s?(\d{1,3}(?:\.\d{1,2})?)/); return m ? Math.round(Number(m[1]) * 100) / 100 : 0; };
  const groups = [], seen = new Set();
  // A group is a set of checkbox/radio inputs that share a fieldset or option-group container.
  const sets = [...dlg.querySelectorAll('fieldset')].filter(fs => fs.querySelector('input[type=checkbox],input[type=radio]'));
  if (!sets.length) { // no fieldsets: group radio inputs by name
    const byName = new Map();
    for (const i of dlg.querySelectorAll('input[type=checkbox],input[type=radio]')) { const k = i.name || i.closest('[class*=group],[class*=option]')?.className || 'g'; if (!byName.has(k)) byName.set(k, []); byName.get(k).push(i); }
    for (const ins of byName.values()) sets.push({ fake: true, inputs: ins, el: ins[0].closest('[class*=group],[class*=modifier],[class*=option-form]') || ins[0].parentElement.parentElement });
  }
  for (const s of sets) {
    const inputs = s.fake ? s.inputs : [...s.querySelectorAll('input[type=checkbox],input[type=radio]')];
    const box = s.fake ? s.el : (s.closest('[class*=option-form],[class*=option-group],[class*=modifier-group],[class*=modifier],section') || s.parentElement);
    const header = box.querySelector('[class*=name-string],[class*=group-name],[class*=group-title],[class*=modifier-name],h3,h4,h5,legend');
    let name = clean(header ? header.innerText : (s.querySelector && s.querySelector('legend')?.innerText) || '').replace(/^option\s+/i, '').replace(/\d+\s+required.*$/i, '').trim();
    if (!name || name.length > 80) continue;
    const text = clean(box.innerText);
    const reqM = text.match(/(\d+)\s+required/i) || text.match(/(?:choose|select|pick)\s+(\d+)\b(?!\s*(?:or|max))/i);
    const required = !!reqM || /\brequired\b/i.test(box.className) && !/\boptional\b/i.test(box.className);
    const min = reqM ? Number(reqM[1]) : required ? 1 : 0;
    const maxM = text.match(/out of (\d+) maximum/i) || text.match(/up to (\d+)/i) || text.match(/max(?:imum)?\s*(\d+)/i);
    const radios = inputs.every(i => i.type === 'radio');
    const options = inputs.map(i => {
      const lab = (i.labels && i.labels[0]) || i.closest('label') || i.parentElement;
      const valEl = lab.querySelector('[class*=option-value],[class*=option-name],[class*=name]');
      const nm = clean(valEl ? valEl.innerText : (i.value && i.value !== 'on' ? i.value : lab.innerText)).replace(/\+\s*\$?\s?\d+(\.\d{1,2})?/, '').trim();
      return { name: nm, price: priceOf(lab.innerText), available: !i.disabled && !/sold out|unavailable/i.test(lab.innerText), checked: i.checked };
    }).filter(o => o.name && o.name.length <= 80);
    if (!options.length) continue;
    // "Comes with" lists (every option already ticked, no prices) are ingredients to remove, not choices: skip.
    if (options.every(o => o.checked) && options.every(o => !o.price)) continue;
    const key = norm(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const max = radios ? 1 : Math.max(1, Math.min(maxM ? Number(maxM[1]) : options.length, options.length));
    groups.push({ name, min: Math.min(min, max), max, options: options.map(({ checked, ...o }) => o) });
  }
  return { groups };
}

async function closeDialog(page) {
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('[role=dialog] button,[aria-modal=true] button')].find(x => /close|back|cancel/i.test((x.getAttribute('aria-label') || '') + ' ' + x.innerText) && x.getClientRects().length);
    if (b) b.click();
  }).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await sleep(350);
}

// Some ordering sites only show options after an order is started (takeout / pickup, ASAP).
// This is an ordinary customer step that creates an empty, unsubmitted bag; nothing is ever added to it.
async function startTakeoutOrder(page, step) {
  const click = re => page.evaluate(src => {
    const r = new RegExp(src, 'i');
    const el = [...document.querySelectorAll('button,[role=button],label,a,[role=radio],[role=tab]')]
      .find(e => e.getClientRects().length && r.test((e.innerText || e.getAttribute('aria-label') || '').trim()));
    if (el) { el.click(); return (el.innerText || '').trim().slice(0, 40); }
    return null;
  }, re);
  const a = await click('^(start (your )?order|order now|begin order|start)$'); await sleep(1200);
  const b = await click('^(take ?out|pick ?up|carry ?out)$');
  const c = await click('^(asap|as soon as possible|now)$'); await sleep(400);
  const d = (await click('^start your order!?$')) || (await click('^(continue|confirm|save|done|start ordering)$')); await sleep(3000);
  await page.keyboard.press('Escape').catch(() => {});
  await page.mouse.click(5, 900).catch(() => {});
  await sleep(500);
  step({ action: 'click', target: 'Started a takeout/ASAP order to see item options (nothing added to the bag)', detail: { clicked: [a, b, c, d].filter(Boolean) } });
}

// Opens each item and reads its options. Returns Map(card number -> groups).
async function readAllOptions(page, cards, step, onProgress) {
  const out = new Map();
  const openCard = async n => {
    let handle = await page.$(`[data-lobby-card="${n}"]`);
    if (!handle) { await page.evaluate(extractInPage).catch(() => {}); handle = await page.$(`[data-lobby-card="${n}"]`); } // page re-rendered: tag again
    if (!handle) return false;
    await handle.evaluate(e => e.scrollIntoView({ block: 'center' }));
    // Prefer the item name / image (opens details); fall back to the card's own button.
    const target = (await handle.$('[class*=name][role=button],[class*=name],img,[class*=title]')) || (await handle.$('button')) || handle;
    await target.click().catch(async () => { await handle.evaluate(e => (e.querySelector('[class*=name],button') || e).click()); });
    return true;
  };
  // Waits for the item's panel (or item page), then for its options to render (they often load a moment later).
  const tryRead = async (it, wholePage = false) => {
    let last = null;
    for (let t = 0; t < 24; t++) {
      const r = await page.evaluate(readDialogInPage, it.name, wholePage).catch(() => null);
      if (r && r.groups.length) { await sleep(300); return (await page.evaluate(readDialogInPage, it.name, wholePage).catch(() => null)) || r; }
      if (r) last = r;
      if (last && t >= 14) return last; // panel open but this item really has no options
      await sleep(250);
    }
    return last;
  };
  let started = false, misses = 0, done = 0, emptyRun = 0;
  const menuUrl = page.url();
  for (const it of cards) {
    await sleep(OPTION_GAP_MS);
    if (page.url() !== menuUrl) { // came back from an item page: reload the menu
      await politeWait(menuUrl);
      await page.goto(menuUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
      for (let i = 0; i < 25; i++) { await page.evaluate(() => window.scrollBy(0, 1600)); await sleep(200); }
    }
    if (!(await openCard(it.card))) { misses++; continue; }
    await sleep(600);
    const onItemPage = page.url() !== menuUrl;
    if (onItemPage) await page.waitForNetworkIdle({ idleTime: 500, timeout: 15000 }).catch(() => {});
    let r = await tryRead(it, onItemPage);
    if (!r && !started) {
      await closeDialog(page);
      await startTakeoutOrder(page, step);
      started = true;
      await openCard(it.card);
      r = await tryRead(it);
    }
    if (r) { out.set(it.card, r.groups); misses = 0; emptyRun = r.groups.length ? 0 : emptyRun + 1; } else misses++;
    if (onItemPage) await page.goBack({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    else await closeDialog(page);
    done++;
    if (onProgress && done % 10 === 0) onProgress(done, cards.length);
    if (misses >= 8 && out.size === 0) break; // this site's items don't open an options view
    // Items open but none has option groups (e.g. an ingredient builder): stop instead of loading every item page.
    if (emptyRun >= 6 && ![...out.values()].some(g => g.length)) { step({ action: 'other', target: 'This site has no option groups to read; items use the standard recipe' }); break; }
  }
  step({ action: 'extract_menu', url: page.url(), target: 'Item options read', detail: { items_opened: done, with_options: [...out.values()].filter(g => g.length).length, unread: cards.length - out.size } });
  return out;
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

// The restaurant's logo from its company website (plain HTML): logo <img>, structured data, or app icon.
async function websiteLogo(website, step) {
  try {
    await politeWait(website);
    const r = await fetch(website, { redirect: 'follow', signal: AbortSignal.timeout(12000), headers: { 'User-Agent': 'Mozilla/5.0 (menu reader)' } });
    noteResponse(website, r.status, r.headers.get('retry-after'));
    if (!r.ok) return null;
    const html = await r.text(), base = r.url || website;
    const abs = u => { try { const x = new URL(u.replace(/&amp;/g, '&'), base); return x.protocol === 'https:' ? x.href : null; } catch { return null; } };
    const img = [...html.matchAll(/<img\b[^>]*>/gi)].map(m => m[0]).find(t => /logo/i.test(t) && !/lavu|menudrive|toast|square|olo\\b|chownow|paytronix|popmenu|bento|wix|clover|spoton|menufy|owner\\.com|powered|gloriafood|grubhub|doordash|ubereats|thanx|ordering/i.test(t));
    const src = img && (img.match(/\s(?:data-src|src)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const ld = (html.match(/"logo"\s*:\s*(?:\{[^}]*"url"\s*:\s*)?"([^"]+)"/i) || [])[1];
    const icon = (html.match(/<link[^>]+rel=["'][^"']*apple-touch-icon[^"']*["'][^>]*href=["']([^"']+)["']/i) || [])[1];
    const logo = [src, ld, icon].map(u => u && abs(u)).find(Boolean) || null;
    step({ action: 'fetch', url: website, target: 'Company website (logo)', result: logo ? 'ok' : 'error', detail: { logo } });
    return logo;
  } catch (e) { return null; }
}

// Which extracted items become kiosk items (catering, bulk, duplicates and unpriced items are dropped).
function selectItems(items, skipped) {
  const seen = new Set(), keep = [];
  for (const it of items) {
    if (SKIP_CATEGORY.test(it.category)) { skipped.add(it.category); continue; }
    if (BULK_ITEM(it)) { skipped.add(it.category + ' → ' + it.name); continue; }
    if (!(it.price > 0) || it.price > 500) continue;
    if (/^(add( to (cart|bag|order))?|order( now)?|view( details)?|menu|cart|bag|checkout|sign in|log in|subtotal|total|tax|tip|delivery fee)$/i.test(it.name.trim())) continue;
    const key = norm(it.name) + '|' + it.price;
    if (seen.has(key)) continue; // the same item listed in several categories
    seen.add(key);
    keep.push(it);
  }
  return keep;
}

export const readMenu = args => oneAtATime(() => readMenuNow(args));

// Stop promptly on restart: kill any open headless Chrome, then exit (a half-read menu is never published).
const active = new Set();
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => {
  for (const b of active) { try { b.process()?.kill('SIGKILL'); } catch {} }
  process.exit(0);
});

async function readMenuNow({ orderingUrl, website, options = true, onProgress, optionLimit = Infinity }) {
  const steps = [];
  const step = s => steps.push({ seq: steps.length + 1, ts: new Date().toISOString(), result: 'ok', ...s });
  if (!CHROME) throw new Error('Chrome is not installed on this computer (set CHROME_PATH)');
  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--disable-extensions'],
                                          handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, protocolTimeout: 180000 });
  active.add(browser);
  let page, data, keep, optionMap = new Map(), inFrame = false;
  const skipped = new Set();
  try {
    page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1800 });
    // Pop-ups (alert/confirm) freeze a page until answered: dismiss them so the reader never hangs.
    page.on('dialog', d => { step({ action: 'other', target: 'Dismissed a pop-up: ' + d.message().slice(0, 100) }); d.dismiss().catch(() => {}); });
    step({ action: 'navigate', url: orderingUrl, target: 'Ordering page' });
    await politeWait(orderingUrl);
    const resp = await page.goto(orderingUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    noteResponse(orderingUrl, resp?.status(), resp?.headers()['retry-after']);
    if (resp && (resp.status() === 429 || resp.status() === 503)) throw new RateLimited(`The site is rate limiting us (HTTP ${resp.status()}); it will be left alone for a while`);
    // A bot check means the site doesn't want automated visitors: stop, don't retry around it.
    // Only a real challenge page counts (many normal sites mention "protected by reCAPTCHA" in their footer).
    if (await page.evaluate(() => { const t = document.body.innerText; return t.length < 4000 && /performing security verification|verify you are (not a bot|human)|checking (if the site connection is secure|your browser)|just a moment\.\.\.|press (&|and) hold/i.test(t) && !/\$\s?\d+\.\d{2}/.test(t); }).catch(() => false)) {
      noteBlocked(orderingUrl);
      throw new Error('The site shows a bot check, so automated reading isn’t allowed there. Add this menu another way');
    }
    // Scroll to the bottom so lazily rendered categories load.
    for (let i = 0, last = 0; i < 40; i++) {
      const h = await page.evaluate(() => { window.scrollBy(0, 1600); return document.body.scrollHeight; });
      await sleep(350);
      if (h === last && i > 3) break; last = h;
    }
    step({ action: 'wait', target: 'Scrolled the full menu' });
    data = await page.evaluate(extractInPage);
    step({ action: 'extract_menu', url: page.url(), target: 'Items read from the ordering page', detail: { items: data.items.length } });
    // A landing page that only links onward ("Order online" -> the real ordering page): follow one such link.
    if (data.items.length < 15) {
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
        for (let i = 0; i < 25; i++) { await page.evaluate(() => window.scrollBy(0, 1600)); await sleep(300); }
        const d2 = await page.evaluate(extractInPage);
        step({ action: 'extract_menu', url: page.url(), target: 'Items read from the linked ordering page', detail: { items: d2.items.length } });
        if (d2.items.length > data.items.length) data = { ...d2, address: d2.address || data.address, logo: d2.logo || data.logo, ogImage: d2.ogImage || data.ogImage };
      }
    }
    // Many ordering widgets (Popmenu, Toast, ...) load the menu inside an embedded frame.
    if (data.items.length < 3) {
      for (const f of page.frames().filter(f => f !== page.mainFrame() && /^https:/.test(f.url()))) {
        const d = await f.evaluate(extractInPage).catch(() => null);
        step({ action: 'extract_menu', url: f.url(), target: 'Items read from an embedded ordering frame', detail: { items: d?.items.length ?? 0 } });
        if (d && d.items.length > data.items.length) { data = d; inFrame = true; }
      }
    }
    if (!data.items.length) throw new Error('No priced items found on the ordering page');
    // No street address visible: open the page's store-info panel ("More info", "Store info") and look again.
    if (!data.address && !inFrame) {
      const opened = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button,[role=button],a')].find(e => e.getClientRects().length && /^(more info|store info|location info|restaurant info|info|about|hours (&|and) (info|location))$/i.test((e.innerText || e.getAttribute('aria-label') || '').trim()));
        if (b) { b.click(); return true; } return false;
      }).catch(() => false);
      if (opened) {
        await sleep(1500);
        const again = await page.evaluate(extractInPage).catch(() => null);
        if (again?.address) { data.address = again.address; step({ action: 'click', target: 'Opened store info to read the address', detail: { address: again.address } }); }
        await closeDialog(page);
        await page.evaluate(extractInPage).catch(() => {}); // re-tag cards
      }
    }
    keep = selectItems(data.items, skipped);
    if (options && !inFrame && keep.length) optionMap = await readAllOptions(page, keep.slice(0, optionLimit), step, onProgress);
  } finally {
    active.delete(browser);
    await browser.close().catch(() => {});
  }

  const site = await websiteDescriptions(website, step);
  // When ordering runs on a provider's site, the company website has the restaurant's real logo.
  const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
  if (website && (!data.logo || hostOf(website) !== hostOf(orderingUrl))) data.logo = (await websiteLogo(website, step)) || data.logo;
  // The same image on many items is a placeholder, not a food photo.
  const counts = new Map(); keep.forEach(it => it.img && counts.set(it.img, (counts.get(it.img) || 0) + 1));
  keep.forEach(it => { if (it.img && counts.get(it.img) >= Math.max(4, keep.length * 0.3)) it.img = null; });
  const categories = new Map(), ids = new Set();
  let enriched = 0, withOptions = 0;
  for (const it of keep) {
    let description = it.desc.replace(/\r/g, '').replace(/\n{2,}/g, ' ').replace(/\s+/g, ' ').trim();
    if (!description && site.has(norm(it.name))) { description = site.get(norm(it.name)); enriched++; }
    let id = slug(it.name) || createHash('sha1').update(it.name).digest('hex').slice(0, 10);
    while (ids.has(id)) id += '-2';
    ids.add(id);
    const groups = (optionMap.get(it.card) || []).slice(0, 15).map(g => ({
      name: (g.name.length > 40 && g.name.includes('(') ? g.name.slice(0, g.name.indexOf('(')).trim() : g.name).slice(0, 60), required: g.min > 0, min_select: g.min, max_select: g.max,
      options: g.options.slice(0, 40).map(o => ({ name: o.name, price: Math.min(o.price, 100), available: o.available })),
    })).filter(g => g.options.some(o => o.available) || !g.required);
    if (groups.length) withOptions++;
    const cat = /^(featured items|all items)$/i.test(it.category.trim()) ? 'Popular' : it.category; // names the kiosk reserves
    if (!categories.has(cat)) categories.set(cat, []);
    categories.get(cat).push({
      id, name: it.name.slice(0, 120), description: description.slice(0, 300), base_price: Math.round(it.price * 100) / 100,
      kind: kindOf(it.category, it.name), available: !it.soldOut, image_url: it.img, modifier_groups: groups,
    });
  }
  if (skipped.size) step({ action: 'other', target: 'Skipped catering / bulk categories', detail: { categories: [...skipped] } });
  if (site.size) step({ action: 'other', target: 'Matched company website descriptions', detail: { website_items: site.size, descriptions_filled: enriched } });
  const unread = keep.length - optionMap.size;
  const noGroups = steps.some(x => /no option groups/.test(x.target || ''));
  const notes = noGroups
    ? [`${keep.length} items. This ordering site has no option groups, so items are ordered as the standard recipe.`]
    : [`Options read for ${optionMap.size} of ${keep.length} items (${withOptions} have choices).`];
  if (!noGroups && unread > 0) notes.push(`${unread} item(s) could not be opened to read options; they are offered without choices.`);
  const menu = {
    currency: 'USD',
    restaurant: { logo_url: data.logo || undefined, image_url: data.ogImage && !/logo/i.test(data.ogImage) ? data.ogImage : undefined },
    categories: [...categories].slice(0, 40).map(([name, items]) => ({ name: name.slice(0, 60), items })),
  };
  // Quality gate: a real menu has a reasonable number of distinct, named, priced items.
  const total = [...categories.values()].reduce((n, c) => n + c.length, 0);
  if (total < 5) throw new Error(`Only ${total} item(s) found, which doesn't look like the full menu. Check that the ordering URL opens the restaurant's full online menu`);
  const names = [...categories.values()].flat().map(i => norm(i.name));
  const dupes = names.length - new Set(names).size;
  if (dupes / names.length > 0.15) throw new Error(`${dupes} items share the same name, so item names weren't read correctly. Menu not published`);
  if (categories.size === 1 && total > 30) step({ action: 'other', target: 'Warning: no category headings found; all items are in one category', result: 'error' });
  const photos = [...categories.values()].flat().filter(i => i.image_url).length;
  step({ action: 'other', target: 'Quality check passed', detail: { items: total, categories: categories.size, with_photos: photos, address: data.address || null } });
  return { status: 'ok', menu, steps, notes, address: data.address || null, stats: { items: keep.length, options_read: optionMap.size, with_options: withOptions } };
}
