// One-time Stripe setup. Reads STRIPE_SECRET_KEY from .env, registers the payment webhook with Stripe,
// then saves the webhook signing secret to .env and to Vercel (production) and sets STRIPE_SECRET_KEY on Vercel.
// Secrets are never printed.   Run:  npm run stripe:setup
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SITE = process.env.SITE_URL || 'https://orderingboard.vercel.app';
const key = process.env.STRIPE_SECRET_KEY;
if (!key || !/^(sk|rk)_(test|live)_/.test(key)) {
  console.error('Add STRIPE_SECRET_KEY=sk_test_... to .env first (Stripe Dashboard → Developers → API keys).');
  process.exit(1);
}
const mode = /^(sk|rk)_live_/.test(key) ? 'LIVE' : 'test';
const stripe = async (path, method = 'GET', body) => {
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body && new URLSearchParams(body),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error?.message || r.status);
  return d;
};
const vercelEnv = (name, value) => {
  const r = spawnSync('vercel', ['env', 'add', name, 'production', '--force'], { input: value, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`vercel env add ${name} failed: ${(r.stderr || '').split('\n').slice(-3).join(' ')}`);
};

const url = SITE + '/api/stripe-webhook';
const events = ['checkout.session.completed', 'checkout.session.async_payment_succeeded',
  'checkout.session.async_payment_failed', 'checkout.session.expired', 'charge.refunded'];
const existing = (await stripe('webhook_endpoints?limit=100')).data.filter(w => w.url === url);
for (const w of existing) await stripe('webhook_endpoints/' + w.id, 'DELETE'); // secrets can't be re-read, so recreate
const body = { url, description: 'Ordering board payments' };
events.forEach((e, i) => (body[`enabled_events[${i}]`] = e));
const hook = await stripe('webhook_endpoints', 'POST', body);

let env = readFileSync('.env', 'utf8').split('\n').filter(l => !l.startsWith('STRIPE_WEBHOOK_SECRET='));
env.push('STRIPE_WEBHOOK_SECRET=' + hook.secret);
writeFileSync('.env', env.filter((l, i, a) => l || i < a.length - 1).join('\n') + '\n', { mode: 0o600 });
vercelEnv('STRIPE_SECRET_KEY', key);
vercelEnv('STRIPE_WEBHOOK_SECRET', hook.secret);
console.log(`Stripe ${mode} mode ready. Webhook → ${url}`);
console.log('Secrets saved to .env and Vercel. Redeploy to apply:  vercel deploy --prod');
