// The user "table". A real app would run a SQL query here; this demo keeps users in memory.
import { createHash } from 'node:crypto';

const USERS = [
  { id: 1, email: 'demo@example.com', name: 'Demo User', role: 'member', passwordHash: createHash('sha256').update('correct-horse').digest('hex') },
];

/** SELECT * FROM users WHERE email = ? */
export async function findUserByEmail(email) {
  await new Promise((resolve) => setTimeout(resolve, 5)); // stands in for database latency
  return USERS.find((u) => u.email === email.toLowerCase()) || null; // callers pass a validated string
}
