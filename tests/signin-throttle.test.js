process.env.DATABASE_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');

const auth = require('../lib/auth-core');
const notify = require('../lib/signin-notify');

const NOW = Date.parse('2026-11-20T10:00:00.000Z');

// What a wrong password costs: taking its place, before the password is checked, is the whole
// attempt - there is no second write afterwards
const fail = (ip, email) => auth.reserveAttemptShared(ip, email);

// No database is configured here, so the shared calls take the memory fallback they use in
// production when the store is missing. A route can only reach the shared entry points.
test('one IP trying many accounts trips the throttle and carries the addresses', async () => {
  const ip = '198.51.100.41';
  const emails = Array.from({ length: 8 }, (_, index) => `spray.${index}@example.com`);

  let last = null;
  for (const email of emails) last = await fail(ip, email);

  assert.equal(last.count, 8);
  assert.equal(last.tripped, true, 'the eighth attempt is the one that trips the limit');
  assert.equal(last.distinctAccounts, 8);
  assert.equal(await auth.throttledShared(ip), true);
  assert.deepEqual([...last.emails].sort(), [...emails].sort(), 'every address it tried is listed');
  assert.ok(last.first > 0, 'the window start travels with the alert');
});

test('the alert fires once per window, not on every later attempt', async () => {
  const ip = '198.51.100.42';
  let last = null;
  for (let index = 0; index < 8; index += 1)
    last = await fail(ip, `once.${index}@example.com`);
  assert.equal(last.tripped, true);

  const later = await fail(ip, 'later@example.com');
  assert.equal(later.blocked, true, 'the window is closed, so the later attempt is not checked');
  assert.equal(later.count, 8, 'a refused attempt is not counted again');
});

test('a repeat of the same address is listed once and counts as one account', async () => {
  const ip = '198.51.100.43';
  let last = null;
  for (let index = 0; index < 8; index += 1) last = await fail(ip, 'repeat@example.com');

  assert.deepEqual(last.emails, ['repeat@example.com']);
  assert.equal(last.distinctAccounts, 1);
  // login.js requires three distinct addresses before sending the IP spray alert
  assert.ok(last.distinctAccounts < 3);
});

test('the notice names the IP, failed attempts, distinct account count and addresses, no password', () => {
  const notice = notify.buildThrottledIpNotice({
    ip: '203.0.113.77',
    emails: ['one@example.com', 'two@example.com'],
    distinctAccounts: 2,
    attempts: 8,
    first: NOW - 60_000,
    at: NOW,
    device: 'curl/8.0'
  });

  assert.equal(notice.subject, 'Sign-in throttle: 203.0.113.77');
  assert.match(notice.text, /IP: 203\.0\.113\.77/);
  assert.match(notice.text, /Failed attempts in the window: 8/);
  assert.match(notice.text, /Distinct accounts hit: 2/);
  assert.match(notice.text, /First attempt: Fri, 20 Nov 2026 09:59:00 GMT/);
  assert.match(notice.text, /Last attempt: Fri, 20 Nov 2026 10:00:00 GMT/);
  assert.match(notice.text, /Accounts it tried:\n- one@example\.com\n- two@example\.com/);
  assert.match(notice.text, /neither the attempted passwords nor the correct one is in this message/);
  assert.doesNotMatch(notice.text, /Password:/i);
  assert.doesNotMatch(notice.text, /hunter2/);
});

test('a newline in an address cannot inject extra alert lines', () => {
  const notice = notify.buildThrottledIpNotice({
    ip: '203.0.113.78',
    emails: ['spray@example.com\nBcc: attacker@example.com'],
    distinctAccounts: 1,
    attempts: 8,
    at: NOW
  });

  assert.doesNotMatch(notice.text, /\nbcc:/i);
  assert.match(notice.text, /- spray@example\.com bcc: attacker@example\.com\n/);
});

test('the module exposes the shared throttle calls and not the per-instance counter', () => {
  // A handler that called the memory trio directly would count per instance, so a spray spread over
  // instances would slip through. Only the shared entry points may be reachable from outside.
  const throttleExports = Object.keys(auth)
    .filter((name) => /throttl|attempt|failures/i.test(name))
    .sort();

  assert.deepEqual(throttleExports, [
    'clearFailuresShared',
    'releaseAttemptShared',
    'reserveAttemptShared',
    'throttledShared'
  ]);

  for (const name of ['throttled', 'recordFailure', 'clearFailures', 'reserveAttempt', 'releaseAttempt']) {
    assert.equal(name in auth, false, `${name} stays private to the module`);
  }
});
