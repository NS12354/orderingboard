// Published webhook menus for the kiosk, keyed by restaurant index. Restaurants without one use the
// built-in menu in menu-data.js. Prices here are restaurant BASE prices; the kiosk adds the entrée markup.
import { allow } from './_db.js';
import { publishedMenus, menusVersion } from './_menu.js';

export default async function handler(req, res) {
  if (!allow(req, res, ['GET'])) return;
  const rows = await publishedMenus();
  res.status(200).json({ version: menusVersion(rows), menus: Object.fromEntries(rows.map(r => [r.idx, { ...r.menu, version: r.menu_version }])) });
}
