// A WhatsApp chat opens from a URL, so the number and the message in it have to be exactly what
// WhatsApp expects: digits in international form with no trunk zero, and a message encoded once.
// Both go wrong quietly — wa.me answers 200 for a link that opens no chat, and an unencoded '&'
// splits the text into a second query parameter — so the link is built in this one place and
// covered by tests/whatsapp-link.test.js.

import { KNOWN_DIAL_CODES } from './dial-codes.mjs';

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

// A number WhatsApp can open: 8–15 digits, and never one that still carries a national trunk zero.
export const usableWhatsAppNumber = (number) => /^[1-9]\d{7,14}$/.test(String(number ?? ''));

// The stored number can still be the national form with the trunk zero after the dial code
// (+20 010 1234 5678, +44 020 7946 0018). In international form the zero is not part of the
// number, so it is dropped; none of the countries in DIAL_CODES has a national number that
// legitimately begins with 0. A number with no country code keeps its zero and is refused below.
const dropTrunkZeroAfterCode = (digits) => {
  const code = KNOWN_DIAL_CODES.find((entry) => digits.startsWith(entry) && digits.length > entry.length + 1);
  if (!code) return digits;
  const rest = digits.slice(code.length);
  if (!rest.startsWith('0')) return digits;
  const withoutZero = rest.replace(/^0+/, '');
  return withoutZero ? `${code}${withoutZero}` : digits;
};

export const whatsappNumber = (value) => dropTrunkZeroAfterCode(digitsOf(value));

// The link to the chat. It is always the https wa.me page and never a whatsapp:// deep link: with
// no app registered for the scheme a browser opens a blank tab that stays, while wa.me is an
// ordinary page that the phone, the desktop app (when installed) and WhatsApp Web all open.
// Returns null when the number cannot be opened, so the caller can say so instead of handing the
// agent a link that goes nowhere.
export const whatsappLinkFor = (value, message) => {
  const number = whatsappNumber(value);
  if (!usableWhatsAppNumber(number)) return null;

  const text = String(message ?? '');
  // With no message the chat is opened empty rather than with a blank draft
  const query = text ? `?text=${encodeURIComponent(text)}` : '';
  return {
    number,
    text,
    webLink: `https://wa.me/${number}${query}`
  };
};
