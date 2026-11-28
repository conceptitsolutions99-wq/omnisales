// The customer's address on the public form is what staff copy to reply, so one small rule checks
// it: the form shows its message under the field, and the endpoint refuses the same value with a
// 400. Empty is allowed — the field is optional.
const test = require('node:test');
const assert = require('node:assert/strict');

const emails = () => import('../src/lib/email-address.mjs');

test('an address staff can reply to is accepted, trimmed and otherwise kept', async () => {
  const { emailFor } = await emails();

  assert.deepEqual(emailFor('  you@company.com '), { ok: true, email: 'you@company.com', error: '' });
  assert.equal(emailFor('first.last+tag@sub.company.co.uk').ok, true);
  assert.equal(emailFor('buyer@example.com').email, 'buyer@example.com');
});

test('an empty field is allowed, because the address is optional', async () => {
  const { emailFor } = await emails();

  assert.deepEqual(emailFor(''), { ok: true, email: '', error: '' });
  assert.deepEqual(emailFor('   '), { ok: true, email: '', error: '' });
  assert.deepEqual(emailFor(undefined), { ok: true, email: '', error: '' });
});

test('the mistakes a person actually makes are refused', async () => {
  const { emailFor } = await emails();

  const refused = [
    'you at company.com', // spaces instead of @
    'you@company', // no domain suffix
    'you@company.', // nothing after the dot
    'you@.com', // nothing before the dot
    'you@@company.com',
    '@company.com',
    'you@company..com',
    'you@company.com, me@company.com', // two addresses in one field
    'you@company.com (work)'
  ];

  for (const typed of refused) {
    const result = emailFor(typed);
    assert.equal(result.ok, false, `${typed} should be refused`);
    assert.match(result.error, /you@company\.com/, 'the message shows the shape expected');
  }
});

test('an absurdly long address is refused with its own message', async () => {
  const { emailFor } = await emails();

  const result = emailFor(`${'a'.repeat(200)}@example.com`);
  assert.equal(result.ok, false);
  assert.match(result.error, /longer than 200/);
});
