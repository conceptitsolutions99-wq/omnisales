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
// A place in flight is part of the allowance, never an extra. The guard exists so a burst cannot
// all read the same failure count, and what it protects is the number of passwords verified in the
// window: failures already recorded plus checks still in flight can never exceed MAX_ATTEMPTS. A
// separate, larger in-flight ceiling would quietly widen a spray from eight password checks to
// sixteen. The trade is deliberate: one source sending more than eight simultaneous sign-ins has
// the extras refused with 429 even when they are correct, and the person tries again.

const freshEntry = (now) => ({ first: now, count: 0, pending: 0, emails: [] });

// An entry older than the window, or a row written by an older version, starts again
const liveEntry = (entry, now) => {
  if (!entry || !Number.isFinite(entry.first) || now - entry.first > WINDOW_MS) return freshEntry(now);
  return {
    first: entry.first,
    count: Number(entry.count) || 0,
    pending: Number(entry.pending) || 0,
    emails: Array.isArray(entry.emails) ? [...entry.emails] : []
  };
};

const entryFor = (key, now) => {
  const entry = liveEntry(attempts.get(key), now);
  attempts.set(key, entry);
  return entry;
};

const addAddress = (entry, email) => {
  const address = String(email || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 120);
  if (address && !entry.emails.includes(address) && entry.emails.length < MAX_TRACKED_ADDRESSES) {
    entry.emails.push(address);
  }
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

// A place in flight is taken before the password is checked, so a burst cannot all read the same
// failure count. The place comes out of the same eight as a recorded failure, so however a spray
// is spread in time the window verifies at most MAX_ATTEMPTS passwords. A success puts its place
// back: the failures before it still count, but its own reservation is not charged twice.
const reserveAttempt = (key) => {
  const entry = entryFor(key, Date.now());
  if (entry.count + entry.pending >= MAX_ATTEMPTS) {
    return { blocked: true, count: entry.count };
  }
  entry.pending += 1;
  return { blocked: false, count: entry.count };
};

const recordFailure = (key, email = '') => {
  const entry = entryFor(key, Date.now());
  entry.count += 1;
  entry.pending = Math.max(0, entry.pending - 1);
  addAddress(entry, email);
  return describeEntry(entry);
};

const releaseAttempt = (key) => {
  const entry = attempts.get(key);
  if (!entry) return;
  entry.pending = Math.max(0, entry.pending - 1);
  if (entry.count === 0 && entry.pending === 0) attempts.delete(key);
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

// The three calls a request makes: take a place before the password is checked, record a failure,
// or put the place back after a success. Each runs under the shared row's lock.
const reserveAttemptShared = async (key) => {
  if (!kv.configured()) return reserveAttempt(key);

  let result = { blocked: true, count: 0 };
  try {
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const now = Date.now();
      const all = pruneShared(current, now);
      const entry = liveEntry(all[key], now);
      // Recorded failures and places in flight share the allowance (see reserveAttempt)
      const blocked = entry.count + entry.pending >= MAX_ATTEMPTS;
      result = { blocked, count: entry.count };
      if (blocked) return all[key] ? all : null;
      entry.pending += 1;
      all[key] = entry;
      return all;
    });
  } catch (err) {
    console.error('Could not reserve a sign-in attempt in the shared store:', err.message);
    return reserveAttempt(key);
  }
  return result;
};

const recordFailureShared = async (key, email = '') => {
  if (!kv.configured()) return recordFailure(key, email);

  const now = Date.now();
  let result = null;
  try {
    // Under the row lock, so attempts arriving on different instances at the same moment are
    // counted together instead of each starting from the same stale count
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const all = pruneShared(current, now);
      const entry = liveEntry(all[key], now);
      entry.count += 1;
      entry.pending = Math.max(0, entry.pending - 1);
      addAddress(entry, email);
      all[key] = entry;
      result = describeEntry(entry);
      return all;
    });
  } catch (err) {
    console.error('Could not record a failed sign-in in the shared store:', err.message);
    return recordFailure(key, email);
  }

  if (!result) return recordFailure(key, email);
  mirror(key, result);
  return result;
};

// A success gives back the place it took and nothing else: the failures before it still count, so
// a wrong password is not forgotten just because the next try was right.
const releaseAttemptShared = async (key) => {
  releaseAttempt(key);
  if (!kv.configured()) return;
  try {
    await kv.update(ATTEMPTS_KEY, {}, (current) => {
      const all = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
      const entry = all[key];
      if (!entry) return null;
      const pending = Math.max(0, (Number(entry.pending) || 0) - 1);
      if ((Number(entry.count) || 0) === 0 && pending === 0) {
        delete all[key];
        return all;
      }
      all[key] = { ...entry, pending };
      return all;
    });
  } catch (err) {
    console.error('Could not give back a sign-in place in the shared store:', err.message);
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
  recordFailureShared,
  releaseAttemptShared,
  clearFailuresShared
};
