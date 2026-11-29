// The public POST is written by whoever holds the link. The endpoint keeps only the fields the
// form shows, each capped, and refuses a burst of submissions because every one of them emails the
// agent and the admin.
process.env.DATABASE_URL = '';
delete process.env.REQUIREMENTS_NOTIFY_EMAIL;
delete process.env.ADMIN_EMAIL;

const test = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../api/requirements');
const store = require('../lib/requirements-store');
const kv = require('../lib/kv-store');

const KEY = 'omnisales:requirement-requests';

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

test('a hand-written body cannot add fields or unbounded text to the stored request', async () => {
  const token = await openForm();
  const { res, result } = response();

  await handler(
    request({
      token,
      details: {
        fullName: '  Aitken\u0000 Legal  ',
        company: 'Aitken Legal',
        phone: '+1 416 555 0100',
        description: 'x'.repeat(6000),
        walletAddress: 'attacker-controlled-extra-field'
      },
      answers: { features: ['Contact form'] }
    }),
    res
  );

  assert.equal(result.status, 200);
  const stored = await store.getRequest(token);

  assert.equal(stored.details.fullName, 'Aitken Legal', 'control characters and padding are gone');
  assert.equal(stored.details.description.length, 4000, 'the long text is capped, not refused');
  assert.equal(stored.details.walletAddress, undefined, 'a field the form does not show is dropped');

  await store.deleteRequests([token]);
});

test('a second submission straight after the first is refused', async () => {
  const token = await openForm();
  const first = response();
  await handler(request({ token, details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100' }, answers: {} }), first.res);
  assert.equal(first.result.status, 200);

  const second = response();
  await handler(request({ token, details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100' }, answers: {} }), second.res);

  assert.equal(second.result.status, 429, 'the link is not a mail relay');
  assert.match(second.result.body.error, /just submitted/i);

  const stored = await store.getRequest(token);
  assert.equal(stored.submitCount, 1, 'the refused second post changed nothing');

  await store.deleteRequests([token]);
});

test('a form that has used its submissions stops accepting more', async () => {
  const token = await openForm();

  // Stand in for nine earlier submissions without waiting out the gap
  await kv.update(KEY, {}, (all) => {
    const current = all && typeof all === 'object' && !Array.isArray(all) ? all : {};
    current[token] = { ...current[token], submitCount: 10, submittedAt: new Date(0).toISOString() };
    return current;
  });

  const { res, result } = response();
  await handler(request({ token, details: { fullName: 'Aitken Legal', phone: '+1 416 555 0100' }, answers: {} }), res);

  assert.equal(result.status, 429);
  assert.match(result.body.error, /maximum number of times/i);

  await store.deleteRequests([token]);
});
