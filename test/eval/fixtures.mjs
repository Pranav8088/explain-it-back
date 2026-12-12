// Labelled repositories for the knowledge-engine evaluation.
// LOGIN_APP: a layered login flow (the example from the requirements) plus an unrelated feature and decoys.

export const LOGIN_APP = {
  'web/login.html': `<!doctype html>
<form id="login-form" aria-label="Sign in">
  <input id="email" name="email" placeholder="Email">
  <input id="password" name="password" type="password" placeholder="Password">
  <button id="login-btn" data-testid="login-submit">Log in</button>
</form>
<script src="login.js"></script>
`,
  'web/login.js': `// Login page: sends the credentials to the API and stores the session token.
import { saveToken } from './session.js';

/** Reads the form and asks the server to sign the user in. */
async function handleLogin(event) {
  event.preventDefault();
  const email = document.getElementById('email').value;
  const password = document.getElementById('password').value;
  const res = await fetch('/api/login', { method: 'POST', body: JSON.stringify({ email, password }) });
  const data = await res.json();
  if (res.ok) saveToken(data.token);
}

document.getElementById('login-btn').addEventListener('click', handleLogin);
`,
  'web/session.js': `export function saveToken(token) {
  localStorage.setItem('token', token);
}
`,
  'web/profile.js': `// Profile page: unrelated to login.
async function loadProfile() {
  const res = await fetch('/api/profile', { method: 'GET' });
  return res.json();
}
document.getElementById('profile').addEventListener('click', loadProfile);
`,
  'server/app.js': `import express from 'express';
import { authRouter } from './routes/auth.js';
const app = express();
app.use(requestLogger);
app.use('/api', authRouter);

function requestLogger(req, res, next) {
  next();
}
`,
  'server/routes/auth.js': `import { Router } from 'express';
import { rateLimit } from '../middleware/rateLimit.js';
import { loginController } from '../controllers/authController.js';
import { profileController } from '../controllers/profileController.js';
export const authRouter = Router();
authRouter.post('/login', rateLimit, loginController);
authRouter.get('/profile', profileController);
`,
  'server/middleware/rateLimit.js': `const hits = new Map();
export function rateLimit(req, res, next) {
  const n = (hits.get(req.ip) || 0) + 1;
  hits.set(req.ip, n);
  if (n > 10) return res.status(429).json({ error: 'slow down' });
  next();
}
`,
  'server/controllers/authController.js': `import { authenticate } from '../services/authService.js';

/** POST /api/login: checks the credentials and returns a session token. */
export async function loginController(req, res) {
  const { email, password } = req.body;
  const token = await authenticate(email, password);
  if (!token) return res.status(401).json({ error: 'Invalid credentials' });
  res.json({ token });
}
`,
  'server/controllers/profileController.js': `import { findUserById } from '../repositories/userRepository.js';
export async function profileController(req, res) {
  res.json(await findUserById(req.userId));
}
`,
  'server/services/authService.js': `import { findUserByEmail } from '../repositories/userRepository.js';
import { verifyPassword } from './passwordService.js';
import { signToken } from './tokenService.js';

export async function authenticate(email, password) {
  const user = await findUserByEmail(email);
  if (!user || !(await verifyPassword(password, user.passwordHash))) return null;
  return signToken({ sub: user.id });
}
`,
  'server/services/passwordService.js': `import bcrypt from 'bcrypt';
export async function verifyPassword(plain, hash) {
  return bcrypt.compare(plain, hash);
}
`,
  'server/services/tokenService.js': `import jwt from 'jsonwebtoken';
export function signToken(claims) {
  return jwt.sign(claims, process.env.JWT_SECRET, { expiresIn: '1h' });
}
`,
  'server/repositories/userRepository.js': `import { db } from '../db.js';
export async function findUserByEmail(email) {
  return db.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
}
export async function findUserById(id) {
  return db.query('SELECT id, email FROM users WHERE id = $1', [id]);
}
`,
  'server/db.js': `import pg from 'pg';
export const db = new pg.Pool({ connectionString: process.env.DATABASE_URL });
`,
  'db/schema.sql': `CREATE TABLE users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL
);
`,
  'package.json': JSON.stringify({ name: 'login-app', dependencies: { express: '^4', pg: '^8', bcrypt: '^5', jsonwebtoken: '^9' } }, null, 2),
  'docs/adr/0002-jwt-sessions.md': `# 2. JWT sessions

## Decision
\`signToken\` issues short-lived JWTs (1 hour) so the API stays stateless.
`,
  // Decoys: same function names in unrelated places.
  'scripts/seed.js': `function authenticate() { return 'seed-only'; }\nfunction run() { return authenticate(); }\n`,
  'admin/tools.js': `function authenticate() { return 'admin'; }\n`,
};

/** Queries with the entities a correct answer must be built from (recall) and must not pull in (precision). */
export const QUERIES = [
  {
    repo: 'login', question: 'What happens when I click Log in?', element: { id: 'login-btn', testId: 'login-submit', text: 'Log in' },
    expect: ['handleLogin', 'POST /login', 'loginController', 'authenticate', 'findUserByEmail', 'verifyPassword', 'signToken', 'rateLimit'],
    stages: { ui_entry: 'verified', event_handler: 'verified', api_request: 'inferred', backend_route: 'inferred', middleware: 'verified', data_access: 'verified' },
    forbid: ['loadProfile', 'profileController', 'findUserById'],
  },
  { repo: 'login', question: 'How does login work?', expect: ['loginController', 'authenticate', 'findUserByEmail', 'verifyPassword', 'signToken'], forbid: ['loadProfile', 'profileController'] },
  { repo: 'login', question: 'Where are passwords verified?', expect: ['verifyPassword'], forbid: ['loadProfile'] },
  { repo: 'login', question: 'How is the session token created?', expect: ['signToken'], forbid: ['loadProfile'] },
  { repo: 'login', question: 'Which code reads the users table?', expect: ['findUserByEmail', 'findUserById'], forbid: ['saveToken'] },
  {
    repo: 'shop', question: 'What happens when I click Subscribe?', element: { id: 'sub', testId: 'subscribe-button', text: 'Subscribe' },
    expect: ['handleSubscribe', 'POST /api/subscribe', 'subscribeRoute', 'createSubscription', 'findActiveSubscription', 'insertSubscription'],
    stages: { ui_entry: 'verified', event_handler: 'verified', api_request: 'verified', backend_route: 'verified', data_access: 'inferred' },
    forbid: ['handleAddToCart', 'addToCart'],
  },
  { repo: 'shop', question: 'How does adding to the cart work?', expect: ['handleAddToCart', 'addToCart'], forbid: ['createSubscription'] },
  { repo: 'shop', question: 'How are welcome emails sent?', expect: ['WelcomeMailer.send_welcome', 'render_welcome'], forbid: ['handleSubscribe'] },
  { repo: 'shop', question: 'How is the quantum flux capacitor calibrated?', expect: [], forbid: [], unanswerable: true },
];

/** Relationships whose correct label is known: the engine must not overstate any of them. */
export const EDGE_LABELS = [
  { repo: 'login', from: 'sym:scripts/seed.js#run', type: 'CALLS', name: 'authenticate', want: 'verified', note: 'same-file definition exists' },
  { repo: 'login', from: 'sym:server/services/authService.js#authenticate', type: 'CALLS', name: 'verifyPassword', want: 'verified' },
  { repo: 'login', from: 'sym:web/login.js#handleLogin', type: 'REQUESTS', name: 'POST /api/login', want: 'inferred', note: 'router mounted under /api: suffix match' },
  { repo: 'shop', from: 'sym:public/app.js#handleAddToCart', type: 'REQUESTS', name: 'ANY /api/cart/', want: 'inferred', note: 'method not readable' },
];
