// Billing: subscriptions and charges. See docs/adr/0001-idempotent-subscriptions.md.
import { findActiveSubscription, insertSubscription } from '../db/store.js';

const PRICES = { pro: 1000 }; // cents per month

/**
 * Starts a subscription, or returns the existing one so a retried request never charges twice.
 */
export async function createSubscription(email, plan) {
  const existing = findActiveSubscription(email);
  if (existing) return existing;
  await chargeCard(email, PRICES[plan], `sub:${email}:${plan}`);
  const renewsOn = new Date(Date.now() + 30 * 864e5).toISOString().slice(0, 10);
  return insertSubscription({ email, plan, renewsOn });
}

// Pretend payment provider call. The idempotency key makes retries safe on the provider side too.
async function chargeCard(email, cents, idempotencyKey) {
  return { ok: true, email, cents, idempotencyKey };
}
