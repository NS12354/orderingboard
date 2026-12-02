// Minimal Stripe REST client (form-encoded), no SDK.
import { stripeKey } from './_mode.js';

export const form = (obj, prefix = '', out = new URLSearchParams()) => {
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}[${k}]` : k;
    if (v == null) continue;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
};

export async function stripe(test, path, { method = 'GET', params, idempotencyKey } = {}) {
  const key = stripeKey(test);
  if (!key) throw new Error(`Stripe ${test ? 'test' : 'live'} key is not set`);
  const headers = { Authorization: `Bearer ${key}` };
  if (params) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const r = await fetch('https://api.stripe.com/v1/' + path, { method, headers, body: params ? form(params) : undefined });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(body.error?.message || `Stripe HTTP ${r.status}`);
    e.code = body.error?.code; e.status = r.status;
    throw e;
  }
  return body;
}
