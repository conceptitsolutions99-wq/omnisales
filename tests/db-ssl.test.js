// The database connection must verify the server, not just encrypt it. Supabase's certificates
// chain to a Supabase root that Node does not trust on its own, so the pool ships that root; these
// tests pin the settings and the escape hatch that keeps a root rotation from becoming an outage.
const test = require('node:test');
const assert = require('node:assert/strict');

const kv = require('../lib/kv-store');

const certCount = (ca) => (String(ca).match(/BEGIN CERTIFICATE/g) || []).length;

test('by default the server is verified against the Supabase roots', () => {
  const ssl = kv.sslConfigFor({});
  assert.equal(ssl.rejectUnauthorized, true);
  assert.equal(certCount(ssl.ca), 2, 'both published Supabase roots are trusted');
});

test('DATABASE_CA_CERT replaces the bundle, as PEM or base64', () => {
  const pem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
  const fromPem = kv.sslConfigFor({ DATABASE_CA_CERT: pem });
  assert.equal(fromPem.rejectUnauthorized, true);
  assert.equal(fromPem.ca, pem);

  // A single-line base64 value is what the Vercel variable editor produces
  const fromBase64 = kv.sslConfigFor({ DATABASE_CA_CERT: Buffer.from(pem).toString('base64') });
  assert.equal(fromBase64.ca, pem);

  // A value that carries no certificate is ignored rather than trusted
  const junk = kv.sslConfigFor({ DATABASE_CA_CERT: 'not-a-certificate' });
  assert.equal(certCount(junk.ca), 2);
});

test('DATABASE_SSL_VERIFY=off is the only way to skip verification, and it warns', () => {
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (message) => warnings.push(String(message));
  try {
    const ssl = kv.sslConfigFor({ DATABASE_SSL_VERIFY: 'off' });
    assert.equal(ssl.rejectUnauthorized, false);
    assert.equal(ssl.ca, undefined);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /DATABASE_SSL_VERIFY=off/);

  // Anything other than an explicit "off" keeps verification on
  assert.equal(kv.sslConfigFor({ DATABASE_SSL_VERIFY: 'on' }).rejectUnauthorized, true);
  assert.equal(kv.sslConfigFor({ DATABASE_SSL_VERIFY: '' }).rejectUnauthorized, true);
});

test('an sslmode in the connection string cannot downgrade the pool', () => {
  const withParams =
    'postgresql://omnisales_app.abc123:secret@aws-0-eu-central-1.pooler.supabase.com:5432/postgres?sslmode=require&sslrootcert=/tmp/x.pem&uselibpqcompat=true';
  const url = new URL(kv.connectionStringFor(withParams));
  assert.equal(url.port, '6543', 'still moved to the transaction pooler');
  assert.equal(url.searchParams.get('sslmode'), null);
  assert.equal(url.searchParams.get('sslrootcert'), null);
  assert.equal(url.searchParams.get('uselibpqcompat'), null);
  assert.equal(url.username, 'omnisales_app.abc123', 'credentials survive');

  // A URL with no SSL parameters is returned exactly as given
  const plain = 'postgresql://user:pass@127.0.0.1:5432/omnisales';
  assert.equal(kv.connectionStringFor(plain), plain);
});
