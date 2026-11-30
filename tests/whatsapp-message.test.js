// One opening message, shared by the dialler and the leads table, so the wording a lead receives
// does not depend on where the agent started the chat.
const test = require('node:test');
const assert = require('node:assert/strict');

const messages = () => import('../src/lib/whatsapp-message.mjs');
const links = () => import('../src/lib/whatsapp-link.mjs');

const withWebsite = {
  name: 'Maya Chen',
  company: 'Northwind Studio',
  website: 'northwind.example.com',
  region: 'Ontario (Toronto)',
  country: 'Canada',
  solution: 'Website'
};

test('a lead with a website gets the site-specific opening line', async () => {
  const { whatsAppOpeningMessage } = await messages();
  const message = whatsAppOpeningMessage(withWebsite, 'Sarah Jenkins');

  assert.equal(
    message,
    "Hi Maya, this is Sarah Jenkins from Concept IT Solutions. I had a quick look at Northwind Studio's website and have two ideas that could bring in more enquiries — is now a good time for two minutes?"
  );
});

test('a lead without a website is offered the tagged solution and its region', async () => {
  const { whatsAppOpeningMessage } = await messages();
  const message = whatsAppOpeningMessage(
    { name: 'Omar Haddad', company: 'Cedar & Co', region: 'Alberta (Calgary)', solution: 'Mobile App' },
    'Seif Amr'
  );

  assert.match(message, /^Hi Omar, this is Seif Amr from Concept IT Solutions\. /);
  assert.match(message, /I noticed Cedar & Co doesn't have a website yet\./);
  assert.match(message, /We build mobile apps for businesses in Alberta \(Calgary\)/);
  assert.match(message, /can I send you two examples\?$/);
});

test('an untagged lead still gets a sentence, and a missing name falls back', async () => {
  const { whatsAppOpeningMessage } = await messages();
  const message = whatsAppOpeningMessage({ name: '', company: 'Brightline Dental', country: 'Canada' }, '');

  assert.match(message, /^Hi there, this is the team from Concept IT Solutions\. /);
  assert.match(message, /We build websites and apps for businesses in Canada/);
});

test('the link the leads table opens carries that same message, encoded once', async () => {
  const { whatsAppOpeningMessage } = await messages();
  const { whatsappLinkFor } = await links();
  const message = whatsAppOpeningMessage(withWebsite, 'Sarah Jenkins');
  const link = whatsappLinkFor('+1 416 555 0192', message);

  assert.equal(link.webLink, `https://wa.me/14165550192?text=${encodeURIComponent(message)}`);
  assert.equal((link.webLink.match(/\?text=/g) || []).length, 1);
  assert.equal(decodeURIComponent(new URL(link.webLink).searchParams.get('text')), message);
});
