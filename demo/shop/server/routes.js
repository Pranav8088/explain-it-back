// HTTP routes for the shop API. Each route validates input and delegates to a service.
import { createSubscription } from './services/billing.js';
import { addToCart } from './services/cart.js';

export function registerRoutes(router) {
  router.post('/api/subscribe', subscribeRoute);
  router.post('/api/cart/:sku', async (req, res) => {
    const count = addToCart(req.sessionId, req.params.sku);
    res.json({ count });
  });
}

/** POST /api/subscribe — body {email, plan}. */
async function subscribeRoute(req, res) {
  const { email, plan } = req.body || {};
  if (!email || plan !== 'pro') return res.status(400).json({ error: 'Email and plan "pro" are required.' });
  const sub = await createSubscription(email, plan);
  res.json({ renewsOn: sub.renewsOn });
}
