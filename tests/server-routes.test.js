// server.js is the local Express host. It has to serve the same handlers the deployment runs:
// the Express copies it used to carry drifted from api/, and a local database certificate failure
// answered differently from production (a hanging or generic 500 instead of the 503 with the fix).
// This reads the source and pins both halves of that: every API path comes from ./api/, and no
// path is implemented twice.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');

const API_PATHS = [
  '/api/leads',
  '/api/find-email',
  '/api/emails',
  '/api/replies',
  '/api/requirements',
  '/api/activity'
];

test('every API path is mapped to the deployment handler', () => {
  for (const apiPath of API_PATHS) {
    const module = apiPath.replace('/api/', '');
    const mapping = `'${apiPath}': './api/${module}'`;
    assert.ok(source.includes(mapping), `${apiPath} must be served by ./api/${module}, not a local copy`);
  }
});

test('no API route is registered with a hand-written handler', () => {
  // `app.all(routePath, apiRoute(require(modulePath)))` is the loop over the map above, so only
  // registrations that name a literal path can be a copy
  const registrations = [...source.matchAll(/^\s*app\.(get|post|put|patch|delete|all)\(\s*'([^']+)',\s*(.+)$/gm)];

  for (const [, method, route, handler] of registrations) {
    if (!route.startsWith('/api/')) continue;
    assert.match(
      handler,
      /^apiRoute\(require\('\.\/api\//,
      `${method.toUpperCase()} ${route} must use the shared handler from ./api/, not an Express copy`
    );
  }
});

test('the local API wrapper keeps a rejected promise from hanging the request', () => {
  assert.match(
    source,
    /const apiRoute = \(handler\) => \(req, res, next\) => Promise\.resolve\(handler\(req, res\)\)\.catch\(next\);/,
    'Express 4 does not await handlers, so a rejection has to reach the error middleware'
  );
});
