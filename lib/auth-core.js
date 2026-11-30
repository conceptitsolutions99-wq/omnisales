// Server-side authentication. Accounts come from the admin-managed store; a single
// bootstrap admin can also be supplied through ADMIN_EMAIL/ADMIN_PASSWORD so a fresh
// deployment is never locked out.
const crypto = require('crypto');
const store = require('./user-store');
const kv = require('./kv-store');

const COOKIE_NAME = 'cit_session';
const SESSION_TTL_SECONDS = 12 * 60 * 60;

const secret = () => process.env.AUTH_SECRET || '';

/* ─────────────────────────────  accounts  ───────────────────────────── */

// The bootstrap admin's salt is derived from the email so the hash is stable across instances
const bootstrapSalt = (email) =>
  crypto
    .createHash('sha256')
    .update(`bootstrap:${String(email).toLowerCase()}`)
    .digest('hex')
    .slice(0, 32);

const bootstrapAccount = (email) => {
  const adminEmail = process.env.ADMIN_EMAIL;
  const adminPassword = process.env.ADMIN_PASSWORD;
  if (!adminEmail || !adminPassword) return null;
  if (
    String(email || '')
      .trim()
      .toLowerCase() !== adminEmail.toLowerCase()
  )
    return null;

  return {
    id: 'bootstrap-admin',
    name: process.env.ADMIN_NAME || 'Administrator',
    email: adminEmail,
    role: 'Admin',
    status: 'Active',
    mustChangePassword: false,
    permissions: { leads: true, dialler: true, analytics: true, followups: true, admin: true },
    passwordHash: store.hashPassword(adminPassword, bootstrapSalt(adminEmail))
  };
};

// A profile saved by the person themselves overrides the name and outreach title on the account,
// for the bootstrap admin as well as for admin-created staff
const resolveAccount = async (email) => {
  const account = (await store.findUser(email)) || bootstrapAccount(email);
  if (!account) return null;

  const profile = await store.findProfile(account.email);
  if (!profile) return account;

  return {
    ...account,
    name: profile.name || account.name,
    title: profile.title || account.title || account.role
  };
};

const findAccount = async (email) => {
  const account = await resolveAccount(email);
  return account ? store.publicUser(account) : null;
};

/* ─────────────────────────────  sessions  ───────────────────────────── */

const sign = (payload) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  return `${body}.${mac}`;
};

const readToken = (token) => {
  if (!token || !secret()) return null;
  const [body, mac] = token.split('.');
  if (!body || !mac) return null;

  const expected = crypto.createHmac('sha256', secret()).update(body).digest('base64url');
  const given = Buffer.from(mac);
  const want = Buffer.from(expected);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch (err) {
    return null;
  }
};

const isHttps = (req) =>
  (req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim() === 'https' || Boolean(req.socket?.encrypted);

const cookieFor = (req, token, maxAge = SESSION_TTL_SECONDS) =>
  `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${isHttps(req) ? '; Secure' : ''}`;

const parseCookies = (req) => {
  const header = req.headers?.cookie || '';
  const out = {};
  header.split(';').forEach((part) => {
    const index = part.indexOf('=');
    if (index < 1) return;
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  });
  return out;
};

// The version lets an admin kill sessions that are already in a browser: suspending an account
// bumps it, and a re-created account starts on a random one, so a cookie from the deleted
// account can never open its replacement. Accounts that predate the field count as zero.
const versionOf = (account) => account?.sessionVersion ?? 0;

const createSession = (account) =>
  sign({
    sub: account.email,
    ver: versionOf(account),
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
  });

// A cookie is only a claim: every request re-reads the account, so a deleted or suspended
// employee loses access immediately instead of when the twelve hours run out. The current
// account also supplies the role and permissions, so an admin change applies on the next call.
const getSession = async (req) => {
  const payload = readToken(parseCookies(req)[COOKIE_NAME]);
  if (!payload || !payload.sub) return null;

  const account = await resolveAccount(payload.sub);
  if (!account) return null;
  if (String(account.status || 'Active') !== 'Active') return null;
  if (versionOf(account) !== (payload.ver ?? 0)) return null;

  const publicAccount = store.publicUser(account);
  return {
    email: account.email,
    name: account.name,
    title: account.title || publicAccount.title,
    role: account.role,
    mustChange: Boolean(account.mustChangePassword),
    permissions: publicAccount.permissions
  };
};

const isAdmin = (session) => Boolean(session) && (session.role === 'Admin' || Boolean(session.permissions?.admin));

// Admin and analyst review every employee's customer replies and forms; an agent sees only
// the responses to their own outreach.
const isReviewer = (session) =>
  isAdmin(session) || session?.role === 'Analyst' || Boolean(session?.permissions?.analytics);

const requireSession = async (req, res) => {
  const session = await getSession(req);
  if (!session) {
    res.status(401).json({ error: 'Sign in to continue.' });
    return null;
  }
  return session;
};

// Everything except the password change (and sign-out) waits until the temp password is replaced
const requireActiveSession = async (req, res) => {
  const session = await requireSession(req, res);
  if (!session) return null;
  if (session.mustChange) {
    res.status(403).json({ error: 'Set a new password to continue.', code: 'PASSWORD_CHANGE_REQUIRED' });
    return null;
  }
  return session;
};

/* ─────────────────────────  login throttling  ───────────────────────── */

// The counter lives in the shared key/value row, not in this instance's memory: a password spray
// spread over several serverless instances is still eight attempts. The map below mirrors the
// shared count for the synchronous view and is the fallback when the database is not configured
// or cannot be reached, so a database outage never turns the throttle off.
const attempts = new Map();
const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 8;
// The addresses are kept, never the password: the pattern worth reporting is one source trying
// many accounts, which a per-account alert never sees. The list is capped so a spray cannot grow
// without bound; duplicates collapse so the message stays readable.
const MAX_TRACKED_ADDRESSES = 25;
// One row holds every address in the window; it is pruned on each write so a spray from many
// sources cannot make the row grow without bound.
const ATTEMPTS_KEY = 'omnisales:signin-attempts';
const MAX_SHARED_ENTRIES = 500;
// An attempt is counted when its place is taken, before the password is checked, so the count is
// the number of passwords this source has had verified in the window. That is what keeps a
// parallel spray to eight checks and also what keeps a wrong password to one transaction: the
// admission. Only a correct password refunds its own attempt, and that refund is the second
// transaction a successful sign-in costs. The trade is deliberate: more than eight simultaneous
// sign-ins from one source has the extras refused with 429 even when they are correct.
//
// This replaced a separate MAX_IN_FLIGHT = 16, a ceiling on places that had not failed yet. Because
// a place cost nothing against the allowance until it failed, one burst could have sixteen
// passwords verified before the failure count reached eight and closed the window - twice the
// guesses the allowance exists to permit, and none of it visible in the count while it happened.
// It must not come back as a bigger number or as a "concurrency limit": any ceiling above
// MAX_ATTEMPTS reopens the same hole. Eight is the ceiling, a ninth simultaneous sign-in is
// answered with 429 (tests/signin-throttle-login.test.js pins that), and a wrong guess costs one
// transaction because the admission that checked it is the charge.

const freshEntry = (now) => ({ first: now, count: 0, emails: [] });

// An entry older than the window, or a row written by an older version, starts again
const liveEntry = (entry, now) => {
  if (!entry || !Number.isFinite(entry.first) || now - entry.first > WINDOW_MS) return freshEntry(now);
  return {
    first: entry.first,
    count: Number(entry.count) || 0,
    // `pending` is read by nothing now: a row written just before this deploys may still carry it,
    // and ignoring it only forgets places that were never charged anyway
    emails: Array.isArray(entry.emails) ? [...entry.emails] : []
  };
};

const entryFor = (key, now) => {
  const entry = liveEntry(attempts.get(key), now);
  attempts.set(key, entry);
  return entry;
};

const cleanAddress = (email) =>
  String(email || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120);

const addAddress = (entry, email) => {
  const address = cleanAddress(email);
  if (address && !entry.emails.includes(address) && entry.emails.length < MAX_TRACKED_ADDRESSES) {
    entry.emails.push(address);
  }
};

// A refunded attempt takes its address with it, so the list an alert carries is the addresses that
// are still being tried, not the one that just signed in successfully
const removeAddress = (entry, email) => {
  const address = cleanAddress(email);
  if (!address) return;
  const index = entry.emails.indexOf(address);
  if (index !== -1) entry.emails.splice(index, 1);
};

// The result says whether this attempt is the one that reached the limit, so a single alert per
// window is sent instead of one per later attempt, and it carries the addresses tried so far. It
// also says whether this attempt is past the allowance, which is what refuses it before its
// password is checked.
const describeEntry = (entry) => ({
  count: entry.count,
  tripped: entry.count === MAX_ATTEMPTS,
  blocked: entry.count > MAX_ATTEMPTS,
  emails: [...entry.emails],
  distinctAccounts: entry.emails.length,
  first: entry.first
});

const throttled = (key) => entryFor(key, Date.now()).count >= MAX_ATTEMPTS;

// Taking a place is the whole cost of a wrong password: the count is incremented before the
// password is checked, so one request makes one shared-store transaction on the failure path. The
// result tells the route whether this admission reached the limit, which is where the spray alert
// is decided, and carries the addresses tried so far.
const reserveAttempt = (key, email = '') => {
  const entry = entryFor(key, Date.now());
  if (entry.count >= MAX_ATTEMPTS) return { blocked: true, count: entry.count };
  entry.count += 1;
  addAddress(entry, email);
  return { ...describeEntry(entry), blocked: false };
};

// Only a correct password refunds, and it gives back only its own attempt: the failures before it
// stay counted, so a wrong password is not forgotten just because the next try was right. A
// request that dies between taking its place and this call leaves its attempt spent, which is the
// safe way for it to fail.
const releaseAttempt = (key, email = '') => {
  const entry = attempts.get(key);
  if (!entry) return;
  entry.count = Math.max(0, entry.count - 1);
  removeAddress(entry, email);
  if (entry.count === 0) attempts.delete(key);
};

const clearFailures = (key) => attempts.delete(key);

/* The shared row is the real counter; these three are what the login route calls. The memory
   trio above stays private on purpose: a route that called it directly would count per instance
   and a spray spread over instances would slip past, so the only reachable entry points are the
   shared ones, which fall back to memory themselves when the store is unconfigured or down. */

const pruneShared = (current, now) => {
  const all = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
  return Object.fromEntries(
    Object.entries(all)
      .filter(([, entry]) => entry && Number.isFinite(entry.first) && now - entry.first <= WINDOW_MS)
      .sort((a, b) => b[1].first - a[1].first)
      .slice(0, MAX_SHARED_ENTRIES)
  );
};

const mirror = (key, entry) => attempts.set(key, { first: entry.first, count: entry.count, emails: [...entry.emails] });

const throttledShared = async (key) => {
  if (!kv.configured()) return throttled(key);
  try {
    const all = await kv.read(ATTEMPTS_KEY, {});
    const entry = liveEntry(all && typeof all === 'object' ? all[key] : null, Date.now());
    mirror(key, entry);
    return entry.count >= MAX_ATTEMPTS;
  } catch (err) {
    console.error('Could not read sign-in attempts from the shared store:', err.message);
    return throttled(key);
  }
};

// The two calls a request makes, each one transaction on the shared row: take a place before the
// password is checked, and give it back only if the password was right. Under the row lock, so
// attempts arriving on different instances at the same moment are counted together instead of each
// starting from the same stale count.
const reserveAttemptShared = async (key, email = '') => {
  if (!kv.configured()) return reserveAttempt(key, email);

  let result = { blocked: true, count: 0 };
  try {
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const now = Date.now();
      const all = pruneShared(current, now);
      const entry = liveEntry(all[key], now);
      if (entry.count >= MAX_ATTEMPTS) {
        // A refused attempt writes nothing: once a source is stopped, every later request in the
        // burst costs a read (the pre-check in the route), not another turn at the row lock
        result = { blocked: true, count: entry.count };
        return all[key] ? all : null;
      }
      entry.count += 1;
      addAddress(entry, email);
      all[key] = entry;
      result = { ...describeEntry(entry), blocked: false };
      return all;
    });
  } catch (err) {
    console.error('Could not reserve a sign-in attempt in the shared store:', err.message);
    return reserveAttempt(key, email);
  }
  if (!result.blocked) mirror(key, result);
  return result;
};

// A correct password refunds its own attempt: the count drops by one, the address goes with it, and
// the failures before it stay counted. This is the only path that costs a second transaction.
const releaseAttemptShared = async (key, email = '') => {
  releaseAttempt(key, email);
  if (!kv.configured()) return;
  try {
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const all = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      const entry = all[key];
      if (!entry) return null;
      const count = Math.max(0, (Number(entry.count) || 0) - 1);
      if (count === 0) {
        delete all[key];
        return all;
      }
      const emails = Array.isArray(entry.emails)
        ? entry.emails.filter((address) => address !== cleanAddress(email))
        : [];
      all[key] = { ...entry, count, emails };
      return all;
    });
  } catch (err) {
    console.error('Could not give back a sign-in attempt in the shared store:', err.message);
  }
};

const clearFailuresShared = async (key) => {
  clearFailures(key);
  if (!kv.configured()) return;
  try {
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const all = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      if (!all[key]) return null;
      delete all[key];
      return all;
    });
  } catch (err) {
    console.error('Could not clear sign-in attempts in the shared store:', err.message);
  }
};

module.exports = {
  COOKIE_NAME,
  SESSION_TTL_SECONDS,
  resolveAccount,
  findAccount,
  createSession,
  getSession,
  requireSession,
  requireActiveSession,
  isAdmin,
  isReviewer,
  cookieFor,
  throttledShared,
  reserveAttemptShared,
  releaseAttemptShared,
  clearFailuresShared
};
