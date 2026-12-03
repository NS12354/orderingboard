// Server-side access to the shared opening-hours logic in menu-options.js (same code the kiosk runs).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
const ctx = {};
vm.runInNewContext('const R=[];' + readFileSync(join(process.cwd(), 'menu-options.js'), 'utf8') + ';globalThis.__h={parseHours,openStatus,closedLabel};', ctx);
export const { parseHours, openStatus, closedLabel } = ctx.__h;
