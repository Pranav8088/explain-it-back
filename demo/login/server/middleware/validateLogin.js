// Rejects a login request that is missing its email or password before any real work happens.
export async function validateLogin(req, res, next) {
  const { email, password } = req.body || {};
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }
  await next();
}
