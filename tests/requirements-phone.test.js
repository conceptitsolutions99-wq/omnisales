// The requirements form checks the customer's number in the browser, so a POST written by hand
// could store anything it liked. The endpoint applies the same rule itself: an unusable number is
// refused with a 400 and nothing is saved, and a usable one is stored in the international form
// WhatsApp opens.
process.env.DATABASE_URL = '';
delete process.env.REQUIREMENTS_NOTIFY_EMAIL;
delete process.env.ADMIN_EMAIL;

const test = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../api/requirements');
const store = require('../lib/requirements-store');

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

const request = (body) => ({
  method: 'POST',
  url: '/api/requirements',
  headers: { host: 'localhost' },
  body
});

const openForm = async () => {
  const { request: opened } = await store.createOrReuseRequest({
    type: 'website',
    leadId: `lead-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    leadEmail: '',
    leadName: 'Aitken Legal',
    company: 'Aitken Legal',
    agent: 'Sarah',
    agentEmail: 'sarah@example.com'
  });
  return opened.token;
};

test('a hand-crafted post with only a country code is refused and saves nothing', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(request({ token, details: { name: 'Aitken Legal', phone: '+20' }, answers: {} }), res);

  assert.equal(result.status, 400, 'the number is refused at the door');
  assert.match(result.body.error, /digits after \+20/i);

  const stored = await store.getRequest(token);
  assert.equal(Boolean(stored.submittedAt), false, 'nothing was saved for the customer');
  assert.equal(stored.details?.phone ?? '', '', 'the refused number was not written down');

  await store.deleteRequests([token]);
});

test('a posted number is stored the way WhatsApp opens it', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(
    request({
      token,
      details: { fullName: 'Aitken Legal', phone: '0020 010 1234 5678' },
      answers: { features: ['Contact form'] }
    }),
    res
  );

  assert.equal(result.status, 200);
  const stored = await store.getRequest(token);
  assert.equal(stored.details.phone, '+201012345678', 'the trunk zero is dropped and the code kept');
  assert.equal(stored.details.fullName, 'Aitken Legal');

  await store.deleteRequests([token]);
});

test('a hand-crafted post with a malformed email is refused and saves nothing', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(
    request({ token, details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100', email: 'you at company.com' }, answers: {} }),
    res
  );

  assert.equal(result.status, 400, 'the address is refused at the door');
  assert.match(result.body.error, /email address/i);

  const stored = await store.getRequest(token);
  assert.equal(Boolean(stored.submittedAt), false, 'nothing was saved for the customer');

  await store.deleteRequests([token]);
});

test('a posted email is stored trimmed', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(
    request({ token, details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100', email: '  buyer@example.com ' }, answers: {} }),
    res
  );

  assert.equal(result.status, 200);
  const stored = await store.getRequest(token);
  assert.equal(stored.details.email, 'buyer@example.com');

  await store.deleteRequests([token]);
});

test('a hand-crafted post with no phone at all is refused and saves nothing', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(request({ token, details: { fullName: 'Aitken Legal' }, answers: {} }), res);

  assert.equal(result.status, 400, 'the form requires a number, so the endpoint does too');
  assert.equal(result.body.error, 'Phone / WhatsApp is required.', 'the wording the form uses');

  const stored = await store.getRequest(token);
  assert.equal(Boolean(stored.submittedAt), false, 'nothing was saved for the customer');

  await store.deleteRequests([token]);
});
