// One-time Stripe setup. Registers the payment webhook with Stripe, saves the webhook signing secret
// to .env and to Vercel (production), and sets the key on Vercel. Secrets are never printed.
//   Live:  STRIPE_SECRET_KEY=sk_live_/rk_live_ in .env       ->  npm run stripe:setup
//   Test:  STRIPE_TEST_SECRET_KEY=sk_test_/rk_test_ in .env  ->  npm run stripe:setup -- test
// The key needs Checkout Sessions: write, PaymentIntents: write and Webhook Endpoints: write.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const SITE = process.env.SITE_URL || 'https://orderingboard.vercel.app';
const test = process.argv.includes('test');
const KEY = test ? 'STRIPE_TEST_SECRET_KEY' : 'STRIPE_SECRET_KEY';
const HOOK = test ? 'STRIPE_TEST_WEBHOOK_SECRET' : 'STRIPE_WEBHOOK_SECRET';
const key = process.env[KEY];
if (!key || !new RegExp(`^(sk|rk)_${test ? 'test' : 'live'}_`).test(key)) {
  console.error(`Add ${KEY}=${test ? 'sk_test_' : 'sk_live_'}... to .env first (Stripe Dashboard → Developers → API keys).`);
  process.exit(1);
}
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
  'checkout.session.async_payment_failed', 'checkout.session.expired', 'charge.refunded', 'payment_intent.canceled'];
const existing = (await stripe('webhook_endpoints?limit=100')).data.filter(w => w.url === url);
for (const w of existing) await stripe('webhook_endpoints/' + w.id, 'DELETE'); // secrets can't be re-read, so recreate
const body = { url, description: 'Ordering board payments' };
events.forEach((e, i) => (body[`enabled_events[${i}]`] = e));
const hook = await stripe('webhook_endpoints', 'POST', body);

let env = readFileSync('.env', 'utf8').split('\n').filter(l => l && !l.startsWith(HOOK + '='));
env.push(HOOK + '=' + hook.secret);
writeFileSync('.env', env.join('\n') + '\n', { mode: 0o600 });
vercelEnv(KEY, key);
vercelEnv(HOOK, hook.secret);
console.log(`Stripe ${test ? 'test' : 'LIVE'} mode ready. Webhook → ${url}`);
console.log('Secrets saved to .env and Vercel. Redeploy (or push) to apply.');
