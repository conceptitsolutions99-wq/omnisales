// A send takes one slot from the team's shared allowance before it touches SMTP, and gives it back
// only if the message never left. This pins both halves: a failure while composing the message
// hands the slot back, and a delivered message keeps it spent, so the limiter cannot be talked out
// of a send it actually made.
process.env.DATABASE_URL = '';
process.env.GMAIL_USER = 'outreach@example.com';
process.env.GMAIL_APP_PASSWORD = 'app password';
process.env.APP_ORIGIN = 'https://omnisales.test';
process.env.AUTH_SECRET = 'test-secret-for-unsubscribe-links';

const test = require('node:test');
const assert = require('node:assert/strict');

const pacing = require('../lib/send-pacing');
const deliverability = require('../lib/mail-deliverability');
const auth = require('../lib/auth-core');
const contactGuard = require('../lib/contact-guard');
const suppression = require('../lib/suppression-store');
const nodemailer = require('nodemailer');

// The handler is one serverless function that builds its transport when it loads, so everything
// that would reach the network or the shared store is replaced before it is required.
const reserved = [];
const released = [];
let smtpAttempts = 0;
let footerFails = false;

const realReserve = pacing.reserve;
pacing.reserve = async () => {
  const stamp = 1_760_000_000_000 + reserved.length;
  reserved.push(stamp);
  return { ok: true, stamp, remaining: 59, limit: 60 };
};
pacing.release = async (stamp) => {
  released.push(stamp);
};
pacing.status = async () => ({ remaining: 59, limit: 60 });
pacing.messageFor = () => 'refused';

auth.requireActiveSession = async () => ({
  name: 'Sarah',
  email: 'sarah@example.com',
  permissions: { leads: true, dialler: true, admin: false }
});
contactGuard.findConflict = async () => null;
contactGuard.findUnansweredReply = async () => null;
suppression.findSuppressed = async () => null;

nodemailer.createTransport = () => ({
  sendMail: async () => {
    smtpAttempts += 1;
    return { messageId: `msg-${smtpAttempts}` };
  }
});

// The footer is built after the slot is reserved and before SMTP: a throw here is a message that
// never left, which is exactly the failure the release has to cover.
const realWithFooter = deliverability.withFooter;
deliverability.withFooter = (copy, options) => {
  if (footerFails) throw new Error('The unsubscribe footer could not be built.');
  return realWithFooter(copy, options);
};

const handler = require('../api/emails');

const response = () => {
  const result = { status: 0, body: null };
  const res = {
    setHeader: () => {},
    status(code) {
      result.status = code;
      return res;
    },
    json(body) {
      result.body = body;
      return res;
    }
  };
  return { res, result };
};

const request = () => ({
  method: 'POST',
  url: '/api/emails',
  headers: { host: 'omnisales.test' },
  body: {
    to: 'owner@example.biz',
    subject: 'A website for your shop',
    body: 'Hello there',
    sentBy: 'Sarah'
  }
});

const reset = () => {
  reserved.length = 0;
  released.length = 0;
  smtpAttempts = 0;
  footerFails = false;
};

test('a send that fails while being composed hands its slot back', async () => {
  reset();
  footerFails = true;
  const { res, result } = response();

  await handler(request(), res);

  assert.equal(reserved.length, 1, 'the send reserved one slot');
  assert.deepEqual(released, [reserved[0]], 'the reservation is released, not left to expire');
  assert.equal(smtpAttempts, 0, 'nothing reached SMTP');
  assert.equal(result.status, 502);
});

test('a delivered message keeps its slot spent', async () => {
  reset();
  const { res, result } = response();

  await handler(request(), res);

  assert.equal(reserved.length, 1);
  assert.equal(smtpAttempts, 1, 'the message went out');
  assert.deepEqual(released, [], 'a slot is never handed back for a send that happened');
  assert.equal(result.status, 200);
});

test('a refused reservation is not released, because it never took a slot', async () => {
  reset();
  pacing.reserve = async () => ({ ok: false, reason: 'spacing', retryAfterSeconds: 12, remaining: 0 });
  const { res, result } = response();

  await handler(request(), res);

  assert.deepEqual(released, [], 'a refusal has no slot to give back');
  assert.equal(smtpAttempts, 0);
  assert.equal(result.status, 429);
  assert.equal(result.body.reason, 'spacing');

  pacing.reserve = realReserve;
});
