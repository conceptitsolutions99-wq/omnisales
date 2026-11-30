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

test('a rejected certificate is named in the log and answered with its fix', async () => {
  const { withDatabaseErrors } = require('../lib/api-errors');

  // The shape node's TLS layer actually raises when it does not trust the chain
  const rejected = Object.assign(new Error('self-signed certificate in certificate chain'), {
    code: 'SELF_SIGNED_CERT_IN_CHAIN'
  });
  assert.equal(kv.isCertificateError(rejected), true);
  assert.equal(kv.isCertificateError(Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })), true);
  assert.equal(kv.isCertificateError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), false);
  assert.equal(kv.isCertificateError(null), false);

  // The log line says it is a certificate problem and names the setting that ends it
  const line = kv.certificateLogLine(rejected);
  assert.match(line, /^Database certificate problem: self-signed certificate in certificate chain/);
  assert.match(line, /rotated its root/);
  assert.match(line, /DATABASE_CA_CERT/);

  const failure = kv.databaseFailureFor(rejected);
  assert.equal(failure.status, 503);
  assert.equal(failure.body.code, 'DATABASE_CERTIFICATE');

  // A route answers with the fix instead of letting the platform return a generic 500
  const res = {
    headersSent: false,
    statusCode: 0,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    }
  };
  const originalError = console.error;
  const logged = [];
  console.error = (message) => logged.push(String(message));
  try {
    await withDatabaseErrors(async () => {
      throw rejected;
    })({}, res);
  } finally {
    console.error = originalError;
  }

  assert.equal(res.statusCode, 503);
  assert.equal(res.body.code, 'DATABASE_CERTIFICATE');
  assert.match(res.body.error, /certificate/i);
  assert.match(res.body.error, /DATABASE_CA_CERT/);
  assert.match(res.body.error, /DATABASE_SSL_VERIFY=off/, 'the temporary way out is named');
  assert.equal(logged.length, 1, 'the failure is logged once');
  assert.match(logged[0], /Database certificate problem/);

  // Every other error stays the caller\u2019s, not dressed up as a certificate failure
  await assert.rejects(
    () =>
      withDatabaseErrors(async () => {
        throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
      })({}, res),
    /relation does not exist/
  );
});
