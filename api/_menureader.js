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

// What kind of item this is. Only entrées carry the per-entrée service fee; sides, drinks, desserts,
// appetizers and fees/utensils never do. Rules in priority order, using the restaurant's own categories first.
const FEE_ITEM = /utensil|napkin|chopstick|cutlery|\bstraws?\b|bag (charge|fee)|\bbags?\b.*(charge|fee)|packaging|service (fee|charge)|^bags?$|plastic ware/i;
const DRINK_CAT = /drink|beverage|\bbeer\b|\bwine\b|\bsake\b|\bsoda|juice|coffee|\btea\b|latte|lemonade|cocktail|smoothie|shake|lassi|kombucha|\bboba\b/i;
const DRINK_NAME = /\b(drinks?|soda|pop|juice|coffee|espresso|tea|latte|lemonade|water|beer|wine|sake|lager|ale|ipa|cocktail|smoothie|shake|lassi|kombucha|coke|coca[- ]cola|sprite|pepsi|fanta|asahi|corona|heineken|sapporo|kirin|red bull|blue moon|hawaiian sun|ramune|calpico|energy|matcha latte|seltzer|sparkling)\b/i;
// Only unmistakable drink details count (ingredients like "beer-battered" or "red wine vinaigrette" don't).
const DRINK_DESC = /(\d+(\.\d+)?\s?% ?(abv|alc)|\bjunmai\b|\bginjo\b|\bdaiginjo\b|\bnigori\b|\b\d+\s?ml\b)/i;
const DESSERT_CAT = /dessert|sweets|treats|bakery|pastr/i;
const DESSERT_NAME = /\b(cookie|brownie|cake|cheesecake|ice cream|sorbet|gelato|panna cotta|tiramisu|mochi|gulab jamun|kheer|ras malai|pudding|donut|doughnut|churro|cupcake|macaron)s?\b/i;
const SIDE_CAT = /appetizer|\bapps?\b|starter|small plates?|snacks?|\bsides?\b|side of|extras?|add-?ons?|^soups?$|^soups? (&|and) salads?$|\bnaan\b|\bbreads?\b|\bchips\b|condiment|\bsauces?\b|dressings?/i;
const SIDE_NAME = /^(side|extra)\b|^side of|\b(fries|chips|naan|roti|rice|papadum|raita|chutney|pickles?|achar|sauce|dressing|miso soup|edamame)\b/i;
const DISH = /bowl|plate|curry|biryani|\bdon\b|donburi|fish (&|and) chips|chicken|beef|pork|lamb|goat|salmon|tuna|shrimp|prawn|tofu|steak|sandwich|sando|burger|pizza|\bpie\b|wrap|burrito|taco|udon|ramen|noodle|teriyaki|combo|meal|platter/i;
function kindOf(category, name, price = 0, median = 0, desc = '') {
  const c = String(category || ''), n = String(name || ''), d = String(desc || '');
  if (FEE_ITEM.test(c + ' ' + n)) return 'other';
  if (DRINK_CAT.test(c) || (DRINK_NAME.test(n) && !DISH.test(n)) || (DRINK_DESC.test(d) && !DISH.test(n))) return 'drink';
  if (DESSERT_CAT.test(c) || DESSERT_NAME.test(n)) return 'dessert';
  if (SIDE_CAT.test(c)) return 'side';
  if (SIDE_NAME.test(n) && !DISH.test(n)) return 'side';
  if (median && price < Math.max(6, median * 0.4)) return 'side'; // small add-ons hidden in a mixed category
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
  const items = [], notes = {};
  for (const x of all) {
    if (x.h) {
      category = x.h.textContent.replace(/\s+/g, ' ').trim();
      // A short note right under a section heading (e.g. "Please mention level of spice (Mild, Medium or Spicy)").
      const sib = x.h.nextElementSibling || x.h.parentElement?.nextElementSibling;
      const t = sib && !sib.querySelector('[data-lobby-c]') ? sib.innerText.replace(/\s+/g, ' ').trim() : '';
      if (t && t.length < 220) notes[category] = t;
      continue;
    }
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
  // The restaurant's brand: its main color (theme color, its own order/add buttons, header) and its typeface.
  function brandThemeInPage() {
    const rgb = c => { const m = String(c).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/); return m && (m[4] === undefined || +m[4] >= 0.6) ? [+m[1], +m[2], +m[3]] : null; };
    const hex = ([r, g, b]) => '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
    const sat = ([r, g, b]) => { const mx = Math.max(r, g, b), mn = Math.min(r, g, b); return mx ? (mx - mn) / mx : 0; };
    const lum = ([r, g, b]) => (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    const usable = c => c && sat(c) >= 0.25 && lum(c) > 0.08 && lum(c) < 0.85; // not white/black/grey
    const votes = new Map(), vote = (c, w) => { if (usable(c)) { const k = hex(c); votes.set(k, (votes.get(k) || 0) + w); } };
    const meta = document.querySelector('meta[name="theme-color"]')?.content;
    if (meta) { const d = document.createElement('div'); d.style.color = meta; document.body.appendChild(d); vote(rgb(getComputedStyle(d).color), 5); d.remove(); }
    for (const b of [...document.querySelectorAll('button,a,[role=button]')].filter(e => e.getClientRects().length).slice(0, 400)) {
      const t = (b.innerText || '').trim();
      const w = /^(order|add|start|checkout|continue|view|order now|order online|add to (order|cart|bag))/i.test(t) ? 3 : 1;
      vote(rgb(getComputedStyle(b).backgroundColor), w);
    }
    for (const h of document.querySelectorAll('header,nav,[class*=header],[class*=navbar]')) if (h.getClientRects().length) vote(rgb(getComputedStyle(h).backgroundColor), 2);
    for (const h of [...document.querySelectorAll('h1,h2,h3,a')].slice(0, 200)) vote(rgb(getComputedStyle(h).color), 0.5);
    // Ordering platforms' own default colors (Square blue, browser link blue…) are not the restaurant's brand.
    for (const k of ['#3374ff', '#006aff', '#0070e0', '#0000ee', '#1a0dab', '#007bff', '#0d6efd']) votes.delete(k);
    const primary = [...votes].sort((a, b) => b[1] - a[1])[0]?.[0] || null;
    const GENERIC = /^(-apple-system|system-ui|blinkmacsystemfont|segoe ui|roboto|helvetica|helvetica neue|arial|sans-serif|serif|inherit|ui-sans-serif|times new roman|times)$/i;
    const fam = el => (el ? getComputedStyle(el).fontFamily : '').split(',').map(f => f.trim().replace(/^["']|["']$/g, '')).find(f => f && !GENERIC.test(f)) || null;
    const font = fam(document.querySelector('h1,h2,h3')) || fam(document.querySelector('[class*=name],[class*=title]')) || null;
    return { brandColor: primary, brandFont: font && font.length < 40 ? font : null };
  }
  // Opening hours: structured data first, then open panels (store info), then page text near "hours".
  function hoursTextInPage() {
    for (const sc of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        let found = null;
        const walk = o => { if (!o || typeof o !== 'object' || found) return;
          if (o.openingHoursSpecification) { found = [o.openingHoursSpecification].flat().map(s => [s.dayOfWeek].flat().map(d => String(d).split('/').pop().slice(0, 2)).join(',') + ' ' + s.opens + '-' + s.closes).join('; '); return; }
          if (o.openingHours) { found = [o.openingHours].flat().join('; '); return; }
          Object.values(o).forEach(walk); };
        walk(JSON.parse(sc.textContent));
        if (found) return { text: found, source: 'structured data' };
      } catch (e) {}
    }
    const HRS = /\b(mon|tue|wed|thu|fri|sat|sun|daily)[a-z]*\.?\s*(-|–|to|through|,)?\s*(mon|tue|wed|thu|fri|sat|sun)?[a-z]*\.?\s*:?\s*\d{1,2}(:\d{2})?\s*(am|pm)?\s*(-|–|to)\s*\d{1,2}(:\d{2})?\s*(am|pm)?/i;
    const panels = [...document.querySelectorAll('[role=dialog],[aria-modal=true]')].filter(d => d.getClientRects().length).map(d => d.innerText);
    for (const t of panels) if (HRS.test(t)) return { text: t.replace(/\s+/g, ' ').slice(0, 600), source: 'store info' };
    const body = document.body.innerText.replace(/\s+/g, ' ');
    const at = body.search(/\b(hours|open hours|opening hours|store hours|business hours)\b/i);
    if (at >= 0 && HRS.test(body.slice(at, at + 400))) return { text: body.slice(at, at + 400), source: 'page' };
    // A clear "days + times" line anywhere on the restaurant's own page (e.g. "WEDNESDAY - SUNDAY 5PM-9:30PM"),
    // unless it's about a special (lunch special, happy hour) rather than opening hours.
    const FULL = /\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s*(-|–|to|through)\s*(mon|tue|wed|thu|fri|sat|sun)[a-z]*\.?\s*:?\s*\d{1,2}(:\d{2})?\s*(am|pm)\s*(-|–|to)\s*\d{1,2}(:\d{2})?\s*(am|pm)/gi;
    for (const m of body.matchAll(FULL)) {
      const around = body.slice(Math.max(0, m.index - 60), m.index);
      if (!/special|happy hour|lunch menu|brunch|delivery only/i.test(around)) return { text: body.slice(m.index, m.index + 160), source: 'page' };
    }
    return null;
  }
  return { title: document.title, items, address, notes, hours: hoursTextInPage(), ...brandImagesInPage(), ...brandThemeInPage() };
}


// Runs inside the page: reads the customization options of the open item (panel, dialog or item page).
// Handles the common patterns: section headers followed by checkboxes / radios / dropdowns, rule text such as
// "Select between 1 and 2", "Select up to 5", "1 required", "out of 7 maximum", pre-selected defaults, and
// ingredient builders (sweetgreen-style "Add X" / "Remove X" buttons with "2/7" section limits).
// Options whose price is only shown in the running total are marked needsPrice (measured afterwards).
function readDialogInPage(itemName, wholePage) {
  const vis = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
  const key = norm(itemName).slice(0, 18);
  const dialogs = [...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].filter(vis)
    .filter(d => !/cookie/i.test(d.innerText.slice(0, 200)) && norm(d.innerText).includes(key));
  // On an item's own page, read the whole page (sites keep unrelated hidden dialogs around).
  const root = wholePage ? (norm(document.body.innerText).includes(key) ? document.body : null)
    : dialogs.sort((a, b) => a.innerText.length - b.innerText.length)[0] || null;
  if (!root) return null;
  const SKIP_GROUP = /how to get it|order type|pickup|delivery|fulfil|special instruction|quantity|tip\b|gratuity|schedule|order time|when/i;
  const money = t => { const m = String(t).match(/\+\s*\$?\s?(\d{1,3}(?:\.\d{1,2})?)/) || String(t).match(/\$\s?(\d{1,3}\.\d{2})/); return m ? Math.round(Number(m[1]) * 100) / 100 : null; };
  const rules = t => {
    t = clean(t); let min = null, max = null, m;
    if ((m = t.match(/select between (\d+) and (\d+)/i))) { min = +m[1]; max = +m[2]; }
    else if ((m = t.match(/(?:select|choose|pick) a total of (\d+)/i))) { min = 1; max = +m[1]; }
    else if ((m = t.match(/out of (\d+) maximum/i)) || (m = t.match(/(?:select|choose|pick)? ?up to (\d+)/i))) max = +m[1];
    if ((m = t.match(/(\d+) required/i))) min = Math.max(min || 0, +m[1]);
    else if (min == null && /\brequired\b/i.test(t) && !/\boptional\b/i.test(t)) min = 1;
    if (/\boptional\b/i.test(t) && !/\brequired\b/i.test(t)) min = 0;
    return { min, max };
  };
  const tidy = t => clean(t).replace(/\b(optional|required|completed)\b/gi, '').replace(/select between \d+ and \d+|select up to \d+|(?:select|choose|pick) a total of \d+|\d+ required|\d+ options? selected out of \d+ maximum\.?|select an option|select one/gi, '')
    .replace(/[•*]+/g, ' ').replace(/^\s*option\s+/i, '').replace(/^\s*\d+(\.\d+)?\.\s+/, '').replace(/\s+/g, ' ').trim().replace(/[-–:]+$/, '').trim();

  // 1) Ingredient builder: "Add X" buttons for extra ingredients, "Increase quantity of X" for included ones,
  //    grouped under big section headings whose limits show as "2/7".
  const builderBtns = [...root.querySelectorAll('button,[role=button]')].filter(vis).map(b => ({ b, l: b.getAttribute('aria-label') || '' }))
    .filter(x => /^(Add (?!\d+ .* to your bag)(?!(bases?|toppings?|premiums?|dressings?|bread|sides?|proteins?|extras?)$).+|Increase quantity of .+|Remove .+)$/i.test(x.l));
  if (builderBtns.length >= 6) {
    const limits = new Map();
    for (const e of root.querySelectorAll('*')) if (vis(e) && e.children.length === 0 && /^\d+\/\d+$/.test(e.textContent.trim())) {
      const box = e.parentElement?.parentElement; const name = box && clean(box.innerText).split(/\s+\d+\/\d+/)[0].split(/ (?=Portions)/)[0];
      if (name && name.length < 40) limits.set(norm(name), +e.textContent.trim().split('/')[1]);
    }
    const heads = [...root.querySelectorAll('*')].filter(e => vis(e) && e.children.length === 0 && limits.has(norm(e.textContent)) && parseFloat(getComputedStyle(e).fontSize) >= 20);
    const groups = new Map();
    for (const { b, l } of builderBtns) {
      const h = heads.filter(x => x.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
      if (!h) continue;
      const g = clean(h.textContent);
      const inc = /^(Increase quantity of|Remove) /i.test(l);
      const name = clean(l.replace(/^(Increase quantity of|Remove|Add) /i, '').replace(/\s*\(current quantity: \d+\)\s*$/i, ''));
      if (!groups.has(g)) groups.set(g, { name: g, min: 0, max: limits.get(norm(g)) || 1, options: [], builder: true });
      const grp = groups.get(g);
      // The ingredient's own photo on its tile (in a larger size where the image host allows).
      let tile = b; for (let k = 0; k < 6 && tile.parentElement && !tile.querySelector('img'); k++) tile = tile.parentElement;
      const im = tile.querySelector('img'); const photo = im && /^https:/.test(im.currentSrc || im.src) ? (im.currentSrc || im.src).replace(/\bw_\d+\b/, 'w_400') : null;
      const ex = grp.options.find(o => o.name === name);
      if (ex) { if (inc) { ex.checked = true; ex.needsPrice = false; } if (!ex.img && photo) ex.img = photo; }
      else grp.options.push({ name, price: 0, available: !b.disabled, checked: inc, needsPrice: !inc, img: photo });
    }
    const list = [...groups.values()].filter(g => g.options.length);
    if (list.length) return { groups: list.map(g => ({ ...g, max: Math.max(g.max, g.options.filter(o => o.checked).length, 1) })) };
  }

  // 2) Sections with checkboxes / radios / dropdowns. Each control belongs to the nearest section header above it.
  const HEADER = 'legend,h2,h3,h4,h5,h6,[role=heading],button,[class*=group-name],[class*=group-title],[class*=modifier-name],[class*=name-string],[class*=option-group] > [class*=header],[class*=title]';
  const controls = [...root.querySelectorAll('input[type=checkbox],input[type=radio],select')].filter(c => vis(c) || (c.labels && [...c.labels].some(vis)));
  const headers = [...root.querySelectorAll(HEADER)].filter(h => vis(h) && !h.closest('label') && !h.querySelector('input,select') && clean(h.innerText).length > 1 && clean(h.innerText).length < 160
    && !/^(add to|close|back|cancel|increment|decrement|more|done|save)/i.test(clean(h.innerText)) && !/\$\s?\d+\.\d{2}\s*$/.test(clean(h.innerText)) && norm(h.innerText) !== norm(itemName));
  const groups = new Map(), visibleHead = new Map();
  for (const c of controls) {
    const h = headers.filter(x => x.compareDocumentPosition(c) & Node.DOCUMENT_POSITION_FOLLOWING).pop();
    const fs = c.closest('fieldset');
    const head = (fs && fs.querySelector('legend')) && (!h || fs.contains(h) === false) ? fs.querySelector('legend') : h;
    if (!head) continue;
    if (!groups.has(head)) groups.set(head, []);
    groups.get(head).push(c);
    // Rules ("1 required", "out of 1 maximum") sit around the visible header, which for a fieldset is the last
    // header before the fieldset (its own legend is often an invisible screen-reader label).
    const outer = fs ? headers.filter(x => !fs.contains(x) && (x.compareDocumentPosition(fs) & Node.DOCUMENT_POSITION_FOLLOWING)).pop() : null;
    if (outer) visibleHead.set(head, outer); else if (h && h !== head) visibleHead.set(head, h);
  }
  const out = [], seen = new Set();
  for (const [head, ctrls] of groups) {
    // Rule text sits in the header or just below it (e.g. "1 required", "0 options selected out of 7 maximum").
    const rh = visibleHead.get(head) || head;
    let box = rh.parentElement; while (box && box !== root && !ctrls.every(c => box.contains(c))) box = box.parentElement;
    const boxText = clean((box || rh).innerText), at = Math.max(0, boxText.indexOf(clean(rh.innerText).slice(0, 30)));
    const ruleText = clean(rh.innerText) + ' ' + clean(head.innerText) + ' ' + boxText.slice(at, at + 220);
    let name = tidy(head.innerText);
    if (!name || name.length > 80 || SKIP_GROUP.test(name) || seen.has(norm(name))) continue;
    let { min, max } = rules(ruleText);
    const options = [];
    let radios = true, selectName;
    for (const c of ctrls) {
      if (c.tagName === 'SELECT') {
        radios = true;
        selectName = clean((c.labels && c.labels[0] && c.labels[0].innerText) || c.getAttribute('aria-label') || '') || null;
        min = Math.max(min || 0, 1); // a dropdown always submits one choice
        for (const o of c.options) {
          const t = clean(o.text); if (!o.value || /^select/i.test(t)) continue;
          const pr = money(t);
          options.push({ name: t.replace(/\(?\+?\s*\$\s?\d+(\.\d{2})?\)?/, '').trim(), price: pr ?? 0, available: !o.disabled, checked: false, needsPrice: pr == null, select: true, value: o.value });
        }
        continue;
      }
      if (c.type !== 'radio') radios = false;
      const lab = (c.labels && c.labels[0]) || c.closest('label') || c.parentElement;
      const valEl = lab.querySelector('[class*=option-value],[class*=option-name],[class*=name],[class*=title]');
      let nm = clean(valEl ? valEl.innerText : (c.value && c.value !== 'on' && !/^[A-Z0-9]{16,}$/.test(c.value) ? c.value : lab.innerText));
      nm = nm.replace(/\(?\s*\+?\s*\$?\s?\d{1,3}\.\d{2}\s*\)?/g, '').replace(/\+\s*\d{1,3}(\.\d{1,2})?$/, '').replace(/\(sold out\)/i, '').replace(/\s*\d{2,4}\s*cal\b.*$/i, '').trim();
      if (!nm || nm.length > 80) continue;
      // The price may sit outside the label: in an aria-describedby element or elsewhere in the option's own row.
      const described = (c.getAttribute('aria-describedby') || '').split(/\s+/).map(id => id && document.getElementById(id)).filter(Boolean).map(e => e.innerText).join(' ');
      let row = c; while (row.parentElement && row.parentElement !== root && row.parentElement.querySelectorAll('input,select').length === 1) row = row.parentElement;
      const info = lab.innerText + ' ' + described + ' ' + (row !== c ? row.innerText : '');
      options.push({ name: nm, price: money(lab.innerText) ?? money(described) ?? money(row.innerText) ?? 0, available: !c.disabled && !/sold out|unavailable/i.test(info), checked: c.checked });
    }
    if (!options.length) continue;
    if (ctrls.length === 1 && ctrls[0].tagName === 'SELECT') name = tidy(selectName || '') || (/sake|wine|beer|cup/i.test(name) ? 'Choose an option' : name);
    seen.add(norm(name));
    const n = options.length;
    max = radios ? 1 : Math.max(1, Math.min(max ?? n, n));
    min = Math.min(min ?? 0, max);
    out.push({ name, min, max, options });
  }
  return { groups: out };
}

// Runs inside the page: a follow-up step after "Continue" (e.g. sweetgreen's dressing step): each question
// heading followed by its choice buttons. The highlighted button is the default.
function readStepInPage() {
  const vis = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
  const lum = e => { const m = getComputedStyle(e).backgroundColor.match(/\d+/g); if (!m || (m[3] !== undefined && +m[3] === 0)) return 1; return (0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2]) / 255; };
  const heads = [...document.querySelectorAll('body *')].filter(e => vis(e) && e.children.length === 0 && !e.closest('button,[role=button]') && /[?:]\s*$/.test(clean(e.textContent)) && clean(e.textContent).length >= 6 && clean(e.textContent).length <= 80);
  const btns = [...document.querySelectorAll('button,[role=button],[role=radio]')].filter(b => vis(b) && clean(b.innerText).length > 0 && clean(b.innerText).length < 40 && !/add to (bag|order|cart)|go back|nutrition|^more$|log in|rewards|^\$/i.test(clean(b.innerText) + ' ' + (b.getAttribute('aria-label') || '')));
  const groups = [];
  heads.forEach((h, i) => {
    const next = heads[i + 1];
    const mine = btns.filter(b => (h.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) && (!next || (b.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING)));
    if (mine.length < 2 || mine.length > 12) return;
    const sel = mine.find(b => ['aria-pressed', 'aria-checked', 'aria-selected'].some(a => b.getAttribute(a) === 'true'));
    const darkest = [...mine].sort((a, b) => lum(a) - lum(b))[0];
    const def = sel || (lum(darkest) < 0.6 && mine.filter(b => lum(b) < 0.6).length === 1 ? darkest : null);
    let name = clean(h.textContent).replace(/[:]\s*$/, '');
    let opts = mine.map(b => ({ name: clean(b.innerText), price: 0, available: !b.disabled, checked: b === def, needsPrice: b !== def, label: b.getAttribute('aria-label') || clean(b.innerText) }));
    if (/portion/i.test(name)) {
      // Portions are asked per dressing; offer one clean choice (1, 2 or 3 portions) that staff apply to the dressing(s).
      name = 'Dressing portions';
      const seenN = new Set();
      opts = opts.filter(o => /^\d+ portions?$/i.test(o.name) && !seenN.has(o.name) && seenN.add(o.name));
      opts.forEach(o => { o.checked = /^1 portion$/i.test(o.name); o.needsPrice = !o.checked; });
    }
    if (opts.length >= 2) groups.push({ name, min: 1, max: 1, step: true, options: opts });
  });
  return groups;
}

// Reads the item's running total (the "Add to order $18.50" / "Continue $15.95" button).
function readTotalInPage() {
  const b = [...document.querySelectorAll('button,[role=button]')].filter(e => e.getClientRects().length)
    .map(e => e.innerText.replace(/\s+/g, ' ')).find(t => /(add to (order|cart|bag)|add item|continue|update)/i.test(t) && /\$\s?\d/.test(t));
  // Animated price counters render digits separately ("$ 1 8 . 4 5"): read the digits, ignoring spaces.
  const m = b && (b.match(/\$\s*((?:\d\s*){1,4}\.\s*\d\s*\d)/) || b.match(/\$\s?(\d{1,4})(?!\s*\d)/));
  return m ? Number(m[1].replace(/\s+/g, '')) : null;
}

// Measures prices that only show in the running total: tries each option on the page, reads the total, undoes it.
// Nothing is added to a bag. Prices are cached per restaurant by option name (the same add-on costs the same).
async function measurePrices(page, groups, cache) {
  const total = () => page.evaluate(readTotalInPage).catch(() => null);
  const base = await total();
  if (base == null) return;
  for (const g of groups) {
    for (const o of g.options.filter(o => o.needsPrice)) {
      const k = g.name + '|' + o.name;
      if (cache.has(k)) { o.price = cache.get(k); continue; }
      let delta = null;
      if (o.select) {
        const before = await page.evaluate(v => { const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === v)); if (!s) return null; const old = s.value; s.value = v; s.dispatchEvent(new Event('input', { bubbles: true })); s.dispatchEvent(new Event('change', { bubbles: true })); return old; }, o.value).catch(() => null);
        await sleep(350);
        const t = await total(); if (t != null) delta = Math.round((t - base) * 100) / 100;
        await page.evaluate((v, old) => { const s = [...document.querySelectorAll('select')].find(x => [...x.options].some(o => o.value === v)); if (s) { s.value = old ?? ''; s.dispatchEvent(new Event('change', { bubbles: true })); } }, o.value, before).catch(() => {});
      } else if (g.step) {
        const click = l => page.evaluate(l => { const b = [...document.querySelectorAll('button,[role=button],[role=radio]')].find(x => (x.getAttribute('aria-label') || x.innerText.replace(/\s+/g, ' ').trim()) === l); if (b) b.click(); return !!b; }, l).catch(() => false);
        if (!(await click(o.label))) continue;
        await sleep(400);
        const t = await total(); if (t != null) delta = Math.round((t - base) * 100) / 100;
        const d = g.options.find(x => x.checked); if (d) { await click(d.label); await sleep(300); }
      } else if (g.builder) {
        const ok = await page.evaluate(n => { const b = [...document.querySelectorAll('button,[role=button]')].find(x => x.getAttribute('aria-label') === 'Add ' + n); if (!b || b.disabled) return false; b.click(); return true; }, o.name).catch(() => false);
        if (!ok) continue;
        await sleep(300);
        const t = await total(); if (t != null) delta = Math.round((t - base) * 100) / 100;
        await page.evaluate(n => { const b = [...document.querySelectorAll('button,[role=button]')].find(x => ['Remove ' + n, 'Decrease quantity of ' + n].some(l => (x.getAttribute('aria-label') || '').startsWith(l))); if (b) b.click(); }, o.name).catch(() => {});
        await sleep(250);
      }
      if (delta != null && delta >= 0 && delta < 100) { o.price = delta; cache.set(k, delta); }
    }
  }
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
  const d = (await click('^start your order!?$')) || (await click('^(continue|confirm|save|done|start ordering|start order)$')); await sleep(3000);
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
  const priceCache = new Map();
  // Cookie banners cover the page: decline them (the reader needs no cookies).
  await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /^(reject all|decline( all)?|necessary only|only necessary)$/i.test(x.innerText.trim())); if (b) b.click(); }).catch(() => {});
  let started = false, misses = 0, done = 0, emptyRun = 0;
  const menuUrl = page.url();
  // Second pass: items that didn't open the first time get one more try (only if this site's items do open).
  const queue = [...cards];
  for (let qi = 0; qi < queue.length; qi++) {
    const it = queue[qi];
    if (qi === cards.length && !out.size) break;
    if (qi === cards.length - 1) queue.push(...cards.filter(c => !out.has(c.card) && c !== it));
    if (qi >= cards.length && out.has(it.card)) continue;
    await sleep(OPTION_GAP_MS);
    if (page.url() !== menuUrl) { // came back from an item page: reload the menu
      await politeWait(menuUrl);
      await page.goto(menuUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {});
      for (let i = 0; i < 25; i++) { await page.evaluate(() => window.scrollBy(0, 1600)); await sleep(200); }
    }
    if (!(await openCard(it.card))) { misses++; continue; }
    await sleep(900);
    // Nothing opened? Click the item's name text itself (some cards only react there).
    if (page.url() === menuUrl && !(await page.evaluate(n => [...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].some(d => d.getClientRects().length && d.innerText.toLowerCase().includes(n.toLowerCase().slice(0, 15))), it.name).catch(() => false))) {
      await page.evaluate((n, c) => { const card = document.querySelector(`[data-lobby-card="${c}"]`) || document.body; const el = [...card.querySelectorAll('*')].find(e => e.children.length === 0 && e.textContent.trim() === n); if (el) (el.closest('a,button,[role=button]') || el).click(); }, it.name, it.card).catch(() => {});
      await sleep(1200);
    }
    const onItemPage = page.url() !== menuUrl;
    if (onItemPage) { // item pages load slowly and render sections lazily: wait, then scroll through it
      await page.waitForNetworkIdle({ idleTime: 500, timeout: 15000 }).catch(() => {});
      await sleep(1500);
      for (let k = 0; k < 6; k++) { await page.evaluate(() => window.scrollBy(0, 1200)); await sleep(200); }
      await page.evaluate(() => window.scrollTo(0, 0)); await sleep(300);
    }
    let r = await tryRead(it, onItemPage);
    if (!r && !started) {
      await closeDialog(page);
      await startTakeoutOrder(page, step);
      started = true;
      await openCard(it.card);
      r = await tryRead(it);
    }
    if (process.env.MENU_DEBUG) console.error('[reader]', it.name, '| url', page.url().slice(0, 80), '| item page', onItemPage, '| groups', r ? r.groups.map(g => g.name + ':' + g.options.length).join(', ') : 'none');
    if (r && r.groups.some(g => g.options.some(o => o.needsPrice))) await measurePrices(page, r.groups, priceCache);
    // Ingredient builders continue to a second step (e.g. dressing on the side / mixed in, portions): read it too.
    if (r && onItemPage && r.groups.some(g => g.builder)) {
      const went = await page.evaluate(() => { const b = [...document.querySelectorAll('button,[role=button]')].find(e => e.getClientRects().length && /^continue\b/i.test(e.innerText.trim())); if (b) { b.click(); return true; } return false; }).catch(() => false);
      if (went) {
        await sleep(2500);
        const extra = await page.evaluate(readStepInPage).catch(() => []);
        if (extra.length) { await measurePrices(page, extra, priceCache); r.groups.push(...extra); }
      }
    }
    if (r) { out.set(it.card, r.groups); misses = 0; emptyRun = r.groups.length ? 0 : emptyRun + 1; } else misses++;
    if (onItemPage) await page.goBack({ waitUntil: 'networkidle2', timeout: 30000 }).catch(() => {});
    else await closeDialog(page);
    done++;
    if (onProgress && done % 10 === 0) onProgress(Math.min(done, cards.length), cards.length);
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

async function readMenuNow({ orderingUrl, website, options = true, onProgress, onStart, optionLimit = Infinity }) {
  if (onStart) await onStart();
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
        if (d2.items.length > data.items.length) data = { ...d2, address: d2.address || data.address, hours: d2.hours || data.hours, logo: d2.logo || data.logo, ogImage: d2.ogImage || data.ogImage, brandColor: d2.brandColor || data.brandColor, brandFont: d2.brandFont || data.brandFont };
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
    if ((!data.address || !data.hours) && !inFrame) {
      const opened = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button,[role=button],a')].find(e => e.getClientRects().length && /^(more info|store info|location info|restaurant info|info|about|hours (&|and) (info|location))$/i.test((e.innerText || e.getAttribute('aria-label') || '').trim()));
        if (b) { b.click(); return true; } return false;
      }).catch(() => false);
      if (opened) {
        await sleep(1500);
        const again = await page.evaluate(extractInPage).catch(() => null);
        if (again?.address && !data.address) { data.address = again.address; step({ action: 'click', target: 'Opened store info to read the address', detail: { address: again.address } }); }
        if (again?.hours && !data.hours) { data.hours = again.hours; step({ action: 'click', target: 'Opened store info to read opening hours', detail: again.hours }); }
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
  const sorted = keep.map(i => i.price).sort((a, b) => a - b), medianPrice = sorted[Math.floor(sorted.length / 2)] || 0;
  let enriched = 0, withOptions = 0;
  for (const it of keep) {
    let description = it.desc.replace(/\r/g, '').replace(/\n{2,}/g, ' ').replace(/\s+/g, ' ').trim();
    if (!description && site.has(norm(it.name))) { description = site.get(norm(it.name)); enriched++; }
    let id = slug(it.name) || createHash('sha1').update(it.name).digest('hex').slice(0, 10);
    while (ids.has(id)) id += '-2';
    ids.add(id);
    // Section notes that ask for a choice ("mention level of spice (Mild, Medium or Spicy)") become a required choice.
    const note = (data.notes || {})[it.category] || '';
    const nm = note.match(/(spice|heat|spicy)[^.()]*\(([^)]{3,80})\)/i) || note.match(/(spice level)[^:]*:\s*([^.]{3,80})/i);
    const noteGroups = nm && !(optionMap.get(it.card) || []).some(g => /spice|heat/i.test(g.name))
      ? [{ name: 'Spice level', min: 1, max: 1, options: nm[2].split(/,|\bor\b|\//i).map(x => x.trim()).filter(x => x && x.length < 30).map(x => ({ name: x.replace(/^\w/, ch => ch.toUpperCase()), price: 0, available: true })) }]
      : [];
    const groups = [...noteGroups, ...(optionMap.get(it.card) || [])].slice(0, 15).map(g => ({
      name: (g.name.length > 40 && g.name.includes('(') ? g.name.slice(0, g.name.indexOf('(')).trim() : g.name).slice(0, 60), required: g.min > 0, min_select: g.min, max_select: g.max,
      options: g.options.slice(0, 40).map(o => ({ name: o.name, price: Math.min(o.price, 100), available: o.available, ...(o.checked ? { default: true } : {}), ...(o.img ? { image_url: o.img } : {}) })),
    })).filter(g => g.options.some(o => o.available) || !g.required);
    if (groups.length) withOptions++;
    const cat = /^(featured items|all items)$/i.test(it.category.trim()) ? 'Popular' : it.category; // names the kiosk reserves
    if (!categories.has(cat)) categories.set(cat, []);
    categories.get(cat).push({
      id, name: it.name.slice(0, 120), description: description.slice(0, 300), base_price: Math.round(it.price * 100) / 100,
      kind: kindOf(it.category, it.name, it.price, medianPrice, it.desc), available: !it.soldOut, image_url: it.img, modifier_groups: groups,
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
    restaurant: { brand_color: data.brandColor || undefined, brand_font: data.brandFont || undefined, logo_url: data.logo || undefined, image_url: data.ogImage && !/logo/i.test(data.ogImage) ? data.ogImage : undefined },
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
  return { status: 'ok', menu, steps, notes, address: data.address || null, hours: data.hours || null, stats: { items: keep.length, options_read: optionMap.size, with_options: withOptions } };
}

export { kindOf };

// ---------------------------------------------------------------------------------------------------------------
// Checkout test (dry run): can the ordering agent check out as a guest on this restaurant's own site?
// Opens the ordering page, starts a pickup order, adds one item (choosing any required options), opens the bag,
// goes to checkout as a guest, fills test contact details if asked (never a real person's), and stops as soon as
// the card-entry step is visible. It never types card details, never presses a pay / place-order button, and
// stops at any bot check (it is never worked around). The bag is simply abandoned.
const PAY_FRAME = /stripe|spreedly|squareup|square\.site\/.*pay|squarecdn|braintree|adyen|freedompay|cybersource|authorize\.net|heartland|worldpay|toasttab|olo|chownow|paytronix|clover|spoton|payment|checkout\.com|tokeniz|pci/i;
const FINAL_BUTTON = /place|submit|^pay\b|pay \$|pay now|complete|confirm (order|purchase)|order now|purchase|buy/i;
const PLATFORMS = [[/olo\.com|\.olo\b|order\.[a-z]+\.com/, 'olo-like'], [/toasttab/, 'toast'], [/square\.site|squareup/, 'square'], [/orderexperience|paytronix/, 'paytronix'],
  [/chownow/, 'chownow'], [/popmenu/, 'popmenu'], [/clover/, 'clover'], [/spoton/, 'spoton'], [/menufy/, 'menufy'], [/beyondmenu/, 'beyondmenu'], [/order\.online|doordash/, 'doordash-storefront'],
  [/owner\.com|getowner/, 'owner'], [/bentobox/, 'bentobox'], [/slice/, 'slice'], [/grubhub/, 'grubhub'], [/sweetgreen/, 'sweetgreen']];
export const platformOf = (url, html = '') => { const find = t => (PLATFORMS.find(([re]) => re.test(t)) || [, null])[1]; let h = ''; try { h = new URL(url).hostname.toLowerCase(); } catch {} return find(h) || find(html.toLowerCase().slice(0, 200000).match(/(toasttab|square\.site|squarecdn|olo\.com|chownow|popmenu|clover|spoton|menufy|beyondmenu|order\.online|owner\.com|bentobox|paytronix|orderexperience)/)?.[0] || '') || 'other'; };

function checkoutStateInPage() {
  const vis = e => !!(e.offsetParent || e.getClientRects().length) && e.getBoundingClientRect().width > 2;
  const text = document.body.innerText.slice(0, 20000);
  const frames = [...document.querySelectorAll('iframe')].filter(vis).map(f => ({ src: f.src || '', title: f.title || '', name: f.name || '', w: f.getBoundingClientRect().width, h: f.getBoundingClientRect().height }));
  const inputs = [...document.querySelectorAll('input,select,textarea')].filter(vis).map(e => ({ type: e.type, name: (e.name || '') + ' ' + (e.id || ''), auto: e.autocomplete || '', ph: e.placeholder || '', label: (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || '').slice(0, 60) }));
  const f = x => (x.name + ' ' + x.auto + ' ' + x.ph + ' ' + x.label).toLowerCase();
  const challenge = frames.some(x => /challenges\.cloudflare|turnstile|hcaptcha\.com|recaptcha\/(api2|enterprise)\/bframe|captcha-delivery|perimeterx|px-captcha|arkoselabs|funcaptcha/i.test(x.src) && x.w > 60 && x.h > 40)
    || (text.length < 4000 && /performing security verification|verify you are (not a bot|human)|checking (if the site connection is secure|your browser)|just a moment\.\.\.|press (&|and) hold|are you a robot/i.test(text));
  return {
    url: location.href, challenge,
    cardInputs: inputs.some(x => /cc-|card ?number|cardnumber|credit|card-number/.test(f(x))),
    payFrames: frames.filter(x => /card|payment|pay|credit|secure|cvv|expir|number/i.test(x.title + ' ' + x.name + ' ' + x.src)).map(x => (x.src || x.title).slice(0, 90)),
    guestFields: inputs.filter(x => /email|phone|tel|first|last|name/.test(f(x)) && !/search|promo|coupon|gift/.test(f(x))).length,
    password: inputs.some(x => x.type === 'password'),
    code: inputs.some(x => /one-time-code|verification|otp|\bcode\b/.test(f(x)) && !/promo|coupon|gift|zip|postal/.test(f(x))),
    guestButton: [...document.querySelectorAll('button,[role=button],a')].some(e => vis(e) && /guest/i.test(e.innerText || '')),
    payAtStore: /pay (at|in) (the )?(store|restaurant|pickup)|pay in person|cash at pickup/i.test(text),
    text: text.replace(/\s+/g, ' ').slice(0, 300),
  };
}

// Selects the first available choice in each required group that has nothing chosen yet.
function chooseRequiredInPage() {
  const vis = e => !!(e.offsetParent || e.getClientRects().length);
  const scope = [...document.querySelectorAll('[role=dialog],[aria-modal=true],dialog[open]')].filter(vis).pop() || document.body;
  let n = 0;
  const radios = [...scope.querySelectorAll('input[type=radio]')].filter(e => !e.disabled);
  const names = [...new Set(radios.map(r => r.name).filter(Boolean))];
  for (const nm of names) { const g = radios.filter(r => r.name === nm); if (!g.some(r => r.checked)) { (g[0].labels?.[0] || g[0]).click(); n++; } }
  for (const c of scope.querySelectorAll('fieldset,[role=group],[role=radiogroup],section')) {
    const head = (c.querySelector('legend,h2,h3,h4,[class*=title],[class*=header]')?.innerText || '') + ' ' + (c.innerText || '').slice(0, 160);
    if (!/required|choose|select|pick/i.test(head)) continue;
    const ins = [...c.querySelectorAll('input[type=checkbox],input[type=radio],[role=radio],[role=checkbox]')].filter(e => !e.disabled && vis(e.labels?.[0] || e));
    if (!ins.length || ins.some(e => e.checked || e.getAttribute('aria-checked') === 'true')) continue;
    (ins[0].labels?.[0] || ins[0]).click(); n++;
  }
  return n;
}

export const testCheckout = args => oneAtATime(() => testCheckoutNow(args));
async function testCheckoutNow({ orderingUrl, maxMs = 150000 }) {
  const steps = [];
  const step = s => steps.push({ seq: steps.length + 1, ts: new Date().toISOString(), result: 'ok', ...s });
  const t0 = Date.now();
  const done = (ok, code, reason, extra = {}) => { step({ action: 'other', target: (ok ? 'PASS: ' : 'FAIL: ') + reason, result: ok ? 'ok' : 'error', detail: { code } }); return { ok, code, reason, steps, secs: Math.round((Date.now() - t0) / 1000), ...extra }; };
  if (!CHROME) throw new Error('Chrome is not installed on this computer (set CHROME_PATH)');
  const { default: puppeteer } = await import('puppeteer-core');
  const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ['--no-first-run', '--disable-extensions'],
                                          handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, protocolTimeout: 120000 });
  active.add(browser);
  let platform = platformOf(orderingUrl);
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1280, height: 1800 });
    page.on('dialog', d => d.dismiss().catch(() => {}));
    const click = (re, avoid = FINAL_BUTTON) => page.evaluate((src, bad) => {
      const r = new RegExp(src, 'i'), b = new RegExp(bad, 'i');
      const el = [...document.querySelectorAll('button,[role=button],a,[role=link]')].reverse()
        .find(e => e.getClientRects().length && !e.disabled && e.getAttribute('aria-disabled') !== 'true' && (e.innerText || e.getAttribute('aria-label') || '').length < 60 && r.test((e.innerText || e.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()) && !b.test((e.innerText || e.getAttribute('aria-label') || '').trim()));
      if (el) { el.click(); return (el.innerText || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 50); }
      return null;
    }, re, avoid.source);
    const state = async () => {
      let s = await page.evaluate(checkoutStateInPage).catch(() => null);
      for (const f of page.frames().filter(f => f !== page.mainFrame())) { // card fields often live in the processor's frame
        const fs = await f.evaluate(checkoutStateInPage).catch(() => null);
        if (fs && s) { s.cardInputs ||= fs.cardInputs; s.guestFields += fs.guestFields; s.challenge ||= fs.challenge; }
      }
      return s || {};
    };
    step({ action: 'navigate', url: orderingUrl, target: 'Ordering page' });
    await politeWait(orderingUrl);
    const resp = await page.goto(orderingUrl, { waitUntil: 'networkidle2', timeout: 60000 });
    noteResponse(orderingUrl, resp?.status(), resp?.headers()['retry-after']);
    if (resp && [403, 429, 503].includes(resp.status()) && (await state()).challenge) { noteBlocked(orderingUrl); return done(false, 'bot_check', 'Bot check on the ordering page'); }
    await page.waitForNetworkIdle({ idleTime: 800, timeout: 15000 }).catch(() => {}); await sleep(2000); // sites that redirect after loading
    platform = platformOf(page.url(), await page.content().catch(() => ''));
    if ((await state()).challenge) { noteBlocked(orderingUrl); return done(false, 'bot_check', 'Bot check on the ordering page'); }
    await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find(x => /^(reject all|decline( all)?|necessary only|only necessary|accept( all)?)$/i.test(x.innerText.trim())); if (b) b.click(); }).catch(() => {});
    for (let i = 0; i < 20; i++) { await page.evaluate(() => window.scrollBy(0, 1600)).catch(() => {}); await sleep(250); }
    let data = await page.evaluate(extractInPage).catch(async () => { await sleep(3000); return page.evaluate(extractInPage); });
    // The page may be inside an embedded ordering frame.
    let frame = page.mainFrame();
    if (data.items.length < 3) for (const f of page.frames().filter(f => f !== page.mainFrame() && /^https:/.test(f.url()))) {
      const d = await f.evaluate(extractInPage).catch(() => null);
      if (d && d.items.length > data.items.length) { data = d; frame = f; platform = platformOf(f.url()); }
    }
    if (frame !== page.mainFrame()) return done(false, 'embedded', 'Ordering runs inside an embedded frame (not tested)', { platform });
    const items = selectItems(data.items, new Set()).filter(i => !i.soldOut).sort((a, b) => a.price - b.price);
    step({ action: 'extract_menu', url: page.url(), target: 'Items on the ordering page', detail: { items: items.length } });
    if (!items.length) return done(false, 'no_items', 'No orderable items found on the page', { platform });
    const menuUrl = page.url();
    const bagSig = () => page.evaluate(() => [...document.querySelectorAll('button,a,[role=button]')].filter(e => e.getClientRects().length && ((e.innerText || '') + (e.getAttribute('aria-label') || '')).length < 40 && !/^add/i.test((e.innerText || '').trim()) && /bag|cart|basket|order \(|checkout/i.test((e.innerText || '') + ' ' + (e.getAttribute('aria-label') || ''))).map(e => ((e.innerText || '') + (e.getAttribute('aria-label') || '')).replace(/\s+/g, ' ')).join('|')).catch(() => '');
    // Add one item: cheapest few first (any item proves the checkout works).
    let added = false, started = false;
    for (const it of [...items.slice(0, 3), ...items.slice(Math.floor(items.length / 2), Math.floor(items.length / 2) + 2)]) {
      if (Date.now() - t0 > maxMs * 0.6) break;
      try {
      if (page.url() !== menuUrl) { await page.goto(menuUrl, { waitUntil: 'networkidle2', timeout: 60000 }).catch(() => {}); for (let i = 0; i < 15; i++) { await page.evaluate(() => window.scrollBy(0, 1600)).catch(() => {}); await sleep(200); } }
      await page.evaluate(extractInPage).catch(() => {});
      const before = await bagSig();
      const h = await page.$(`[data-lobby-card="${it.card}"]`);
      if (!h) continue;
      await h.evaluate(e => e.scrollIntoView({ block: 'center' }));
      const target = (await h.$('[class*=name],img,[class*=title]')) || (await h.$('button')) || h;
      await target.click().catch(() => {});
      await sleep(2000);
      if (page.url() !== menuUrl) { await page.waitForNetworkIdle({ idleTime: 600, timeout: 15000 }).catch(() => {}); await sleep(1500); }
      step({ action: 'select_item', item_name: it.name, target: 'Opened ' + it.name });
      for (let k = 0; k < 4 && !added; k++) {
        const chosen = await page.evaluate(chooseRequiredInPage).catch(() => 0);
        if (chosen) { step({ action: 'select_modifier', target: `Chose ${chosen} required option(s)` }); await sleep(600); }
        const a = await click('^(add( item)?( to (bag|cart|order|basket))?|add\\b.*\\$\\s?\\d|add to (bag|cart|order).*)$');
        if (!a) {
          if (!started) { await closeDialog(page); await startTakeoutOrder(page, step); started = true; await page.evaluate(extractInPage).catch(() => {}); if (page.url() === menuUrl) { const h2 = await page.$(`[data-lobby-card="${it.card}"]`).catch(() => null); if (h2) { await h2.click().catch(() => {}); await sleep(2000); } } else await page.waitForNetworkIdle({ idleTime: 600, timeout: 15000 }).catch(() => {}); continue; }
          break;
        }
        step({ action: 'add_to_cart', item_name: it.name, target: 'Pressed "' + a + '"' });
        await sleep(2500);
        // Some sites ask to start an order (pickup / ASAP) only now.
        if (await page.evaluate(() => /pick ?up|takeout|carry ?out|asap|when would you like|order type/i.test([...document.querySelectorAll('[role=dialog],[aria-modal=true]')].map(d => d.innerText).join(' '))).catch(() => false)) {
          await startTakeoutOrder(page, step); started = true; await sleep(1500);
          const again = await click('^(add( item)?( to (bag|cart|order|basket))?|add\\b.*\\$\\s?\\d|add to (bag|cart|order).*)$'); if (again) await sleep(2500);
        }
        const after = await bagSig();
        if (after !== before || /added|in your (bag|cart)|1 item|\(1\)/i.test(after)) { added = true; break; }
      }
      if (added) break;
      await closeDialog(page);
      } catch (e) { step({ action: 'error', target: 'Item attempt failed: ' + e.message.slice(0, 120), result: 'error' }); await sleep(2000); }
    }
    if ((await state()).challenge) return done(false, 'bot_check', 'Bot check while adding to the bag', { platform });
    if (!added) return done(false, 'add_failed', 'Could not add an item to the bag automatically', { platform });
    // Bag -> checkout (as a guest).
    const toCheckout = async () => (await click('^(checkout|check out|proceed to checkout|continue to checkout|go to checkout|continue to (cart|payment)|review order)\\b')) || null;
    let went = await toCheckout();
    if (!went) { const b = await click('^(\\d+\\s*)?(bag|cart|basket|view (bag|cart|order)|my (bag|cart|order)|your (bag|cart|order)|shopping (bag|cart))\\b.{0,20}$'); if (b) { step({ action: 'view_cart', target: 'Opened "' + b + '"' }); await sleep(2500); } went = await toCheckout(); }
    if (!went) return done(false, 'no_checkout', 'Could not find a checkout button', { platform });
    step({ action: 'checkout', target: 'Pressed "' + went + '"' });
    let s, guestTried = false;
    for (let round = 0; round < 6; round++) {
      await sleep(3500); await page.waitForNetworkIdle({ idleTime: 700, timeout: 12000 }).catch(() => {});
      s = await state();
      if (s.challenge) return done(false, 'bot_check', 'Bot check at checkout', { platform });
      if (s.cardInputs || s.payFrames?.length) return done(true, 'ok', 'Guest checkout reaches card entry' + (s.guestFields ? ' (name/contact fields as a guest)' : ''), { platform, url: s.url });
      if (s.code) return done(false, 'verification_code', 'Checkout asks for a code sent by text or email', { platform });
      if (s.guestButton && !guestTried && !s.guestFields) { guestTried = true; const g = await click('(continue|check ?out|order) as (a )?guest|^guest( checkout)?$'); if (g) { step({ action: 'click', target: 'Chose "' + g + '"' }); continue; } }
      if (s.password && !s.guestFields) return done(false, 'account_required', 'Checkout requires signing in to an account', { platform });
      if (s.guestFields) { // test details only; nothing is submitted
        const filled = await page.evaluate(() => {
          const vis = e => !!(e.offsetParent || e.getClientRects().length); let n = 0;
          const set = (el, v) => { const p = Object.getPrototypeOf(el); Object.getOwnPropertyDescriptor(p, 'value').set.call(el, v); el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); n++; };
          for (const el of document.querySelectorAll('input')) {
            if (!vis(el) || el.value) continue;
            const k = ((el.name || '') + ' ' + (el.id || '') + ' ' + (el.autocomplete || '') + ' ' + (el.placeholder || '') + ' ' + (el.labels?.[0]?.innerText || '')).toLowerCase();
            if (/card|cvv|cvc|expir|promo|coupon|gift|search|password/.test(k)) continue;
            if (/email/.test(k)) set(el, 'kiosk.test@example.com'); else if (/phone|tel/.test(k)) set(el, '4155550100');
            else if (/first|given/.test(k)) set(el, 'Kiosk'); else if (/last|family|surname/.test(k)) set(el, 'Test'); else if (/name/.test(k)) set(el, 'Kiosk Test');
          }
          return n;
        });
        if (filled) step({ action: 'type', target: `Filled ${filled} test contact field(s) (not a real person)` });
        const c = await click('^(continue|next|continue to payment|proceed|save( and continue)?|go to payment|payment)\\b');
        if (c) { step({ action: 'click', target: 'Pressed "' + c + '"' }); continue; }
      }
      const more = await toCheckout(); if (more) { step({ action: 'checkout', target: 'Pressed "' + more + '"' }); continue; }
      break;
    }
    if (s?.payAtStore) return done(false, 'pay_at_store_only', 'Only pay-at-the-restaurant is offered', { platform });
    return done(false, 'no_card_entry', 'Checkout did not reach card entry (' + (s?.text || '').slice(0, 120) + ')', { platform, url: s?.url });
  } catch (e) {
    return done(false, e instanceof RateLimited ? 'rate_limited' : 'error', e.message.slice(0, 200), { platform });
  } finally {
    active.delete(browser);
    await browser.close().catch(() => {});
  }
}
