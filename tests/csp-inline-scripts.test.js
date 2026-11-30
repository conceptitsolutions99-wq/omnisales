// index.html runs two inline scripts before React loads: the theme applied before first paint and
// the favicon probe. vercel.json's CSP allows exactly those two by sha256, so editing either script
// changes the hash the browser checks. Without this test the build would still pass and only the
// page would break, with its theme flashing or its favicon never upgrading - a failure that looks
// like a styling bug. Recomputing the hashes here makes the edit fail where it is made.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

// A script element with no src: its text between the tags is what the CSP hashes
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;

const inlineScripts = () => [...read('index.html').matchAll(INLINE_SCRIPT)].map((match) => match[1]);

const sha256 = (text) => `sha256-${crypto.createHash('sha256').update(text, 'utf8').digest('base64')}`;

const scriptSrcHashes = () => {
  const config = JSON.parse(read('vercel.json'));
  const csp = (config.headers || [])
    .flatMap((entry) => entry.headers || [])
    .find((header) => String(header.key || '').toLowerCase() === 'content-security-policy');
  assert.ok(csp, 'vercel.json has no Content-Security-Policy header');

  const directive = String(csp.value || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.split(/\s+/)[0] === 'script-src');
  assert.ok(directive, 'the CSP has no script-src directive');

  return directive
    .split(/\s+/)
    .filter((token) => token.startsWith("'sha256-"))
    .map((token) => token.slice(1, -1));
};

test('the theme and favicon scripts are still the ones the CSP protects', () => {
  const scripts = inlineScripts();

  // Named, so a regex or markup change cannot make this pass by finding nothing to check
  assert.ok(
    scripts.some((text) => text.includes('omnisales_theme')),
    'index.html no longer has its inline theme script'
  );
  assert.ok(
    scripts.some((text) => text.includes('/logo-mark.png')),
    'index.html no longer has its inline favicon script'
  );
});

test('every inline script in index.html is allowed by the CSP script-src', () => {
  const allowed = new Set(scriptSrcHashes());
  const missing = inlineScripts()
    .map(sha256)
    .filter((hash) => !allowed.has(hash));

  assert.deepEqual(
    missing,
    [],
    `vercel.json's script-src does not allow ${missing.length} inline script(s); the browser would block them.\n` +
      `Add ${missing.map((hash) => `'${hash}'`).join(' ')} to the script-src directive in vercel.json.`
  );
});

test('the CSP does not list a hash for an inline script that is gone', () => {
  const present = inlineScripts().map(sha256);
  const stale = scriptSrcHashes().filter((hash) => !present.includes(hash));

  assert.deepEqual(
    stale,
    [],
    `vercel.json still allows ${stale.length} inline script(s) that index.html no longer has: ${stale.join(' ')}`
  );
});
