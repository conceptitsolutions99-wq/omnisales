// POST /api/auth/login — verifies credentials on the server and starts a signed session.
const auth = require('../../lib/auth-core');
const store = require('../../lib/user-store');
const signinNotify = require('../../lib/signin-notify');
const signinFailures = require('../../lib/signin-failures');

const { withDatabaseErrors } = require('../../lib/api-errors');

const routeHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST.' });
  }

  if (!process.env.AUTH_SECRET) {
    return res.status(503).json({
      error: 'Sign-in is not configured. Add AUTH_SECRET to the environment, then redeploy.'
    });
  }

  const ip = (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || 'unknown';

  // An address that is already over the limit is refused from the shared row alone, so a spray
  // cannot make every blocked request pay for a locked write.
  if (await auth.throttledShared(ip)) {
    return res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' });
  }

  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  // Taking a place *is* the attempt: it is incremented before the password is checked, so a burst
  // cannot all read the same count and a parallel spray cannot verify more passwords than a
  // sequential one. It also keeps a wrong password to one shared-store transaction for the whole
  // request, which is the case a spray repeats. A correct password refunds its own attempt
  // afterwards; a source sending more than eight sign-ins at once has the extras answered with
  // 429, even when they are correct.
  const slot = await auth.reserveAttemptShared(ip, email);
  if (slot.blocked) {
    return res.status(429).json({ error: 'Too many sign-in attempts. Wait a few minutes and try again.' });
  }

  let account;
  try {
    account = await auth.resolveAccount(email);
  } catch (err) {
    // A request that dies before it can be answered gives its place back, so a failing store
    // cannot hold places and lock an address out
    await auth.releaseAttemptShared(ip);
    throw err;
  }
  const suspended = Boolean(account) && account.status === 'Suspended';
  // The password is still checked for a suspended account: a correct one proves the credential
  // was never revoked, which is exactly what the admin needs to hear about
  const passwordMatches = Boolean(account) && store.verifyPassword(password, account.passwordHash);
  const passwordOk = passwordMatches && !suspended;

  // Same answer for an unknown account and a wrong password
  if (!account || suspended || !passwordOk) {
    // The attempt was already counted when its place was taken, so a wrong password writes nothing
    // more here: this answer is what the admission transaction returned
    const attempt = slot;

    // A run of wrong passwords for a single account is the per-account alert's business. This one
    // covers the other shape: one source trying many addresses, which that alert cannot see. The
    // attempt that reaches the limit reports every address the IP tried, and no password.
    // One person mistyping repeatedly is handled by the per-account alert, not the IP spray
    // alert. Require at least three distinct addresses before notifying about an IP throttle.
    if (attempt.tripped && attempt.distinctAccounts >= 3) {
      await signinNotify.notifyThrottledIp({
        ip,
        emails: attempt.emails,
        distinctAccounts: attempt.distinctAccounts,
        attempts: attempt.count,
        first: attempt.first,
        req
      });
    }

    // A suspended account signing in with its real password means a former employee (or whoever
    // holds their credential) can keep trying; the suspension refuses entry, not the password
    if (suspended && passwordMatches) {
      await signinNotify.notifySuspendedSignIn({ account, ip, at: Date.now(), req });
    }

    // A run of wrong passwords for a real account is what the admin hears about. Unknown
    // addresses, suspended accounts and correct passwords are not counted, and the alert
    // carries no password material in either direction.
    if (account && !suspended && !passwordOk) {
      const failure = await signinFailures.recordFailure(account.email, { ip });
      if (failure.shouldAlert) {
        await signinNotify.notifyFailedSignIns({
          account,
          req,
          ip,
          attempts: failure.count,
          at: failure.lastAt
        });
      }
    }

    return res.status(401).json({ error: 'Email or password is incorrect.' });
  }

  await auth.releaseAttemptShared(ip, email);
  await signinFailures.clearFailures(account.email);
  // The admin is told when a staff account signs in. The note is best effort: its own failures
  // are swallowed so a mail problem can never keep someone out of the workspace.
  await signinNotify.notifySignIn({ account, req });
  res.setHeader('Set-Cookie', auth.cookieFor(req, auth.createSession(account)));
  return res.status(200).json({
    ok: true,
    user: { ...store.publicUser(account), mustChangePassword: Boolean(account.mustChangePassword) }
  });
};

module.exports = withDatabaseErrors(routeHandler);
