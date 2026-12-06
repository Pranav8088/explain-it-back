// In-memory "database". Swap for SQL in production; keep the same function names.
const subscriptions = [];

export function findActiveSubscription(email) {
  return subscriptions.find((s) => s.email === email && s.active) || null;
}

export function insertSubscription(row) {
  const saved = { ...row, active: true, id: subscriptions.length + 1 };
  subscriptions.push(saved);
  return saved;
}
