require('dotenv').config();
// Prefer IPv4: some public APIs (Overpass) hang on IPv6 from Node's fetch
require('node:dns').setDefaultResultOrder('ipv4first');
const express = require('express');
const path = require('path');

const app = express();
// WhatsApp proofs travel as base64 screenshots, so the default 100 kB body cap is too small
app.use(express.json({ limit: '12mb' }));
app.use(express.urlencoded({ extended: true }));

// Serve static frontend build
app.use(express.static(path.join(__dirname, 'dist')));


/* ───────────────  Real business leads (OpenStreetMap Overpass)  ─────────────── */

// Free, no API key. Data © OpenStreetMap contributors, ODbL licence.
// osm.ch only carries Swiss data, so it is deliberately excluded
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter'
];

const REQUEST_HEADERS = {
  'Accept': 'application/json',
  'User-Agent': 'ConceptITSolutions-Outbound/1.0'
};

// Retry across mirrors: the free instances regularly answer 429/502 when busy
const queryOverpass = async (query) => {
  let lastError = 'The map data service could not be reached.';

  for (const endpoint of OVERPASS_ENDPOINTS) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { ...REQUEST_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `data=${encodeURIComponent(query)}`,
          signal: controller.signal
        });
        clearTimeout(timeout);

        if ([429, 502, 503, 504].includes(response.status)) {
          lastError = 'The free map service is busy right now. Please try again in a minute.';
          await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
          continue;
        }

        if (!response.ok) {
          lastError = `The map data service returned ${response.status}.`;
          break;
        }

        const payload = await response.json();

        // An empty payload can mean limited coverage on a mirror - try the next one
        if ((payload.elements || []).length === 0 && endpoint !== OVERPASS_ENDPOINTS[OVERPASS_ENDPOINTS.length - 1]) {
          lastError = 'No businesses with a published phone number were found in that area.';
          continue;
        }

        return payload;
      } catch (err) {
        lastError = err.name === 'AbortError' ? 'The map data service timed out.' : err.message;
      }
    }
  }

  throw new Error(lastError);
};

// Resolve a city name to a bounding box (Nominatim is free; 1 request/second policy)
const geocodeCache = new Map();

const geocodeCity = async (city) => {
  const key = city.toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) return cached.bbox;

  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(city)}&format=json&limit=1`;
  const response = await fetch(url, { headers: REQUEST_HEADERS });
  if (!response.ok) throw new Error(`Could not look up “${city}” right now.`);

  const results = await response.json();
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error(`Could not find “${city}” on the map. Try a nearby larger city.`);
  }

  const [south, north, west, east] = results[0].boundingbox.map(Number);
  const bbox = { south, west, north, east, label: results[0].display_name };
  geocodeCache.set(key, { at: Date.now(), bbox });
  return bbox;
};

// Each category maps to OSM selectors that require a phone number
const LEAD_CATEGORIES = {
  offices: ['nwr["office"]["phone"]', 'nwr["office"]["contact:phone"]'],
  professional: [
    'nwr["office"~"^(lawyer|accountant|insurance|estate_agent|financial|it|company|consulting)$"]["phone"]',
    'nwr["office"~"^(lawyer|accountant|insurance|estate_agent|financial|it|company|consulting)$"]["contact:phone"]'
  ],
  retail: ['nwr["shop"]["phone"]', 'nwr["shop"]["contact:phone"]'],
  food: [
    'nwr["amenity"~"^(restaurant|cafe|bar|fast_food|bakery|pub)$"]["phone"]',
    'nwr["amenity"~"^(restaurant|cafe|bar|fast_food|bakery|pub)$"]["contact:phone"]'
  ],
  health: [
    'nwr["amenity"~"^(dentist|clinic|doctors|pharmacy|veterinary)$"]["phone"]',
    'nwr["amenity"~"^(dentist|clinic|doctors|pharmacy|veterinary)$"]["contact:phone"]'
  ],
  trades: [
    'nwr["craft"]["phone"]',
    'nwr["shop"~"^(car_repair|doityourself|hardware|electrical)$"]["phone"]',
    'nwr["shop"~"^(car_repair|doityourself|hardware|electrical)$"]["contact:phone"]'
  ]
};

const buildOverpassQuery = (bbox, category, limit) => {
  const selectors = LEAD_CATEGORIES[category] || LEAD_CATEGORIES.offices;
  // A bounding-box query is far cheaper than an administrative-area lookup
  const area = `${bbox.south},${bbox.west},${bbox.north},${bbox.east}`;
  return `[out:json][timeout:20];
(
  ${selectors.map((selector) => `${selector}(${area});`).join('\n  ')}
);
out tags center ${limit};`;
};

const mapOverpassLead = (element, fallbackCity, country) => {
  const tags = element.tags || {};
  const rawPhone = tags.phone || tags['contact:phone'] || '';
  const name = tags.name || tags['operator'];

  if (!name || !rawPhone) return null;

  const website = tags.website || tags['contact:website'] || '';
  const street = [tags['addr:housenumber'], tags['addr:street']].filter(Boolean).join(' ');
  const city = tags['addr:city'] || fallbackCity;

  return {
    id: `osm-${element.type}-${element.id}`,
    // OSM has no contact person - the business itself is the contact
    name,
    company: name,
    phone: rawPhone.replace(/[^+\d]/g, ''),
    displayPhone: rawPhone,
    email: tags.email || tags['contact:email'] || '',
    website,
    address: [street, city].filter(Boolean).join(', '),
    country,
    region: city,
    size: 'Unknown',
    solution: '',
    status: 'New',
    value: 0,
    notes: `Real OpenStreetMap listing${website ? ' · website on file' : ' · no website listed'}`,
    createdAt: new Date().toISOString().split('T')[0],
    lat: element.lat ?? element.center?.lat ?? null,
    lon: element.lon ?? element.center?.lon ?? null
  };
};

// The lead search itself runs in the browser (src/lib/leads.js); /api/leads is the shared
// team list, registered further down.

/* ─────────────────────────  API routes  ───────────────────────── */

// The API is the same code in both places: each path below is the handler the deployment runs,
// so a local request gets the same validation, the same throttles, the same origin check and the
// same database-failure mapping (lib/api-errors.js, which answers a TLS failure with 503 instead
// of a generic 500). The Express copies that used to live here drifted from those handlers, and a
// local TLS failure answered differently from production as a result.
//
// Express 4 does not await a handler, so a rejected promise would leave the request hanging where
// the deployed runtime answers 500; this wrapper keeps the two the same.
const apiRoute = (handler) => (req, res, next) => Promise.resolve(handler(req, res)).catch(next);

// Sign-in and account management, with the methods they have always answered locally
app.post('/api/auth/login', apiRoute(require('./api/auth/login')));
app.get('/api/auth/me', apiRoute(require('./api/auth/me')));
app.post('/api/auth/logout', apiRoute(require('./api/auth/logout')));
app.post('/api/auth/change-password', apiRoute(require('./api/auth/change-password')));
app.post('/api/auth/profile', apiRoute(require('./api/auth/profile')));
app.all('/api/admin/users', apiRoute(require('./api/admin/users')));

const API_ROUTES = {
  '/api/leads': './api/leads',
  '/api/find-email': './api/find-email',
  '/api/emails': './api/emails',
  '/api/replies': './api/replies',
  '/api/requirements': './api/requirements',
  '/api/activity': './api/activity'
};

for (const [routePath, modulePath] of Object.entries(API_ROUTES)) {
  app.all(routePath, apiRoute(require(modulePath)));
}

// Fallback to SPA index.html. An unknown /api/ path is a missing endpoint, not a page, so it
// answers 404 instead of quietly serving the app's HTML.
app.get('*', (req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found.' });
  }
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

// Ignore an empty or zero PORT so the API always lands on a reachable port
const configuredPort = Number.parseInt(process.env.PORT || '', 10);
const PORT = Number.isInteger(configuredPort) && configuredPort > 0 ? configuredPort : 3000;
app.listen(PORT, () => {
  console.log(`Concept IT Solutions Server running on port ${PORT}`);
});
