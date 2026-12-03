// Server-side menu and pricing. Builds the same catalog the kiosk shows: the built-in menus in
// menu-data.js, replaced by any menu published through the menu webhook (restaurants.menu).
// Every price is recalculated here, so totals sent from a kiosk or phone are never trusted.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { sql } from './_db.js';
import { markup, servicePct } from './_mode.js';

let staticSrc;
const read = f => readFileSync(join(process.cwd(), f), 'utf8');
const source = () => (staticSrc ??= read('menu-data.js') + '\n' + read('menu-options.js'));

// Published webhook menus, cached briefly per server instance.
let pubCache = { at: 0, rows: null };
export async function publishedMenus(fresh = false) {
  if (!fresh && pubCache.rows && Date.now() - pubCache.at < 30_000) return pubCache.rows;
  const rows = await sql`SELECT idx, menu, menu_version FROM restaurants WHERE menu IS NOT NULL ORDER BY idx`;
  pubCache = { at: Date.now(), rows };
  return rows;
}
export const menusVersion = rows => rows.map(r => `${r.idx}:${r.menu_version}`).join(',') || 'static';

// A sandbox holding R (with published menus applied), getGroups, itemKind, kioskPrice, TAX_RATE, ASAP_FEE.
const ctxCache = new Map();
export function buildCatalog(rows, entreeMarkup = markup()) {
  const key = menusVersion(rows) + '|' + entreeMarkup + '|' + servicePct();
  if (ctxCache.has(key)) return ctxCache.get(key);
  const ctx = { __pub: rows.map(r => [r.idx, r.menu, r.menu_version]) };
  vm.runInNewContext(source() + `
    ;ENTREE_MARKUP = ${JSON.stringify(entreeMarkup)}; SERVICE_PCT = ${JSON.stringify(servicePct())};
    for (const [i, m, v] of __pub) R[i] = Object.assign({}, m, { version: v });
    globalThis.__m = { R, getGroups, itemKind, kioskPrice, entreeFee, serviceFeeCents, describeMods, TAX_RATE, ASAP_FEE };`, ctx);
  if (ctxCache.size > 4) ctxCache.delete(ctxCache.keys().next().value);
  ctxCache.set(key, ctx.__m);
  return ctx.__m;
}
export async function catalog(fresh = false) {
  return buildCatalog(await publishedMenus(fresh));
}

const cents = n => Math.round(n * 100);
export class MenuChanged extends Error {}

// cart: [[restaurantIndex, itemIndex, qty, ["group:option", ...]], ...]  delivery: 'scheduled' | 'instant'
// menuVersion: the version of the restaurant menu the cart was built from ('static' for built-in menus).
export async function priceCart(cart, delivery, menuVersion) {
  let m = await catalog();
  const r0 = Array.isArray(cart) && Array.isArray(cart[0]) ? cart[0][0] : null;
  const ver = i => m.R[i]?.version || 'static';
  if (!m.R[r0] || (menuVersion != null && ver(r0) !== menuVersion)) m = await catalog(true);
  if (menuVersion != null && m.R[r0] && ver(r0) !== menuVersion)
    throw new MenuChanged('This menu was just updated. Please review your cart and try again.');
  return priceWith(m, cart, delivery);
}

export function priceWith({ R, getGroups, itemKind, kioskPrice, entreeFee, serviceFeeCents, describeMods, TAX_RATE, ASAP_FEE }, cart, delivery) {
  if (!Array.isArray(cart) || !cart.length || cart.length > 30) throw new Error('Cart is empty or too large');
  const r = cart[0][0];
  if (!R[r]) throw new Error('Unknown restaurant');
  const lines = cart.map(line => {
    if (!Array.isArray(line)) throw new Error('Bad cart line');
    const [ri, j, qty, mods] = line;
    if (ri !== r) throw new Error('One restaurant per order');
    const it = R[ri].items[j];
    if (!it) throw new Error('Unknown item');
    if (!Number.isInteger(qty) || qty < 1 || qty > 20) throw new Error('Bad quantity');
    if (!Array.isArray(mods) || mods.length > 20) throw new Error('Bad options');
    const groups = getGroups(ri, j);
    const picked = new Map();
    for (const k of mods) {
      if (!/^\d+:\d+$/.test(k)) throw new Error('Bad option');
      const [g, o] = k.split(':').map(Number);
      if (!groups[g]?.options[o]) throw new Error('Unknown option');
      if (!picked.has(g)) picked.set(g, []);
      if (picked.get(g).includes(o)) throw new Error('Duplicate option');
      picked.get(g).push(o);
    }
    groups.forEach((g, gi) => {
      const n = picked.get(gi)?.length || 0;
      const min = g.min ?? (g.required ? 1 : 0);
      if (n < min) throw new Error(min > 1 ? `Choose at least ${min} for ${g.name} on ${it[0]}` : `Choose ${g.name.toLowerCase()} for ${it[0]}`);
      if (!g.multi && n > 1) throw new Error(`Only one ${g.name.toLowerCase()} allowed`);
      if (g.max && n > g.max) throw new Error(`Up to ${g.max} ${g.name.toLowerCase()} allowed`);
    });
    // Only changes are sent to the restaurant: added options, and removed defaults as "No …". Unchanged defaults are implied.
    const chosen = [...picked].flatMap(([g, os]) => os.filter(o => !groups[g].options[o].def)
      .map(o => ({ group: groups[g].name, option: groups[g].options[o].name, price_cents: cents(groups[g].options[o].price) })));
    // In single-choice groups (e.g. "Mixed in" vs "On the side") a different pick simply replaces the default.
    const removed = groups.flatMap((g, gi) => (g.max || 1) <= 1 ? [] : g.options.map((o, oi) => ({ o, oi })).filter(({ o, oi }) => o.def && !(picked.get(gi) || []).includes(oi))
      .map(({ o }) => ({ group: g.name, option: 'No ' + o.name, price_cents: 0, removed: true })));
    const modCents = chosen.reduce((s, o) => s + o.price_cents, 0);
    const unit = cents(kioskPrice(ri, j)) + modCents;          // what the customer pays
    const baseUnit = cents(it[1]) + modCents;                  // what the restaurant charges
    return {
      item: it[0], item_id: it[5]?.id || `${ri}:${j}`, kind: itemKind(ri, j), qty,
      options: describeMods(groups, mods),
      modifiers: [...removed, ...chosen].map(o => ({ group: o.group, option: o.option, base_price: o.price_cents / 100, ...(o.removed ? { removed: true } : {}) })),
      unit_cents: unit, line_cents: unit * qty, base_unit_cents: baseUnit, base_line_cents: baseUnit * qty,
      service_fee_cents: cents(entreeFee(ri, j)) * qty,
    };
  });
  const subtotal = lines.reduce((s, l) => s + l.line_cents, 0);
  const tax = Math.round(subtotal * TAX_RATE);
  const fee = delivery === 'instant' ? cents(ASAP_FEE) : 0;
  const baseSubtotal = lines.reduce((s, l) => s + l.base_line_cents, 0);
  // Service fee, shown together with sales tax as "Taxes & Fees" (item prices stay the restaurant's):
  // whichever is greater, $ per entrée or a percentage of the subtotal.
  const perEntree = lines.reduce((s, l) => s + l.service_fee_cents, 0);
  const serviceFee = serviceFeeCents(perEntree, subtotal);
  return {
    restaurant: r, restaurant_name: R[r].name, menu_version: R[r].version || 'static', lines,
    subtotal, tax, service_fee: serviceFee, taxes_and_fees: tax + serviceFee, fee,
    total: subtotal + tax + serviceFee + fee, item_count: lines.reduce((n, l) => n + l.qty, 0),
    markup_total: serviceFee,
    restaurant_subtotal: baseSubtotal,
    // Expected restaurant-side total: base prices plus estimated sales tax (the restaurant computes the real tax).
    restaurant_expected_total: baseSubtotal + Math.round(baseSubtotal * TAX_RATE),
  };
}
