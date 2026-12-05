// The origin guard, exercised through the routes rather than the helper: with APP_ORIGIN unset a
// request that arrives on a foreign Host must not build a customer link at all, while a customer's
// own submission is still saved - the note is what is skipped, not the answer.
process.env.DATABASE_URL = '';
process.env.AUTH_SECRET = 'origin-guard-test';
// A transport is configured so the email route gets past "sending is not configured" and reaches
// the origin check. Nothing is sent: the guard refuses first.
process.env.SMTP_USER = 'sender@example.com';
process.env.SMTP_PASS = 'app-password';
process.env.MAIL_FROM = 'Concept IT Solutions <sender@example.com>';
delete process.env.APP_ORIGIN;
delete process.env.VERCEL_URL;
delete process.env.VERCEL_BRANCH_URL;
delete process.env.VERCEL_PROJECT_PRODUCTION_URL;

const test = require('node:test');
const assert = require('node:assert/strict');

// The outreach send touches SMTP, which must never reach the network in a test. The handler builds
// its transport when it loads, so the mock has to be in place before it is required.
const nodemailer = require('nodemailer');
nodemailer.createTransport = () => ({
  sendMail: async () => ({ messageId: 'msg-origin-ok' })
});

const emailsHandler = require('../api/emails');
const requirementsHandler = require('../api/requirements');
const requirementsStore = require('../lib/requirements-store');
const users = require('../lib/user-store');
const auth = require('../lib/auth-core');
const notify = require('../lib/requirements-notify');
const { ORIGIN_ERROR } = require('../lib/app-origin');

const FOREIGN_HOST = 'attacker.example';

const response = () => {
  const result = { status: 0, body: null };
  const res = {
    headersSent: false,
    setHeader: () => {},
    status(code) {
      result.status = code;
      return res;
    },
    json(body) {
      result.body = body;
      result.status = result.status || 200;
      return res;
    }
  };
  return { res, result };
};

// A signed-in admin, so the route gets past the session check and reaches the origin guard
const signIn = async () => {
  const email = `origin.guard.${Date.now()}.${Math.random().toString(36).slice(2, 7)}@example.com`;
  await users.createUser({
    name: 'Origin Guard',
    email,
    role: 'Admin',
    permissions: { leads: true, dialler: true, analytics: true, followups: true, admin: true }
  });
  // A new account must change its temporary password first; this clears that so the session is active
  await users.setPassword(email, 'OriginGuard!2026');
  const account = await users.findUser(email);
  return { email, cookie: `cit_session=${auth.createSession(account)}` };
};

test('an outreach email to a foreign Host is refused before anything is sent', async () => {
  const who = await signIn();
  try {
    const { res, result } = response();
    await emailsHandler(
      {
        method: 'POST',
        url: '/api/emails',
        headers: { host: FOREIGN_HOST, cookie: who.cookie },
        body: { to: 'lead@example.com', subject: 'Your website', body: 'Hello from Concept IT.' }
      },
      res
    );

    assert.equal(result.status, 503);
    assert.equal(result.body.error, ORIGIN_ERROR);
  } finally {
    await users.deleteUser(who.email);
  }
});

test('minting a requirements link on a foreign Host is refused', async () => {
  const who = await signIn();
  const before = await requirementsStore.listVisible({ email: who.email, role: 'Admin', permissions: {} }, true);
  try {
    const { res, result } = response();
    await requirementsHandler(
      {
        method: 'POST',
        url: '/api/requirements',
        headers: { host: FOREIGN_HOST, cookie: who.cookie },
        body: { action: 'link', type: 'website', leadName: 'Aitken Legal' }
      },
      res
    );

    assert.equal(result.status, 503);
    assert.equal(result.body.error, ORIGIN_ERROR);
    assert.equal(result.body.link, undefined, 'no link is handed back');

    const after = await requirementsStore.listVisible({ email: who.email, role: 'Admin', permissions: {} }, true);
    assert.equal(after.length, before.length, 'the refused request created no form');
  } finally {
    await users.deleteUser(who.email);
  }
});

test('a customer submission on a foreign Host still saves, and skips the note', async () => {
  const { request: opened } = await requirementsStore.createOrReuseRequest({
    type: 'website',
    leadId: `lead-origin-${Date.now()}`,
    leadEmail: '',
    leadName: 'Aitken Legal',
    company: 'Aitken Legal',
    agent: 'Sarah',
    agentEmail: 'sarah@example.com'
  });

  const calls = [];
  const original = notify.notifySubmission;
  notify.notifySubmission = async (args) => {
    calls.push(args);
    return { sent: true };
  };

  try {
    const { res, result } = response();
    await requirementsHandler(
      {
        method: 'POST',
        url: '/api/requirements',
        headers: { host: FOREIGN_HOST },
        body: {
          token: opened.token,
          details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100' },
          answers: { features: ['Contact form'] }
        }
      },
      res
    );

    assert.equal(result.status, 200);
    assert.equal(result.body.ok, true);
    assert.equal(result.body.notified, false, 'no note is sent with a link to an untrusted host');
    assert.equal(calls.length, 0, 'the notification was never called');

    const saved = await requirementsStore.getRequest(opened.token);
    assert.equal(saved.details.fullName, 'Aitken Legal', 'the answers are saved anyway');
    assert.equal(saved.answers.features[0], 'Contact form');
    assert.ok(saved.submittedAt, 'the submission is recorded');
  } finally {
    notify.notifySubmission = original;
    await requirementsStore.deleteRequests([opened.token]);
  }
});

test('with a trusted origin an outreach send and a minted link succeed, and a submission notifies', async () => {
  const previousOrigin = process.env.APP_ORIGIN;
  process.env.APP_ORIGIN = 'https://omnisales.test';
  const who = await signIn();
  try {
    // 1. an outreach send is not refused by the origin guard
    const { res, result } = response();
    await emailsHandler(
      {
        method: 'POST',
        url: '/api/emails',
        headers: { host: 'attacker.example', cookie: who.cookie },
        body: { to: 'lead@example.com', subject: 'Your website', body: 'Hello from Concept IT.' }
      },
      res
    );

    assert.equal(result.status, 200, 'the outreach send succeeds when the origin is trusted');
    assert.equal(result.body.ok, true);

    // 2. minting a requirements link succeeds and returns a link
    const { res: res2, result: result2 } = response();
    await requirementsHandler(
      {
        method: 'POST',
        url: '/api/requirements',
        headers: { host: 'attacker.example', cookie: who.cookie },
        body: { action: 'link', type: 'website', leadName: 'Aitken Legal' }
      },
      res2
    );

    assert.equal(result2.status, 200, 'minting a link succeeds when the origin is trusted');
    assert.ok(result2.body.link?.url, 'a link is handed back');
    const token = result2.body.link.token;

    // 3. the submitted form still notifies when the origin is trusted
    const calls = [];
    const original = notify.notifySubmission;
    notify.notifySubmission = async (args) => {
      calls.push(args);
      return { sent: true };
    };
    try {
      const { res: res3, result: result3 } = response();
      await requirementsHandler(
        {
          method: 'POST',
          url: '/api/requirements',
          headers: { host: 'attacker.example' },
          body: {
            token,
            details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100' },
            answers: { features: ['Contact form'] }
          }
        },
        res3
      );

      assert.equal(result3.status, 200);
      assert.equal(result3.body.notified, true, 'the note goes out when the origin is trusted');
      assert.equal(calls.length, 1, 'notifySubmission was called');
    } finally {
      notify.notifySubmission = original;
      await requirementsStore.deleteRequests([token]);
    }
  } finally {
    await users.deleteUser(who.email);
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
  }
});
