// Public links (an unsubscribe, a requirements form) have to point at this deployment. APP_ORIGIN
// is the setting for that. Without it the request's Host header is used only when it names one of
// this deployment's own hosts: a forged Host would otherwise put a customer's unsubscribe or form
// link on someone else's site. Any other host is refused, and the caller reports it rather than
// building a link from it.

const PRODUCTION_HOST = 'omnisales-delta.vercel.app';
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;

const ORIGIN_ERROR =
  "APP_ORIGIN is not set and this request did not arrive on the app's own host, so the links in the email cannot be built. Set APP_ORIGIN in Vercel to the app's address and redeploy.";

// An origin, not a full URL, but a path is kept if one was configured: the app's links are built
// as `${origin}/#/...`. A value that is not an http(s) URL is treated as unset, so the own-host
// rule below decides rather than a typo letting an untrusted Host through.
const cleanOrigin = (value) => {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let url = null;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch (err) {
    return '';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
  if (!url.hostname) return '';
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
};

// The hosts this deployment answers on. Vercel supplies them to the function: the production
// domain, the URL of this deployment and the branch alias. A custom domain is not known here and
// belongs in APP_ORIGIN.
const deploymentHosts = () => {
  const hosts = [PRODUCTION_HOST];
  for (const name of ['VERCEL_PROJECT_PRODUCTION_URL', 'VERCEL_URL', 'VERCEL_BRANCH_URL']) {
    const value = String(process.env[name] || '')
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .trim()
      .toLowerCase();
    if (value) hosts.push(value);
  }
  return hosts;
};

const hostOf = (req) =>
  String(req?.headers?.host || '')
    .trim()
    .toLowerCase()
    // A proxy may keep the default port on the header; the comparison is by host name
    .replace(/:(80|443)$/, '');

const appOrigin = (req) => {
  const configured = cleanOrigin(process.env.APP_ORIGIN);
  if (configured) return configured;

  const host = hostOf(req);
  if (!host) return '';
  if (LOCAL_HOST.test(host)) return `http://${host}`;
  return deploymentHosts().includes(host) ? `https://${host}` : '';
};

module.exports = { appOrigin, cleanOrigin, deploymentHosts, ORIGIN_ERROR, PRODUCTION_HOST };
