// POST /api/login: turns the HTTP request into a call to the auth service and the result back into an HTTP response.
import { authenticate } from '../services/authService.js';

export async function loginController(req, res) {
  const { email, password } = req.body;
  const result = await authenticate(email, password);
  if (!result.ok) {
    // One message for "no such user" and "wrong password", so attackers cannot find out which emails exist.
    return res.status(401).json({ error: 'Invalid email or password' });
  }
  res.setHeader('x-session-id', result.sessionId);
  res.json({ token: result.token, user: result.user });
}
