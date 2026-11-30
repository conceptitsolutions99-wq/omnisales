// Every API route runs through this, so a database certificate failure reaches the caller as the
// one error that says what to fix. Anything else is rethrown: a route must not dress an ordinary
// bug up as a certificate problem.
const { databaseFailureFor, certificateLogLine } = require('./kv-store');

const withDatabaseErrors = (handler) => async (req, res) => {
  try {
    return await handler(req, res);
  } catch (err) {
    const failure = databaseFailureFor(err);
    if (!failure) throw err;
    // kv-store logs the failures it wraps; one that arrives unwrapped is logged here instead
    if (err?.code !== 'DB_CERTIFICATE') console.error(certificateLogLine(err));
    if (res.headersSent) return undefined;
    return res.status(failure.status).json(failure.body);
  }
};

module.exports = { withDatabaseErrors };
