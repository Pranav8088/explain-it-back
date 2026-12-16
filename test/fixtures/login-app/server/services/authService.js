// Login rules: find the user, check the password, issue a signed token.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { findUserByEmail } from '../db/userRepository.js';

const SECRET = 'harbor-demo-signing-secret';

export async function authenticate(email, password) {
  // TEST-ONLY BUG SWITCH, not product code. HARBOR_BUG=drop-email simulates a refactor that forgets to pass the email on: the
  // lookup is built without it, so findUserByEmail gets undefined and fails one method later. test/e2e/autopilot.e2e.mjs uses it
  // to prove the autopilot finds the method that dropped the field. Unset (the default), this is the normal login.
  const lookup = process.env.HARBOR_BUG === 'drop-email' ? { password } : { email, password };
  const user = await findUserByEmail(lookup.email);
  if (!user || !passwordMatches(password, user.passwordHash)) return { ok: false };
  return { ok: true, token: issueToken(user), sessionId: randomBytes(8).toString('hex'), user: { id: user.id, name: user.name, role: user.role } };
}

function passwordMatches(password, expectedHash) {
  const given = createHash('sha256').update(password).digest();
  return timingSafeEqual(given, Buffer.from(expectedHash, 'hex'));
}

/** A small signed token (header.payload.signature, HS256). */
function issueToken(user) {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: user.id, role: user.role, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
