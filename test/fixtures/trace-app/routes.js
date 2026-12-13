const orders = require('./services/orders');
const { numbers } = require('./lib/numbers');

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

async function getOrder({ params }) {
  const order = await orders.findOrder(params.id);
  if (!order) throw httpError(404, 'no such order');
  return order;
}

async function createOrder({ body }) {
  if (!body.sku) throw httpError(400, 'sku is required');
  const order = await orders.placeOrder(body);
  const { formatTotal } = await import('./lib/format.mjs');
  return { id: order.id, total: formatTotal(order.cents) };
}

async function failing() {
  return orders.summarize(null); // throws a TypeError inside the service
}

async function slow({ query }) {
  await orders.pause(Number(query.get('ms')) || 30);
  return { ok: true };
}

async function viaGenerator() {
  return { values: [...numbers()] };
}

const routes = [
  { method: 'GET', path: '/api/orders/:id', handler: getOrder },
  { method: 'POST', path: '/api/orders', handler: createOrder },
  { method: 'GET', path: '/api/fail', handler: failing },
  { method: 'GET', path: '/api/slow', handler: slow },
  { method: 'GET', path: '/api/gen', handler: viaGenerator },
];

module.exports = { routes };
