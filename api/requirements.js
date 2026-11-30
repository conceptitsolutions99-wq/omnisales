// Requirements forms: the customer opens ?token=... on the public page and ticks what they
// want; staff read the answers in the app. The token is the only credential the customer
// needs, so those two paths stay open and everything else requires a session.
const auth = require('../lib/auth-core');
const store = require('../lib/requirements-store');
const notify = require('../lib/requirements-notify');
const { appOrigin, ORIGIN_ERROR } = require('../lib/app-origin');

const clean = (value, max) => String(value ?? '').trim().slice(0, max);

// The public POST is written by whoever holds the link, not by the form. Only the fields the form
// shows are kept, each with its own ceiling, so a hand-written body can neither park megabytes in
// the shared row nor push arbitrary keys into the notification email.
const DETAIL_LIMITS = {
  fullName: 120,
  company: 120,
  email: 200,
  phone: 40,
  budget: 80,
  deadline: 40,
  description: 4000
};

const cleanDetails = (input) => {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  for (const [field, max] of Object.entries(DETAIL_LIMITS)) {
    const raw = input[field];
    if (raw === undefined || raw === null) continue;
    // Invisible control characters are stripped: they belong to no field and only make the stored
    // text lie. Line breaks survive, because a description is allowed to have them.
    out[field] = String(raw)
      .replace(/\r\n?/g, '\n')
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
      .slice(0, max);
  }
  return out;
};

// Each submission emails the agent and the admin, and a form link can be forwarded. A short gap
// and a ceiling per form keep one link from being used as a mail relay against the team.
const SUBMIT_GAP_MS = 20 * 1000;
const SUBMIT_LIMIT = 10;

const { withDatabaseErrors } = require('../lib/api-errors');

const routeHandler = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const token = clean(url.searchParams.get('token'), 64);

  // ── public: load the form the customer was linked to ──
  if (req.method === 'GET' && token) {
    const request = await store.getRequest(token);
    if (!request) return res.status(404).json({ error: 'This form link is not valid any more.' });
    return res.status(200).json({ ok: true, request: store.publicRequest(request) });
  }

  // ── public: submit the ticked options ──
  // The token is the credential, so this must not depend on the browser's cookie: a staff
  // member opening a customer's link is still the customer of that form.
  if (req.method === 'POST' && req.body?.token) {
    const body = req.body;

    // The form asks every customer for a number, but a POST written by hand never runs its code:
    // a missing number is refused here with the same 400 the form shows for a required field, so
    // the reply address is never blank. The set number is checked too, so a bare "+20" is refused
    // instead of being stored, and what is saved is the international form WhatsApp opens.
    const details = cleanDetails(body.details);
    const typedPhone = String(details.phone ?? '').trim();
    if (!typedPhone) return res.status(400).json({ error: 'Phone / WhatsApp is required.' });

    const phoneRules = await import('../src/lib/manual-phone.mjs');
    const checked = phoneRules.publicPhoneFor(typedPhone);
    if (!checked.ok) return res.status(400).json({ error: checked.error });
    details.phone = checked.phone;

    // The address is what staff copy to reply, so a value the browser would have refused is refused
    // here too, and stored trimmed
    const typedEmail = String(details.email ?? '').trim();
    if (typedEmail) {
      const emailRules = await import('../src/lib/email-address.mjs');
      const checked = emailRules.emailFor(typedEmail);
      if (!checked.ok) return res.status(400).json({ error: checked.error });
      details.email = checked.email;
    }

    const token = clean(body.token, 64);
    const existing = await store.getRequest(token);
    if (existing) {
      const lastSubmit = existing.submittedAt ? new Date(existing.submittedAt).getTime() : 0;
      if ((Number(existing.submitCount) || 0) >= SUBMIT_LIMIT) {
        return res.status(429).json({
          error: 'This form has already been submitted the maximum number of times. Message the person who sent it.'
        });
      }
      if (lastSubmit && Date.now() - lastSubmit < SUBMIT_GAP_MS) {
        return res.status(429).json({ error: 'This form was just submitted. Wait a moment before sending it again.' });
      }
    }

    const saved = await store.saveAnswers(token, {
      details,
      answers: body.answers,
      notes: body.notes
    });
    if (!saved) return res.status(404).json({ error: 'This form link is not valid any more.' });

    // The customer has already answered, so the note goes out now and a failure is only logged:
    // the answers are saved either way. Without a trusted origin the note is skipped instead of
    // being sent with a link to a host this deployment does not control.
    const origin = appOrigin(req);
    const notified = origin
      ? await notify.notifySubmission({ request: saved, origin }).catch((err) => ({ sent: false, reason: err.message }))
      : { sent: false, reason: 'no trusted origin' };

    return res.status(200).json({ ok: true, submittedAt: saved.submittedAt, notified: notified.sent });
  }

  const session = await auth.requireActiveSession(req, res);
  if (!session) return;

  const origin = appOrigin(req);

  // ── staff: the forms this lead already has, so the dialler can show their links ──
  if (req.method === 'GET' && (url.searchParams.has('leadId') || url.searchParams.has('leadEmail'))) {
    if (!origin) return res.status(503).json({ error: ORIGIN_ERROR });
    const links = await store.linksForLead({
      leadId: clean(url.searchParams.get('leadId'), 64) || null,
      leadEmail: clean(url.searchParams.get('leadEmail'), 200),
      origin
    });
    return res.status(200).json({ ok: true, links });
  }

  // ── staff: mint a link the agent copies and pastes into WhatsApp or their own mail app ──
  // The link is a real record, so the answers come back to the Requirements panel exactly as
  // they do for a form attached to an email. A form already sent to this lead is reused rather
  // than duplicated, so the panel never lists the same project twice.
  if (req.method === 'POST' && req.body?.action === 'link') {
    const type = clean(req.body?.type, 20);
    if (!store.TYPES.includes(type)) {
      return res.status(400).json({ error: 'Choose the website, mobile or desktop form.' });
    }

    // A form is only worth minting if the link it returns can point at this app
    if (!origin) return res.status(503).json({ error: ORIGIN_ERROR });

    const leadId = req.body?.leadId ?? null;
    const leadEmail = clean(req.body?.leadEmail, 200);

    try {
      const { request, reused } = await store.createOrReuseRequest({
        type,
        leadId,
        leadEmail,
        leadName: clean(req.body?.leadName, 200),
        company: clean(req.body?.company, 200),
        agent: session.name || '',
        agentEmail: session.email
      });

      return res.status(200).json({
        ok: true,
        ...(reused ? { reused: true } : {}),
        link: {
          type,
          label: store.labelFor(type),
          token: request.token,
          url: `${origin}/#/requirements/${request.token}`
        }
      });
    } catch (err) {
      return res.status(500).json({ error: `Could not create the ${type} form link: ${err.message}` });
    }
  }

  // ── staff: list the forms that were sent and the answers that came back ──
  if (req.method === 'GET') {
    const requests = await store.listVisible(session, auth.isReviewer(session));
    const submitted = requests.filter((request) => request.submittedAt);
    return res.status(200).json({
      ok: true,
      count: requests.length,
      pending: requests.length - submitted.length,
      submitted: submitted.length,
      requests
    });
  }

  // ── admin: delete chosen forms, which also retires their public links ──
  if (req.method === 'DELETE') {
    if (!auth.isAdmin(session)) {
      return res.status(403).json({ error: 'Only an admin can delete requirements forms.' });
    }

    const tokens = Array.isArray(req.body?.tokens)
      ? req.body.tokens.map((value) => clean(value, 64)).filter(Boolean).slice(0, 400)
      : [];
    if (!tokens.length) return res.status(400).json({ error: 'Choose at least one form to delete.' });

    const removed = await store.deleteRequests(tokens);
    return res.status(200).json({ ok: true, removed, requested: tokens.length });
  }

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, POST, DELETE');
    return res.status(405).json({ error: 'Use GET, POST or DELETE.' });
  }
};

module.exports = withDatabaseErrors(routeHandler);
