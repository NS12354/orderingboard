// Test mode vs live mode for the menu and ordering integrations.
// INTEGRATIONS_MODE=live  -> real webhook URLs, live Stripe key.
// anything else (default) -> test mode: built-in mock workflows (api/mock/*) and the Stripe TEST key.
// Real customer payments are only accepted when a real ordering workflow is connected, so a live card is
// never charged for an order no restaurant will receive.
export const SITE = () => (process.env.PUBLIC_BASE_URL || 'https://orderingboard.vercel.app').replace(/\/$/, '');
export const isLive = () => process.env.INTEGRATIONS_MODE === 'live';

export const stripeKey = test => (test ? process.env.STRIPE_TEST_SECRET_KEY : process.env.STRIPE_SECRET_KEY) || '';
export const stripeWebhookSecrets = () => [process.env.STRIPE_WEBHOOK_SECRET, process.env.STRIPE_TEST_WEBHOOK_SECRET].filter(Boolean);

export function orderingWebhook() {
  const live = isLive();
  return {
    live,
    url: live ? process.env.ORDERING_WEBHOOK_URL : (process.env.ORDERING_WEBHOOK_URL_TEST || `${SITE()}/api/mock/ordering`),
    secret: process.env.ORDERING_WEBHOOK_SECRET || '',
  };
}
export function menuWebhook() {
  const live = isLive();
  return {
    live,
    url: live ? process.env.MENU_WEBHOOK_URL : (process.env.MENU_WEBHOOK_URL_TEST || `${SITE()}/api/mock/menu`),
    secret: process.env.MENU_WEBHOOK_SECRET || '',
  };
}

// ORDERING_METHOD=manual: paid orders go to the dashboard's "Orders to place" queue and staff place them on the
// restaurant's site by hand; the card is charged only after they enter the restaurant's confirmation.
export const orderingMethod = () => (process.env.ORDERING_METHOD === 'manual' ? 'manual' : 'webhook');

export function paymentsStatus() {
  const test = !isLive();
  const key = stripeKey(test);
  const hook = orderingWebhook();
  const keyOk = test ? /^(sk|rk)_test_/.test(key) : /^(sk|rk)_live_/.test(key);
  const secretOk = test ? !!process.env.STRIPE_TEST_WEBHOOK_SECRET : !!process.env.STRIPE_WEBHOOK_SECRET;
  return {
    enabled: keyOk && secretOk && (orderingMethod() === 'manual' || (!!hook.url && !!hook.secret)),
    mode: test ? 'test' : 'live',
    ordering: orderingMethod(),
  };
}

export const servicePct = () => {
  const n = Number(process.env.SERVICE_FEE_PCT ?? 0.10);
  return Number.isFinite(n) && n >= 0 && n <= 0.3 ? n : 0.10;
};

export const markup = () => {
  const n = Number(process.env.ENTREE_MARKUP ?? 2);
  return Number.isFinite(n) && n >= 0 && n <= 20 ? Math.round(n * 100) / 100 : 2;
};
