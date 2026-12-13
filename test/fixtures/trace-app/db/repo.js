const rows = [{ id: 1, sku: 'pro-1', cents: 1000, owner: 'seed' }];

async function insertOrder(row) {
  await new Promise((r) => setTimeout(r, 5)); // pretend I/O
  const saved = { ...row, id: rows.length + 1 };
  rows.push(saved);
  return saved;
}

async function selectOrder(id) {
  await new Promise((r) => setTimeout(r, 2));
  return rows.find((r) => r.id === id) || null;
}

module.exports = { insertOrder, selectOrder };
