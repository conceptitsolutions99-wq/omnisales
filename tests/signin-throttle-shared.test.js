// The per-IP attempt counter has to be shared, not held in one serverless instance's memory: a
// password spray that lands on eight different instances must still be stopped. The key/value
// store is stood in for here, so the second "instance" below starts with an empty map and can
// only answer from the shared row.
process.env.DATABASE_URL = 'postgres://shared-throttle-test';
process.env.AUTH_SECRET = 'test-auth-secret';

const test = require('node:test');
const assert = require('node:assert/strict');

const kv = require('../lib/kv-store');

const row = { value: {} };

kv.configured = () => true;
kv.read = async (key, fallback) => (row.value === undefined || row.value === null ? fallback : row.value);
// The real update is a locked transaction, so calls are run one after another here as well: that
// serialisation is what makes simultaneous attempts take consecutive slots
let updates = Promise.resolve();
// How many transactions a request has made, so a test can hold the route to one per wrong password
let updatesSeen = 0;
kv.update = (key, fallback, mutator) => {
  const run = async () => {
    updatesSeen += 1;
    const current = row.value === undefined || row.value === null ? fallback : row.value;
    const next = await mutator(current, { read: async (otherKey, otherFallback = null) => otherFallback });
    if (next !== null && next !== undefined) row.value = next;
    return next;
  };
  updates = updates.then(run, run);
  return updates;
};

// A fresh module is a fresh instance: its in-memory map starts empty
const newInstance = () => {
  delete require.cache[require.resolve('../lib/auth-core')];
  return require('../lib/auth-core');
};

const emails = (count) => Array.from({ length: count }, (_, index) => `spray.${index}@example.com`);

// What a wrong password costs: taking its place, before the password is checked, is the whole
// attempt - there is no second write afterwards
const fail = (instance, key, email) => instance.reserveAttemptShared(key, email);

test('attempts recorded on one instance throttle a second instance', async () => {
  row.value = {};
  const first = newInstance();

  let last = null;
  for (const email of emails(8)) last = await fail(first, '198.51.100.201', email);

  assert.equal(last.count, 8);
  assert.equal(last.tripped, true);
  assert.equal(row.value['198.51.100.201'].count, 8, 'the count is in the shared row');
  assert.equal(row.value['198.51.100.201'].emails.length, 8);

  // This instance has never seen an attempt, so the answer can only come from the shared row
  const second = newInstance();
  assert.equal(await second.throttledShared('198.51.100.201'), true);
  assert.equal(await second.throttledShared('198.51.100.202'), false, 'another address is untouched');
});

test('seven on one instance plus one on another reaches the limit', async () => {
  row.value = {};
  const first = newInstance();
  const second = newInstance();

  for (const email of emails(7)) await fail(first, '198.51.100.211', email);
  assert.equal(await second.throttledShared('198.51.100.211'), false);

  const eighth = await fail(second, '198.51.100.211', 'spray.7@example.com');
  assert.equal(eighth.count, 8);
  assert.equal(eighth.tripped, true, 'the eighth attempt trips it wherever it arrives');
  assert.equal(await first.throttledShared('198.51.100.211'), true);
});

test('a successful sign-in clears the shared count for that address only', async () => {
  row.value = {};
  const instance = newInstance();

  for (const email of emails(4)) await fail(instance, '198.51.100.221', email);
  await fail(instance, '198.51.100.222', 'other@example.com');

  await instance.clearFailuresShared('198.51.100.221');
  assert.equal(row.value['198.51.100.221'], undefined);
  assert.equal(row.value['198.51.100.222'].count, 1);
  assert.equal(await newInstance().throttledShared('198.51.100.221'), false);
});

test('the window is per address and old counts do not carry over', async () => {
  row.value = {};
  const instance = newInstance();

  // An entry stamped outside the five-minute window is treated as no entry at all
  row.value = {
    '198.51.100.231': { first: Date.now() - 6 * 60 * 1000, count: 9, emails: ['stale@example.com'] }
  };
  assert.equal(await instance.throttledShared('198.51.100.231'), false);

  const fresh = await fail(instance, '198.51.100.231', 'fresh@example.com');
  assert.equal(fresh.count, 1);
  assert.deepEqual(fresh.emails, ['fresh@example.com']);
});

test('an unreachable database falls back to this instance, never to no throttle', async () => {
  row.value = {};
  const instance = newInstance();
  const originalUpdate = kv.update;
  const originalRead = kv.read;
  const originalError = console.error;
  // Both the read and the write fail, the way an unreachable database fails them
  kv.update = async () => {
    throw new Error('database is down');
  };
  kv.read = async () => {
    throw new Error('database is down');
  };
  console.error = () => {};
  try {
    let last = null;
    for (const email of emails(8)) last = await fail(instance, '198.51.100.241', email);

    assert.equal(last.count, 8);
    assert.equal(last.tripped, true);
    assert.equal(await instance.throttledShared('198.51.100.241'), true, 'the memory fallback still counts');
  } finally {
    kv.update = originalUpdate;
    kv.read = originalRead;
    console.error = originalError;
  }
});

test('a burst takes its places before any password is checked, and the allowance bounds them', async () => {
  row.value = {};
  const instance = newInstance();

  // Eight places are the window's whole allowance: the ninth arrival is refused before its password
  // is checked. Nothing has failed yet, so the count of admitted attempts is the only thing between
  // a parallel spray and more than eight password checks.
  const places = await Promise.all(
    Array.from({ length: 9 }, () => instance.reserveAttemptShared('198.51.100.251'))
  );
  assert.equal(places.filter((place) => place.blocked).length, 1, 'the ninth place is refused');
  assert.equal(row.value['198.51.100.251'].count, 8, 'the places are counted as attempts');

  for (let index = 0; index < 8; index += 1) await instance.releaseAttemptShared('198.51.100.251');
  assert.equal(row.value['198.51.100.251'], undefined, 'every place is given back');
  assert.equal(await instance.throttledShared('198.51.100.251'), false, 'successes spent nothing');
});

test('a success gives back its own place, not the failures before it', async () => {
  row.value = {};
  const instance = newInstance();

  for (const email of emails(7)) await fail(instance, '198.51.100.252', email);
  assert.equal(row.value['198.51.100.252'].count, 7);

  await instance.reserveAttemptShared('198.51.100.252', 'agent@example.com');
  await instance.releaseAttemptShared('198.51.100.252', 'agent@example.com');

  assert.equal(row.value['198.51.100.252'].count, 7, 'the seven failures are still there');
  assert.equal(await instance.throttledShared('198.51.100.252'), false, 'still under the allowance');

  const eighth = await fail(instance, '198.51.100.252', 'last@example.com');
  assert.equal(eighth.tripped, true, 'the eighth failure trips it as before');
});

test('a wrong password costs one transaction, a correct one two', async () => {
  row.value = {};
  const instance = newInstance();
  const key = '198.51.100.253';

  updatesSeen = 0;
  await instance.reserveAttemptShared(key, 'spray@example.com');
  assert.equal(updatesSeen, 1, 'the admission is the whole failure path');

  updatesSeen = 0;
  await instance.reserveAttemptShared(key, 'agent@example.com');
  await instance.releaseAttemptShared(key, 'agent@example.com');
  assert.equal(updatesSeen, 2, 'a correct password also refunds its own attempt');

  assert.equal(row.value[key].count, 1, 'only the wrong password is still counted');
  assert.deepEqual(row.value[key].emails, ['spray@example.com'], 'the refund takes its own address with it');
});
