// The customer types their address on a public form and staff copy it to reply, so it is checked
// once, by one rule the form and the endpoint share: the browser check alone is only as good as
// the browser. The field is optional, so an empty value is fine.
const ADDRESS = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const MAX_LENGTH = 200;

export const emailFor = (typed) => {
  const value = String(typed ?? '').trim();

  if (!value) return { ok: true, email: '', error: '' };
  if (value.length > MAX_LENGTH) {
    return { ok: false, email: '', error: `That email address is longer than ${MAX_LENGTH} characters.` };
  }
  // Whitespace, a missing domain, or two addresses in one field are the mistakes this catches; it
  // deliberately does not try to be the whole of RFC 5322
  if (!ADDRESS.test(value)) {
    return { ok: false, email: '', error: 'Enter an email address like you@company.com.' };
  }

  return { ok: true, email: value, error: '' };
};
