// Every WhatsApp link the dialler opens comes from whatsappLinkFor, so these cases are the ones
// that must not drift: a trunk zero, a number that cannot be opened at all, and a message whose
// characters would otherwise split or corrupt the link.
const test = require('node:test');
const assert = require('node:assert/strict');

const links = () => import('../src/lib/whatsapp-link.mjs');

test('the usual numbers come out as wa.me links with no punctuation', async () => {
  const { whatsappLinkFor } = await links();

  for (const [typed, expected] of [
    ['+1 (416) 555-0192', '14165550192'],
    ['1 416 555 0192', '14165550192'],
    ['+20 10 1234 5678', '201012345678'],
    ['+971 50 123 4567', '971501234567']
  ]) {
    const link = whatsappLinkFor(typed, 'Hi');
    assert.ok(link, `${typed} opens a chat`);
    assert.equal(link.number, expected);
    assert.equal(link.webLink, `https://wa.me/${expected}?text=Hi`);
    assert.match(link.webLink, /^https:\/\/wa\.me\/[1-9]\d{7,14}\?text=/);
  }
});

test('a trunk zero after the dial code never reaches wa.me', async () => {
  const { whatsappLinkFor, whatsappNumber } = await links();

  // The international form of these numbers has no zero, whether it was typed with a plus or
  // stored as national digits
  for (const [typed, expected] of [
    ['+20 010 1234 5678', '201012345678'],
    ['2001012345678', '201012345678'],
    ['+20 012 1234 5678', '201212345678'],
    ['+966 011 234 5678', '966112345678'],
    ['+44 020 7946 0018', '442079460018'],
    ['+971 050 123 4567', '971501234567']
  ]) {
    assert.equal(whatsappNumber(typed), expected, `${typed} is stored without the trunk zero`);
    assert.equal(whatsappLinkFor(typed, 'Hi').webLink, `https://wa.me/${expected}?text=Hi`);
  }

  // A number with no country code is refused rather than sent to wa.me with its zero
  const bare = whatsappLinkFor('01012345678', 'Hi');
  assert.equal(bare, null);
});

test('numbers WhatsApp cannot open produce no link at all', async () => {
  const { whatsappLinkFor } = await links();

  for (const typed of ['', '   ', '1234567', '1234567890123456', 'abc', '0']) {
    assert.equal(whatsappLinkFor(typed, 'Hi'), null, `"${typed}" is refused`);
  }
});

test('a message is encoded once, so it survives the URL', async () => {
  const { whatsappLinkFor } = await links();

  const message =
    'Hi Sam, this is Concept IT Solutions. 50% more enquiries & fewer missed calls? #1 priority — +1 (416) 555 0192. Reply "yes" / maybe? 🚀\nSecond line.';
  const link = whatsappLinkFor('+1 416 555 0192', message);

  // The raw characters that would end the text parameter are not in the URL
  assert.match(link.webLink, /^https:\/\/wa\.me\/14165550192\?text=[^&]+$/);
  assert.ok(!link.webLink.includes('#'));
  assert.ok(!link.webLink.includes('\n'));
  assert.ok(!link.webLink.includes(' '));

  // And it decodes back to exactly the message, i.e. it was not encoded twice
  const parsed = new URL(link.webLink);
  assert.equal(parsed.searchParams.get('text'), message);
  assert.equal(link.text, message);

  // Nothing in the link asks the browser for the whatsapp:// scheme, which opens a blank tab
  // when no app is registered for it
  assert.ok(!JSON.stringify(link).includes('whatsapp:'));
});

test('with no message the chat opens empty, with no blank draft', async () => {
  const { whatsappLinkFor } = await links();

  // What the leads table's chip uses: it opens the chat without writing anything for the agent
  for (const message of [undefined, '']) {
    const link = whatsappLinkFor('+1 416 555-0192', message);
    assert.equal(link.webLink, 'https://wa.me/14165550192');
    assert.equal(link.text, '');
  }
  assert.equal(whatsappLinkFor('+20 10 1234 5678').webLink, 'https://wa.me/201012345678');
});

test('every link is an https wa.me page, never a whatsapp:// deep link', async () => {
  const { whatsappLinkFor } = await links();

  for (const typed of ['+20 10 1234 5678', '+1 (416) 555-0192', '+971 50 123 4567']) {
    const link = whatsappLinkFor(typed, 'Hi & welcome');
    assert.equal(Object.keys(link).sort().join(','), 'number,text,webLink');
    assert.match(link.webLink, /^https:\/\/wa\.me\/[1-9]\d{7,14}\?text=/);
  }

  assert.equal(
    whatsappLinkFor('+20 10 1234 5678', 'Hi & welcome').webLink,
    `https://wa.me/201012345678?text=${encodeURIComponent('Hi & welcome')}`
  );
});
