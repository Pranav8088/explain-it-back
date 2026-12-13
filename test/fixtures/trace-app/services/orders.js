const repo = require('../db/repo');

async function placeOrder(input) {
  const priced = priceFor(input.sku, input.qty || 1);
  return repo.insertOrder({ sku: input.sku, cents: priced, owner: input.owner });
}

function priceFor(sku, qty) {
  const unit = sku.startsWith('pro-') ? 1000 : 250;
  return unit * qty;
}

async function findOrder(id) {
  return repo.selectOrder(Number(id));
}

function summarize(order) {
  return `order ${order.id} costs ${order.cents}`; // TypeError when order is null
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = { placeOrder, findOrder, summarize, pause };
