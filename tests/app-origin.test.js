// Email links (unsubscribe, requirements forms) must point at this deployment. APP_ORIGIN is the
// setting; without it only the deployment's own Host may be used, so a forged Host cannot be
// reflected into a customer's link.
const test = require('node:test');
const assert = require('node:assert/strict');

const origin = require('../lib/app-origin');

const reqWith = (host) => ({ headers: host === null ? {} : { host } });
const clear = () => {
  delete process.env.APP_ORIGIN;
  delete process.env.VERCEL_URL;
  delete process.env.VERCEL_BRANCH_URL;
  delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
};

test('APP_ORIGIN wins and is normalised', () => {
  clear();
  process.env.APP_ORIGIN = 'https://omnisales-delta.vercel.app/';
  assert.equal(origin.appOrigin(reqWith('attacker.example')), 'https://omnisales-delta.vercel.app');
  assert.equal(origin.appOrigin(reqWith(null)), 'https://omnisales-delta.vercel.app');

  process.env.APP_ORIGIN = 'omnisales-delta.vercel.app';
  assert.equal(origin.appOrigin(reqWith(null)), 'https://omnisales-delta.vercel.app');

  // A path, if one was configured, is kept: the app's own links are built as `${origin}/#/...`
  process.env.APP_ORIGIN = 'https://sales.example.com/app/';
  assert.equal(origin.appOrigin(reqWith(null)), 'https://sales.example.com/app');
  clear();
});

test('without APP_ORIGIN only the production host is accepted', () => {
  clear();
  assert.equal(origin.appOrigin(reqWith('omnisales-delta.vercel.app')), 'https://omnisales-delta.vercel.app');
  assert.equal(origin.appOrigin(reqWith('OMNISALES-DELTA.VERCEL.APP')), 'https://omnisales-delta.vercel.app');
  assert.equal(origin.appOrigin(reqWith('omnisales-delta.vercel.app:443')), 'https://omnisales-delta.vercel.app');
});

test('a host this deployment does not own is refused', () => {
  clear();
  for (const host of [
    'attacker.example',
    'omnisales-delta.vercel.app.attacker.example',
    'attacker.omnisales-delta.vercel.app',
    'evil.vercel.app',
    'omnisales-delta.vercel.app@attacker.example'
  ]) {
    assert.equal(origin.appOrigin(reqWith(host)), '', `"${host}" is refused`);
  }
  assert.equal(origin.appOrigin(reqWith(null)), '', 'a request with no Host is refused');
});

test('the URLs Vercel supplies are accepted as this deployment', () => {
  clear();
  process.env.VERCEL_PROJECT_PRODUCTION_URL = 'omnisales-delta.vercel.app';
  process.env.VERCEL_URL = 'omnisales-abc123-seif-eb3a.vercel.app';
  process.env.VERCEL_BRANCH_URL = 'omnisales-git-main-seif-eb3a.vercel.app';

  assert.equal(origin.appOrigin(reqWith('omnisales-abc123-seif-eb3a.vercel.app')), 'https://omnisales-abc123-seif-eb3a.vercel.app');
  assert.equal(
    origin.appOrigin(reqWith('omnisales-git-main-seif-eb3a.vercel.app')),
    'https://omnisales-git-main-seif-eb3a.vercel.app'
  );
  assert.equal(origin.appOrigin(reqWith('someone-elses-app.vercel.app')), '');
  clear();
});

test('a local dev host is allowed over http', () => {
  clear();
  assert.equal(origin.appOrigin(reqWith('localhost:5199')), 'http://localhost:5199');
  assert.equal(origin.appOrigin(reqWith('127.0.0.1:3000')), 'http://127.0.0.1:3000');
  assert.equal(origin.appOrigin(reqWith('localhost.attacker.example')), '');
});

test('an unusable APP_ORIGIN never lets an untrusted host through', () => {
  clear();
  for (const value of ['javascript:alert(1)', 'ftp://omnisales-delta.vercel.app', 'http://', '   ']) {
    process.env.APP_ORIGIN = value;
    // The setting is ignored as unusable, so the own-host rule decides: an attacker host is still
    // refused and the deployment's own host still resolves
    assert.equal(origin.appOrigin(reqWith('attacker.example')), '', `"${value}" with a forged Host is refused`);
    assert.equal(
      origin.appOrigin(reqWith('omnisales-delta.vercel.app')),
      'https://omnisales-delta.vercel.app',
      `"${value}" falls back to the own host`
    );
  }
  clear();
});

test('the refusal message names the setting to add', () => {
  assert.match(origin.ORIGIN_ERROR, /APP_ORIGIN/);
  assert.match(origin.ORIGIN_ERROR, /Vercel/);
});
