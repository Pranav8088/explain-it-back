// Small helpers shared by the knowledge engine.
import { createHash } from 'node:crypto';

export const sha = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 32);
export const toPosix = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
export const now = () => new Date().toISOString();
export const json = (v) => (v == null ? null : JSON.stringify(v));
export const parse = (s, fallback = null) => { if (s == null) return fallback; try { return JSON.parse(s); } catch { return fallback; } };

/** Identifier-aware terms: "createSubscription(user_id)" -> create subscription createsubscription user id user_id. */
export function splitTerms(text, { keepWhole = true, max = 6000 } = {}) {
  const out = [];
  for (const raw of String(text || '').match(/[A-Za-z_$][\w$]*|\d+/g) || []) {
    if (out.length >= max) break;
    const word = raw.replace(/\$/g, '');
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(/[\s_]+/)
      .map((t) => t.toLowerCase())
      .filter((t) => t.length > 1);
    out.push(...parts);
    if (keepWhole && parts.length > 1) out.push(word.toLowerCase());
  }
  return out;
}

const STOP = new Set('a an the is are was were be been to of in on for and or not it this that these those what how why when where which who whom does do did can could should would will shall i you we my me our your with from by as at about into over explain tell show work works working there here its get gets set use used uses using make made please happen happens happening happened page screen step steps end flow trace whole full code me us they them their if then than so also just only some any all each every via per let lets want need know understand describe walk through click clicks clicking clicked press pressed tap tapped button buttons'.split(' '));

/** Question words that carry meaning (stop words and fillers removed). */
export function queryTerms(text) {
  return splitTerms(text, { keepWhole: true }).filter((t) => !STOP.has(t));
}

/** Rough token estimate for budgeting (code averages ~3.5 characters per token across common tokenizers). */
export const estimateTokens = (text) => Math.ceil(String(text || '').length / 3.5);

/** Small code-concept lexicon: words that mean the same thing in code and in questions. */
export const CONCEPTS = {
  auth: 'login logins logon log_in signin sign_in authenticate authentication authenticated auth authn authz credential credentials password passwords passwd session sessions token tokens jwt oauth sso logout signout sign_out bearer',
  signup: 'signup sign_up register registration registering onboarding onboard enroll',
  payment: 'pay payment payments checkout charge charges charging billing bill invoice invoices subscription subscriptions subscribe subscribed stripe card price pricing plan plans refund',
  cart: 'cart carts basket bag add_to_cart',
  user: 'user users account accounts profile profiles member members customer customers',
  email: 'email emails mail mailer smtp notification notifications notify sendgrid welcome',
  storage: 'database db store stores storage persist persistence repository repositories dao model models table tables sql query queries insert inserted update delete orm record records row rows',
  search: 'search searching lookup filter filters find query',
  error: 'error errors exception exceptions fail failure failed catch throw retry retries',
  config: 'config configuration configure settings setting env environment option options',
  upload: 'upload uploads attachment attachments image images file_upload multipart',
  http: 'api endpoint endpoints route routes routing request requests http fetch handler handlers controller controllers middleware',
  test: 'test tests spec specs assert expect mock mocks fixture fixtures',
  ui: 'button buttons click clicked form forms input submit submitted modal dialog component components view views render',
};
const CONCEPT_OF = new Map();
for (const [concept, words] of Object.entries(CONCEPTS)) for (const w of words.split(' ')) CONCEPT_OF.set(w, concept);
export const conceptOf = (term) => CONCEPT_OF.get(term) || null;
export const conceptWords = (concept) => (CONCEPTS[concept] || '').split(' ').filter(Boolean);

export const TEST_FILE = /(^|\/)(tests?|__tests__|spec|specs|e2e|cypress|playwright|fixtures?|mocks?)\/|[._-](test|spec)\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rb|exs?)$/i;
export const GENERATED_FILE = /\.gen\.|\.generated\.|(^|\/)(generated|gen|__generated__)\/|_pb2(_grpc)?\.py$|\.pb\.go$|\.g\.dart$|\.designer\.cs$/i;

/** Runs `fn` over items in batches, yielding to the event loop between them. */
export async function inBatches(items, size, fn) {
  for (let i = 0; i < items.length; i += size) await fn(items.slice(i, i + size), i);
}
