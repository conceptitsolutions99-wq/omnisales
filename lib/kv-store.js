// One tiny key/value table in Postgres (Supabase) is all this app needs to keep accounts,
// sent-message attribution and reply assignments between requests.
// DATABASE_URL is the only setting; without it the app keeps state in memory, which is fine
// locally but not shared between serverless instances.
//
// Supabase's session pooler (port 5432) allows only about 15 clients per project, and every warm
// serverless instance keeps its own pool, so a burst of instances can take every slot. When that
// happens reads fail and the app reports an empty team - which looks like a password problem, not
// a database one. The transaction pooler on 6543 multiplexes many clients onto the same backends
// and is the mode Supabase documents for serverless, so a Supabase pooler URL is moved to it here.
// DB_POOL_MODE=session keeps the old port; anything else (a local database, a direct host, an
// explicit port) is left exactly as it was given.
const { Pool } = require('pg');
const supabaseCa = require('./supabase-ca');

const TRANSACTION_PORT = '6543';
const SESSION_PORT = '5432';
const POOLER_HOST = /(^|\.)pooler\.supabase\.com$/i;

const connectionString = () => process.env.DATABASE_URL || '';
const configured = () => Boolean(connectionString());

const isSupabasePooler = (hostname) => POOLER_HOST.test(String(hostname || ''));

// TLS settings that the driver would otherwise take from the URL are dropped: the certificate in
// this deployment is what decides whether the server is verified, and sslmode=require in a
// connection string means "encrypt but do not verify" to most drivers
const SSL_PARAMS = /[?&](sslmode|sslrootcert|sslcert|sslkey|uselibpqcompat)=/i;
const withoutSslParams = (value) => {
  if (!SSL_PARAMS.test(value)) return value;
  try {
    const url = new URL(value);
    for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(key);
    return url.toString();
  } catch (err) {
    return value;
  }
};

const connectionStringFor = (raw = connectionString()) => {
  const value = String(raw || '').trim();
  if (!value) return '';
  const withoutSsl = withoutSslParams(value);
  if (/^(session|direct)$/i.test(String(process.env.DB_POOL_MODE || '').trim())) return withoutSsl;

  let url = null;
  try {
    url = new URL(withoutSsl);
  } catch (err) {
    return withoutSsl;
  }

  const port = url.port || SESSION_PORT;
  if (!isSupabasePooler(url.hostname) || port !== SESSION_PORT) return withoutSsl;

  url.port = TRANSACTION_PORT;
  return url.toString();
};

// The server is verified, not merely encrypted. Supabase's certificates are issued by its own
// root, which Node does not trust, so the roots are shipped in lib/supabase-ca.js; the pooler's
// hostname is checked against the certificate too (node-postgres passes the host as the TLS
// server name). DATABASE_CA_CERT replaces the bundle when Supabase rotates it, and
// DATABASE_SSL_VERIFY=off is the escape hatch if a rotation ever lands before that is set.
const caFromEnv = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.includes('BEGIN CERTIFICATE')) return raw;
  // Vercel's variable editor makes multi-line values awkward, so a base64 PEM is accepted too
  try {
    const decoded = Buffer.from(raw, 'base64').toString('utf8');
    return decoded.includes('BEGIN CERTIFICATE') ? decoded : '';
  } catch (err) {
    return '';
  }
};

const sslConfigFor = (env = process.env) => {
  if (
    String(env.DATABASE_SSL_VERIFY || '')
      .trim()
      .toLowerCase() === 'off'
  ) {
    console.warn('DATABASE_SSL_VERIFY=off: the database certificate is not verified. Remove it to verify again.');
    return { rejectUnauthorized: false };
  }
  const ca = caFromEnv(env.DATABASE_CA_CERT) || supabaseCa;
  return { ca, rejectUnauthorized: true };
};

// A serverless instance is short-lived and many run at once, so one connection each is enough
// once the transaction pooler multiplexes them. Local work keeps the old small pool.
const poolMaxFor = (env = process.env) => {
  const configuredMax = Number.parseInt(env.DB_POOL_MAX || '', 10);
  if (Number.isInteger(configuredMax) && configuredMax > 0) return configuredMax;
  return env.VERCEL ? 1 : 3;
};

let pool = null;
const getPool = () => {
  if (!pool) {
    pool = new Pool({
      connectionString: connectionStringFor(),
      ssl: sslConfigFor(),
      max: poolMaxFor(),
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 8000
    });
    // A dead idle connection must not crash the function, but a certificate failure is named
    pool.on('error', (err) => {
      if (!isCertificateError(err)) {
        console.error('Database pool error:', err.message);
        return;
      }
      console.error(certificateLogLine(err));
    });
  }
  return pool;
};

// A pooler that is momentarily full refuses the connection or drops it, which the next attempt
// usually gets through. Only connection-level failures are retried: a statement that failed on its
// own merits is reported as it is, and a transaction that lost its connection rolled back.
const RETRY_CODES = new Set([
  '53300', // too_many_connections
  'EMAXCONNSESSION', // Supabase session pooler: max clients reached
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  '57P01', // admin_shutdown
  '08000',
  '08003',
  '08006'
]);
const RETRY_PAUSE_MS = [120, 400];

const retryable = (err) =>
  RETRY_CODES.has(String(err?.code || '')) ||
  /max clients reached|too many clients|timeout exceeded when trying to connect|connection terminated/i.test(
    String(err?.message || '')
  );

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ────────────────────────  certificate failures  ──────────────────────── */

// A root rotation at Supabase stops every query at once, with a TLS error that looks like any
// other outage in the logs. These are the codes and messages node's TLS layer raises when it does
// not trust the chain, so the failure can be named and answered with its fix.
const CERTIFICATE_CODES = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_UNTRUSTED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
  'ERR_SSL_WRONG_VERSION_NUMBER'
]);
const CERTIFICATE_TEXT =
  /self[- ]signed certificate|certificate (has |is )?expired|unable to (get|verify) (the )?(local )?issuer|unable to verify the first certificate|certificate chain|hostname\/ip does not match|certificate is not yet valid/i;

const isCertificateError = (err) =>
  Boolean(err) && (CERTIFICATE_CODES.has(String(err.code || '')) || CERTIFICATE_TEXT.test(String(err.message || '')));

// The one line a rotation should leave in the logs: what happened, and what to set to end it
const certificateLogLine = (err) =>
  `Database certificate problem: ${err?.message || err}. The server's certificate is not trusted, which usually means Supabase rotated its root; set DATABASE_CA_CERT to the current CA and redeploy (DATABASE_SSL_VERIFY=off is the short-term escape hatch).`;

const DATABASE_CERTIFICATE_MESSAGE =
  'The database refused its TLS certificate, so the request could not be completed. Its certificate may have rotated: set DATABASE_CA_CERT to the current Supabase CA and redeploy (DATABASE_SSL_VERIFY=off is the short-term escape hatch).';

// Wrapped so a route can tell a certificate failure from every other database error
const certificateFailure = (err) => {
  const failure = new Error(DATABASE_CERTIFICATE_MESSAGE);
  failure.code = 'DB_CERTIFICATE';
  failure.status = 503;
  failure.cause = err;
  return failure;
};

// What a route should answer: a clear 503 with the fix, or nothing for errors that are not this
const databaseFailureFor = (err) => {
  if (err?.code === 'DB_CERTIFICATE')
    return { status: 503, body: { error: err.message, code: 'DATABASE_CERTIFICATE' } };
  if (!isCertificateError(err)) return null;
  return { status: 503, body: { error: DATABASE_CERTIFICATE_MESSAGE, code: 'DATABASE_CERTIFICATE' } };
};

const withRetry = async (operation, label) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (err) {
      // Retrying cannot fix a certificate the server does not trust, so it is named and surfaced
      if (isCertificateError(err)) {
        console.error(certificateLogLine(err));
        throw certificateFailure(err);
      }
      if (attempt >= RETRY_PAUSE_MS.length || !retryable(err)) throw err;
      console.error(`${label} failed (${err.code || err.message}); retrying`);
      await pause(RETRY_PAUSE_MS[attempt]);
    }
  }
};

// The table is created by migration, not at runtime: the app's role may only read and write
// rows, so this is a single read-only readiness check per instance.
let tableReady = null;
const ensureTable = () => {
  if (!tableReady) {
    tableReady = getPool()
      .query('select 1 from public.sales_kv limit 1')
      .catch((err) => {
        tableReady = null;
        throw err;
      });
  }
  return tableReady;
};

const memory = new Map();
// Writers of the same key in this process take turns; the Postgres path uses a row lock, which
// also covers a second instance. Either way a read-modify-write cannot lose the other writer's row.
const memoryQueue = new Map();

const read = async (key, fallback) => {
  if (!configured()) return memory.has(key) ? memory.get(key) : fallback;

  return withRetry(async () => {
    await ensureTable();
    const { rows } = await getPool().query('select value from public.sales_kv where key = $1', [key]);
    return rows.length ? rows[0].value : fallback;
  }, 'Database read');
};

const write = async (key, value) => {
  if (!configured()) {
    memory.set(key, value);
    return;
  }

  await withRetry(async () => {
    await ensureTable();
    await getPool().query(
      `insert into public.sales_kv (key, value, updated_at) values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, JSON.stringify(value)]
    );
  }, 'Database write');
};

// A snapshot of the row before the mutator sees it. Mutators here commonly change the map in
// place and hand the same object back, so the reference cannot answer "did anything change?"
// afterwards - the value has to be captured first.
const snapshot = (value) => {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
};

const unchangedSince = (before, next) => {
  if (before === null || before === undefined) return false;
  try {
    return JSON.stringify(next) === before;
  } catch {
    return false;
  }
};

// Read the value, let the caller change it, write it back - all while holding the row, so two
// concurrent appends to the same list do not each start from the same stale copy.
// The write is skipped when the mutator leaves the value as it found it: a Copy link that reuses
// an existing form, or an inbox poll with no new reply, costs a read and not a write of the whole
// record map. Returning null says the same thing without the comparison.
const update = async (key, fallback, mutator) => {
  if (!configured()) {
    const run = async () => {
      const current = memory.has(key) ? memory.get(key) : fallback;
      const before = snapshot(current);
      const next = await mutator(current, {
        read: async (otherKey, otherFallback = null) => (memory.has(otherKey) ? memory.get(otherKey) : otherFallback)
      });
      if (next === null || next === undefined) return current;
      if (!unchangedSince(before, next)) memory.set(key, next);
      return next;
    };
    const queued = (memoryQueue.get(key) || Promise.resolve()).then(run, run);
    // The queue only orders the turns; a rejection belongs to the caller, not to the next writer
    memoryQueue.set(
      key,
      queued.catch(() => {})
    );
    return queued;
  }

  return withRetry(async () => {
    await ensureTable();
    const client = await getPool().connect();
    try {
      await client.query('begin');
      // Create the row first, so there is something to lock even on the very first write
      await client.query(
        `insert into public.sales_kv (key, value, updated_at) values ($1, $2::jsonb, now())
         on conflict (key) do nothing`,
        [key, JSON.stringify(fallback ?? null)]
      );
      const { rows } = await client.query('select value from public.sales_kv where key = $1 for update', [key]);
      const current = rows.length ? rows[0].value : fallback;
      // A mutator that needs another key reads it on this same connection: an instance holds one
      // client, so asking the pool for a second one while the transaction has it would wait for
      // the transaction to finish, which is the mutator itself.
      const before = snapshot(current);
      const next = await mutator(current, {
        read: async (otherKey, otherFallback = null) => {
          const other = await client.query('select value from public.sales_kv where key = $1', [otherKey]);
          return other.rows.length ? other.rows[0].value : otherFallback;
        }
      });
      const changed = next !== null && next !== undefined && !unchangedSince(before, next);
      if (changed) {
        await client.query('update public.sales_kv set value = $2::jsonb, updated_at = now() where key = $1', [
          key,
          JSON.stringify(next)
        ]);
      }
      await client.query('commit');
      return next === null || next === undefined ? current : next;
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }, 'Database update');
};

module.exports = {
  configured,
  read,
  write,
  update,
  connectionStringFor,
  poolMaxFor,
  sslConfigFor,
  isCertificateError,
  certificateLogLine,
  databaseFailureFor
};
