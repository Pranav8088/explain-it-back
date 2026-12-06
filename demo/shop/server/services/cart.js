// Cart kept in memory per session. Real apps would use Redis with a 7 day expiry.
const carts = new Map();

export function addToCart(sessionId, sku) {
  const cart = carts.get(sessionId) || [];
  cart.push(sku);
  carts.set(sessionId, cart);
  return cart.length;
}
