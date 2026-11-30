// Server-side menu and pricing. Loads the same menu-data.js / menu-options.js the kiosk uses,
// and recalculates every price so totals sent from a kiosk are never trusted.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';

let cache;
function load() {
  if (cache) return cache;
  const read = f => readFileSync(join(process.cwd(), f), 'utf8');
  const ctx = {};
  vm.runInNewContext(read('menu-data.js') + '\n' + read('menu-options.js') +
    '\n;globalThis.__m = { R, getGroups, TAX_RATE, ASAP_FEE };', ctx);
  cache = ctx.__m;
  return cache;
}

const cents = n => Math.round(n * 100);

// cart: [[restaurantIndex, itemIndex, qty, ["group:option", ...]], ...]  delivery: 'scheduled' | 'instant'
export function priceCart(cart, delivery) {
  const { R, getGroups, TAX_RATE, ASAP_FEE } = load();
  if (!Array.isArray(cart) || !cart.length || cart.length > 30) throw new Error('Cart is empty or too large');
  const r = cart[0][0];
  if (!R[r]) throw new Error('Unknown restaurant');
  const lines = cart.map(([ri, j, qty, mods]) => {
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
      if (g.required && !n) throw new Error(`Choose ${g.name.toLowerCase()} for ${it[0]}`);
      if (!g.multi && n > 1) throw new Error(`Only one ${g.name.toLowerCase()} allowed`);
    });
    const options = [...picked].flatMap(([g, os]) => os.map(o => groups[g].options[o]));
    const unit = cents(it[1]) + options.reduce((s, o) => s + cents(o.price), 0);
    return { item: it[0], qty, options: options.map(o => o.name).join(' · ') || 'Standard', unit_cents: unit, line_cents: unit * qty };
  });
  const subtotal = lines.reduce((s, l) => s + l.line_cents, 0);
  const tax = Math.round(subtotal * TAX_RATE);
  const fee = delivery === 'instant' ? cents(ASAP_FEE) : 0;
  return { restaurant: r, restaurant_name: R[r].name, lines, subtotal, tax, fee, total: subtotal + tax + fee,
           item_count: lines.reduce((n, l) => n + l.qty, 0) };
}
