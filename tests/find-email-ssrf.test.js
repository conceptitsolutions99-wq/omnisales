// The email lookup fetches a website the app was handed. That fetch must never reach the network
// the server sits in: a name can resolve to 127.0.0.1 or cloud metadata, and a public page can
// redirect there.
process.env.DATABASE_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');

const { findEmails, isPrivateAddress, isPublicHost, normaliseUrl } = require('../lib/find-email');

test('loopback, private and link-local addresses are refused', () => {
  const blocked = [
    '127.0.0.1',
    '127.1.2.3',
    '10.0.0.5',
    '172.16.4.4',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '::1',
    'fe80::1',
    'fd00::1',
    'fc00::1',
    '::ffff:127.0.0.1'
  ];

  for (const address of blocked) {
    assert.equal(isPrivateAddress(address), true, `${address} must be treated as internal`);
  }

  for (const address of ['93.184.216.34', '8.8.8.8', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateAddress(address), false, `${address} is a public address`);
  }
});

test('the address bar refuses internal hosts and anything that is not http(s)', () => {
  assert.equal(normaliseUrl('http://127.0.0.1:8080/admin'), null);
  assert.equal(normaliseUrl('http://localhost/'), null);
  assert.equal(normaliseUrl('http://intranet.local/'), null);
  assert.equal(normaliseUrl('file:///etc/passwd'), null);
  assert.equal(normaliseUrl('javascript:alert(1)'), null);
  assert.equal(normaliseUrl('ftp://example.com/'), null);
  assert.equal(isPublicHost('localhost'), false);
  assert.equal(isPublicHost('10.1.1.1'), false);

  const publicUrl = normaliseUrl('example.com/contact');
  assert.equal(publicUrl.href, 'https://example.com/contact', 'a bare host still becomes https');
});

test('looking up an internal page reports an error instead of fetching it', async () => {
  const result = await findEmails('http://169.254.169.254/latest/meta-data/');
  assert.equal(result.emails.length, 0);
  assert.match(result.error, /not a public http\(s\) URL/);
});
