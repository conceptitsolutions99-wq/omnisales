import React, { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { searchLeadsAcrossMarkets } from '../lib/leads';
import { LEAD_COUNTRIES, areasFor, mixLeads, planAreaSearch, planEmptyMarketNextArea } from '../lib/lead-markets.mjs';
import { isWhatsAppLead, leadChannels, whatsappNumberFor } from '../lib/contact-channels';
import { whatsappLinkFor } from '../lib/whatsapp-link.mjs';
import { whatsAppOpeningMessage } from '../lib/whatsapp-message.mjs';
import { leadKey } from '../lib/lead-key.mjs';
import { strictInstitutionReason } from '../lib/lead-filters.mjs';
import { deleteSharedLeads, restoreSharedLeads } from '../lib/leads-api';
import { leadPhoneFor, manualPhoneFor } from '../lib/manual-phone.mjs';
import { KNOWN_DIAL_CODES, dialCodeLabel } from '../lib/dial-codes.mjs';
import {
  SOLUTION_OPTIONS,
  UNTAGGED_FILTER,
  matchesSolution,
  solutionOf,
  tagSolution,
  tagSweptLeads
} from '../lib/lead-solutions.mjs';
import {
  clampPage,
  isPageSelected,
  pageCountFor,
  pageNumbersFor,
  pageRange,
  pageSlice,
  sortNewestFirst,
  togglePageSelection
} from '../lib/lead-paging.mjs';
import {
  Users,
  Search,
  Filter,
  Plus,
  PhoneCall,
  Globe,
  Building2,
  Sparkles,
  CheckCircle,
  Clock,
  XCircle,
  FileText,
  DollarSign,
  RefreshCw,
  Database,
  ClipboardList,
  AtSign,
  ExternalLink,
  MessageCircle,
  Trash2,
  Undo2
} from 'lucide-react';

// A bulk delete is easy to trigger by accident, so a deleted batch stays in hand briefly
const UNDO_WINDOW_MS = 30000;

// The dial code the phone field takes comes from the one table the form, the validation and the
// WhatsApp link share
const LEADING_DIAL_CODE = new RegExp(`^\\+(${KNOWN_DIAL_CODES.join('|')})(?=[\\s\\-().]|$)`);

// The region field follows the country as well: an Egyptian lead must not keep a Canadian area,
// so switching country opens on an area the sweep actually searches there

// Swap only a leading, separated dial code, so the local number already typed stays as it is; a
// bare number simply gets the code in front of it.
const withDialCode = (phone, country) => {
  const code = dialCodeLabel(country);
  if (!code) return phone;

  const value = String(phone || '').trim();
  if (!value) return `${code} `;
  const leading = value.match(LEADING_DIAL_CODE);
  if (leading) return `${code}${value.slice(leading[0].length)}`;
  return value.startsWith('+') ? value : `${code} ${value}`;
};

const CATEGORY_OPTIONS = [
  { value: 'all', label: 'All categories' },
  { value: 'offices', label: 'Offices' },
  { value: 'professional', label: 'Professional services' },
  { value: 'retail', label: 'Retail & shops' },
  { value: 'food', label: 'Restaurants & cafés' },
  { value: 'health', label: 'Health & dental' },
  { value: 'trades', label: 'Trades & repair' }
];

export default function LeadsGenerator({
  leads,
  setLeads,
  setActiveTab,
  onSelectLeadForCall,
  currentUser,
  callLogs,
  requirementEvents = {},
  onOpenRequirements
}) {
  const [searchTerm, setSearchTerm] = useState('');
  const [countryFilter, setCountryFilter] = useState('All');
  const [solutionFilter, setSolutionFilter] = useState('All');
  const [statusFilter, setStatusFilter] = useState('All');
  const [websiteFilter, setWebsiteFilter] = useState('All');
  const [emailFilter, setEmailFilter] = useState('All');
  const [contactFilter, setContactFilter] = useState('All');
  // Most generated listings publish only a switchboard landline, so the list can be narrowed to
  // the channels outreach can actually use
  const [channelFilter, setChannelFilter] = useState('All');
  const [isAddModalOpen, setIsAddModalOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [isFetchingLive, setIsFetchingLive] = useState(false);
  const [fetchMessage, setFetchMessage] = useState('');
  // How many leads the last sweep added, and which ones they are. The table is newest first, so
  // they sit at the top of page 1; the ids keep them marked until the next sweep
  const [sweepNewCount, setSweepNewCount] = useState(0);
  const [sweepNewIds, setSweepNewIds] = useState(() => new Set());
  const [fetchCategory, setFetchCategory] = useState('offices');
  // The offer a sweep gives the leads it adds. Untagged by default: a sweep must not assume an
  // offer the agent never chose, and the untagged leads have a view of their own to work through
  const [sweepSolution, setSweepSolution] = useState('');
  // Picking a country can pre-select the category that country's listings are richest in, but
  // only until the agent chooses a category themselves
  const [categoryChosenByAgent, setCategoryChosenByAgent] = useState(false);
  const [emailBusy, setEmailBusy] = useState({});
  const [emailLookupMessage, setEmailLookupMessage] = useState('');
  // Deleting is an admin action, and it applies to the whole team's list
  const [selectedLeadIds, setSelectedLeadIds] = useState([]);
  const [isDeleting, setIsDeleting] = useState(false);
  // The batch just deleted, and the moment its undo stops being offered
  const [deletedBatch, setDeletedBatch] = useState(null);
  const [undoSeconds, setUndoSeconds] = useState(0);
  const [isRestoring, setIsRestoring] = useState(false);
  const undoDeadline = useRef(0);
  const tableRef = useRef(null);

  // Egyptian OpenStreetMap coverage is thin for offices and dense for shops and restaurants, so
  // choosing Egypt moves the search there; leaving it restores offices unless the agent picked
  // a category of their own in the meantime
  const EGYPT_SEARCH_CATEGORY = 'retail';

  const handleCountryChange = (value) => {
    setCountryFilter(value);
    if (value === 'Egypt') {
      setFetchCategory(EGYPT_SEARCH_CATEGORY);
      setCategoryChosenByAgent(false);
      return;
    }
    if (!categoryChosenByAgent && fetchCategory === EGYPT_SEARCH_CATEGORY) setFetchCategory('offices');
  };

  // New lead form state
  const [newLead, setNewLead] = useState({
    name: '',
    company: '',
    phone: '',
    displayPhone: '',
    email: '',
    country: 'Canada',
    region: 'Ontario (Toronto)',
    solution: 'Website',
    value: 15000,
    notes: ''
  });
  // The phone field arrives holding the dial code, so it is checked when the form is submitted
  const [phoneError, setPhoneError] = useState('');

  // The form has to open on screen, so the page behind it does not scroll while it is open
  useEffect(() => {
    if (!isAddModalOpen) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = previous;
    };
  }, [isAddModalOpen]);

  // The field is ready with the dial code of the country already chosen when the form opens
  const openAddModal = () => {
    setNewLead((prev) => ({ ...prev, phone: withDialCode(prev.phone, prev.country) }));
    setPhoneError('');
    setIsAddModalOpen(true);
  };

  // What the table asks of a lead. Shared by the table and the add-lead handler, so "the new row
  // is visible" is the same check in both places.
  const filterChecksFor = (lead) => ({
    search:
      lead.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      lead.company.toLowerCase().includes(searchTerm.toLowerCase()) ||
      lead.phone.includes(searchTerm) ||
      lead.region.toLowerCase().includes(searchTerm.toLowerCase()) ||
      (lead.email || '').toLowerCase().includes(searchTerm.toLowerCase()),
    country: countryFilter === 'All' || lead.country === countryFilter,
    // The offer filter is matchesSolution: an untagged lead is listed under its own view rather
    // than under every offer, so the three offer views do not all show the same list
    offer: matchesSolution(lead, solutionFilter),
    status: statusFilter === 'All' || lead.status === statusFilter,
    website: websiteFilter === 'All' || (websiteFilter === 'NoWebsite' ? !lead.website : Boolean(lead.website)),
    email: emailFilter === 'All' || (emailFilter === 'WithEmail' ? Boolean(lead.email) : !lead.email),
    contact:
      contactFilter === 'All' || (contactFilter === 'None' ? !lead.contactedBy : lead.contactedBy === contactFilter),
    // The channel filter is the answer to "show me only leads I can actually message"
    channel: channelFilter === 'All' || Boolean(leadChannels(lead)[channelFilter.toLowerCase()])
  });

  const leadMatchesFilters = (lead) => Object.values(filterChecksFor(lead)).every(Boolean);

  const handleAddLead = (e) => {
    e.preventDefault();
    if (!newLead.name || !newLead.company) return;

    // A dial code alone is not a number: it has to have enough digits after it, and an Egyptian
    // number has to lose the leading zero so WhatsApp can open it
    const phone = manualPhoneFor(newLead.phone, newLead.country);
    if (!phone.ok) {
      setPhoneError(phone.error);
      return;
    }
    setPhoneError('');

    const leadToAdd = {
      id: Date.now(),
      ...newLead,
      phone: phone.phone,
      displayPhone: phone.displayPhone,
      status: 'New',
      createdAt: new Date().toISOString().split('T')[0]
    };

    setLeads([leadToAdd, ...leads]);
    // The list is newest first, so the new row is the first one on page 1: an agent who was on a
    // later page is taken back there instead of having to find it. Going back to page 1 is not
    // enough on its own though: a filter that excludes the new lead would keep it hidden, so that
    // filter is cleared and the message says which, rather than leaving the agent hunting for a
    // row the table has quietly dropped.
    const checks = filterChecksFor(leadToAdd);
    const cleared = [];
    if (!checks.search) {
      setSearchTerm('');
      cleared.push('the search box');
    }
    if (!checks.country) {
      setCountryFilter('All');
      cleared.push('the country filter');
    }
    if (!checks.offer) {
      setSolutionFilter('All');
      cleared.push('the offer filter');
    }
    if (!checks.status) {
      setStatusFilter('All');
      cleared.push('the status filter');
    }
    if (!checks.website) {
      setWebsiteFilter('All');
      cleared.push('the website filter');
    }
    if (!checks.email) {
      setEmailFilter('All');
      cleared.push('the email filter');
    }
    if (!checks.contact) {
      setContactFilter('All');
      cleared.push('the contacted-by filter');
    }
    if (!checks.channel) {
      setChannelFilter('All');
      cleared.push('the channel filter');
    }
    if (cleared.length > 0) {
      const list =
        cleared.length === 1 ? cleared[0] : `${cleared.slice(0, -1).join(', ')} and ${cleared[cleared.length - 1]}`;
      setFetchMessage(`Added ${leadToAdd.name}. Cleared ${list} so the new row is visible.`);
      setTimeout(() => setFetchMessage(''), 8000);
    }
    setPage(1);
    setIsAddModalOpen(false);
    setPhoneError('');
    setNewLead({
      name: '',
      company: '',
      phone: '',
      displayPhone: '',
      email: '',
      country: 'Canada',
      region: 'Ontario (Toronto)',
      solution: 'Website',
      value: 15000,
      notes: ''
    });
  };

  // The chip beside a lead's number opens that chat through the same link builder the dialler uses,
  // so a trunk zero or a special character cannot produce a link that opens nothing
  const openWhatsAppChat = (link) => {
    const popup = window.open(link, '_blank');
    if (popup) popup.opener = null;
  };

  // Which areas each country searches next. The sweep continues across sessions, so a country is
  // covered region by region instead of every search landing in the same city.
  const AREA_CURSOR_KEY = 'omnisales_country_area_cursors';
  const readAreaCursors = () => {
    try {
      return JSON.parse(localStorage.getItem(AREA_CURSOR_KEY) || '{}');
    } catch (err) {
      return {};
    }
  };
  const saveAreaCursors = (cursors) => {
    try {
      localStorage.setItem(AREA_CURSOR_KEY, JSON.stringify(cursors));
    } catch (err) {
      // A browser with storage disabled still gets its search; only the sweep position is lost
    }
  };

  // Each search walks a little further through the provider's results, otherwise a second
  // search in the same area only ever sees businesses that are already in the list.
  const OFFSET_KEY = 'omnisales_lead_offsets';
  const nextSearchOffset = (city, category) => {
    try {
      const map = JSON.parse(localStorage.getItem(OFFSET_KEY) || '{}');
      const key = `${city.toLowerCase()}|${category}`;
      const offset = Number(map[key] || 0);
      map[key] = (offset + 20) % 200;
      localStorage.setItem(OFFSET_KEY, JSON.stringify(map));
      return offset;
    } catch (err) {
      return 0;
    }
  };

  // Pull real businesses from OpenStreetMap's Overpass API, falling back to Geoapify. Every fetch
  // sweeps a couple of areas in each selected country and advances a cursor, so repeated searches
  // spread the list across the whole country instead of pinning one city to each market.
  const handleFetchLiveLeads = async () => {
    // A new sweep decides afresh which leads it added
    setSweepNewCount(0);
    setSweepNewIds(new Set());
    const countries = countryFilter === 'All' ? LEAD_COUNTRIES : [countryFilter];
    const mixed = countries.length > 1;
    const categoryLabel = CATEGORY_OPTIONS.find((option) => option.value === fetchCategory)?.label || 'businesses';

    const plan = planAreaSearch(countries, readAreaCursors());
    let cursors = plan.nextCursors;
    saveAreaCursors(cursors);

    // Egyptian listings are richest in shops and restaurants, so the sweep uses the same default
    // the country picker applies, unless the agent chose a category themselves.
    const areaMarket = (market) => ({
      ...market,
      category: market.country === 'Egypt' && !categoryChosenByAgent ? EGYPT_SEARCH_CATEGORY : fetchCategory
    });
    const markets = plan.markets.map(areaMarket);

    setIsFetchingLive(true);
    setFetchMessage(`Searching ${markets.map((market) => market.city).join(', ')} for ${categoryLabel.toLowerCase()}…`);

    try {
      // Places already saved never need their details bought again, so the search is told
      // which ids are on file before it spends anything
      const knownIds = new Set(leads.map((lead) => lead.id));
      // A business saved from OpenStreetMap comes back with a Geoapify id, so its name and
      // position travel too and it is recognised before its details are bought
      const knownPlaces = leads.map((lead) => ({ name: lead.name || lead.company, lat: lead.lat, lon: lead.lon }));
      // A saved number identifies the same business even when its name reaches us differently
      const knownPhones = new Set(leads.map((lead) => lead.phone).filter(Boolean));

      // Every area walks its own results, so a second sweep of the same area does not repeat the first
      const searchAreas = async (batch) => {
        const offsets = {};
        for (const market of batch) offsets[market.city] = nextSearchOffset(market.city, market.category);
        return searchLeadsAcrossMarkets({
          markets: batch,
          category: fetchCategory,
          limit: 6,
          offsets,
          knownIds,
          knownPlaces,
          knownPhones
        });
      };

      let data = await searchAreas(markets);
      let searchedAreas = markets;
      let tried = {};

      // An area with nothing contactable would otherwise report its whole country as empty for this
      // click, so the next area of that country is swept before the message is built
      for (;;) {
        const next = planEmptyMarketNextArea(data.markets, countries, cursors, tried);
        if (next.markets.length === 0) break;

        cursors = next.nextCursors;
        tried = next.tried;
        const extraMarkets = next.markets.map(areaMarket);
        setFetchMessage(
          `Nothing contactable in ${next.emptyAreas.join(', ')} — trying ` +
            `${extraMarkets.map((market) => market.city).join(', ')}…`
        );

        const extra = await searchAreas(extraMarkets);
        searchedAreas = [...searchedAreas, ...extraMarkets];
        data = {
          leads: mixLeads([data.leads, extra.leads]),
          markets: [...data.markets, ...extra.markets],
          skippedKnown: (data.skippedKnown || 0) + (extra.skippedKnown || 0),
          skippedNonProspects: (data.skippedNonProspects || 0) + (extra.skippedNonProspects || 0),
          allKnown: data.allKnown && extra.allKnown,
          areaLimited: data.areaLimited || extra.areaLimited
        };
      }
      saveAreaCursors(cursors);

      const fetched = Array.isArray(data.leads) ? data.leads : [];

      // A single-country sweep keeps its specific error, because that is the one thing the agent
      // can act on (a rejected key, a busy map server, thin coverage)
      if (!mixed && data.markets.every((market) => market.error)) {
        throw new Error(data.markets[0].error);
      }

      if (fetched.length === 0 && data.allKnown) {
        setFetchMessage(
          'Every result in these areas is already in your list, so no credits were spent. Search again to sweep the next areas.' +
            (data.areaLimited ? ' The map was queried around each city centre to keep it fast.' : '')
        );
        setTimeout(() => setFetchMessage(''), 10000);
        return;
      }
      if (fetched.length === 0) {
        const details = data.markets
          .map(
            (market) =>
              `${market.city}${market.error ? `: ${market.error}` : market.allKnown ? ': all results already saved' : ': none with contact details'}`
          )
          .join(' · ');
        setFetchMessage(`No new leads this time — ${details}. Try another category.`);
        return;
      }

      // The same key the shared list merges by (the last ten digits of the number, then the email),
      // so a business that merge would fold into an existing row is not counted as a new lead
      const existingKeys = new Set(leads.map(leadKey));
      const fresh = fetched.filter((lead) => !existingKeys.has(leadKey(lead)));
      const skipped = fetched.length - fresh.length + (data.skippedKnown || 0);

      // The sweep can tag what it adds, so the chosen offer is applied to these rows once here
      // rather than row by row; the shared store stamps each edit and the team sees it. With no
      // offer chosen the sweep leaves the rows untagged instead of assuming one.
      const sweepOffer = SOLUTION_OPTIONS.includes(sweepSolution) ? sweepSolution : '';
      const added = tagSweptLeads(fresh, sweepOffer, currentUser?.name || '');

      if (fresh.length > 0) {
        setLeads((prev) => [...added, ...prev]);
        setSweepNewCount(fresh.length);
        // Marked in the table, so the rows the jump lands on are obvious rather than a guess
        setSweepNewIds(new Set(fresh.map((lead) => String(lead.id))));
        // A fresh list is mostly phone-only until each business's own site is read, so it is read
        // straight away instead of waiting for the agent to press the button afterwards
        // The rows handed in carry the sweep's tag, so reading their websites cannot drop it
        enrichMany(added).then((result) => {
          if (result.checked === 0) return;
          setEmailLookupMessage(
            `Read ${result.checked} website${result.checked === 1 ? '' : 's'}: added ${result.emails} email${result.emails === 1 ? '' : 's'}, ` +
              `${result.socials} social page${result.socials === 1 ? '' : 's'} and ${result.whatsapp} WhatsApp number${result.whatsapp === 1 ? '' : 's'}.`
          );
          setTimeout(() => setEmailLookupMessage(''), 12000);
        });
      }

      const areaNote = data.areaLimited
        ? ' The map was queried around the city centre to keep it fast — try a district name for another part of the city.'
        : '';

      const byCountry = fresh.reduce((counts, lead) => {
        const key = lead.country || 'Other';
        counts[key] = (counts[key] || 0) + 1;
        return counts;
      }, {});
      const spread = countries.map((country) => `${country} ${byCountry[country] || 0}`).join(' · ');
      const failedMarkets = data.markets.filter((market) => market.error);
      // Consulates, government offices and landmarks publish a switchboard number like a business
      // does, so the fetch drops them and says how many it left out
      const nonProspects = data.skippedNonProspects || 0;
      const nonProspectsNote =
        nonProspects > 0
          ? ` ${nonProspects} consulate, government or landmark listing${nonProspects === 1 ? '' : 's'} kept out.`
          : '';
      const searched = [...new Set(searchedAreas.map((market) => market.city))].join(', ');

      setFetchMessage(
        fresh.length > 0
          ? `Added ${fresh.length} real business lead${fresh.length === 1 ? '' : 's'} ` +
              (mixed ? `across ${spread}` : `in ${countries[0]}`) +
              ` (searched ${searched}).` +
              (skipped ? ` ${skipped} already in your list were skipped.` : '') +
              (sweepOffer ? ` Tagged the new leads ${sweepOffer}.` : '') +
              (failedMarkets.length
                ? ` Could not search ${failedMarkets.map((market) => `${market.city} (${market.error})`).join(', ')}.`
                : '') +
              areaNote +
              nonProspectsNote
          : `No new businesses this time: all ${skipped} results are already in your list. Search again to sweep the next areas, or switch category.`
      );
      setTimeout(() => setFetchMessage(''), 10000);
    } catch (err) {
      setFetchMessage(
        err.message === 'Failed to fetch'
          ? 'Cannot reach the map service. Check your connection and try again.'
          : err.message
      );
    } finally {
      setIsFetchingLive(false);
    }
  };

  // Reads the contact details published on the lead's own website: an address, the social pages
  // and a WhatsApp link. The fetch runs on the server because a page on another domain cannot be
  // read from the browser.
  const lookupContacts = async (website) => {
    const response = await fetch('/api/find-email', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ website })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'That website could not be read.');
    return {
      emails: Array.isArray(data.emails) ? data.emails : [],
      socials: data.socials && typeof data.socials === 'object' ? data.socials : {},
      whatsapp: typeof data.whatsapp === 'string' ? data.whatsapp : ''
    };
  };

  // One website read can add three channels at once, and nothing already on file is replaced
  const applyLookup = (lead, result) => {
    const socials = result?.socials || {};
    const emails = result?.emails || [];
    return {
      ...lead,
      email: lead.email || emails[0] || '',
      altEmails: lead.altEmails?.length ? lead.altEmails : emails.slice(1),
      facebook: lead.facebook || socials.facebook || '',
      instagram: lead.instagram || socials.instagram || '',
      linkedin: lead.linkedin || socials.linkedin || '',
      // A WhatsApp link on the site carries the number in international form; it is normalised
      // anyway so a local "0100…" cannot be saved with its trunk zero
      whatsapp: lead.whatsapp || leadPhoneFor(result?.whatsapp, lead.country)
    };
  };

  const handleFindEmail = async (lead) => {
    if (!lead.website || emailBusy[lead.id]) return;
    setEmailBusy((prev) => ({ ...prev, [lead.id]: true }));
    try {
      const result = await lookupContacts(lead.website);
      const next = applyLookup(lead, result);
      const gained = [
        next.email && !lead.email ? next.email : '',
        next.whatsapp && !lead.whatsapp ? 'a WhatsApp number' : '',
        next.facebook && !lead.facebook ? 'a Facebook page' : '',
        next.instagram && !lead.instagram ? 'an Instagram page' : '',
        next.linkedin && !lead.linkedin ? 'a LinkedIn page' : ''
      ].filter(Boolean);

      if (gained.length === 0) {
        setEmailLookupMessage(`${lead.company} publishes no email, social page or WhatsApp link on ${lead.website}.`);
      } else {
        setLeads((prev) => prev.map((item) => (item.id === lead.id ? applyLookup(item, result) : item)));
        setEmailLookupMessage(`Added ${gained.join(', ')} for ${lead.company}.`);
      }
    } catch (err) {
      setEmailLookupMessage(err.message);
    } finally {
      setEmailBusy((prev) => {
        const next = { ...prev };
        delete next[lead.id];
        return next;
      });
      setTimeout(() => setEmailLookupMessage(''), 9000);
    }
  };

  // Reads each lead's website once and merges whatever it publishes: an address, social pages
  // and a WhatsApp link. Three at a time, because every read is a real page fetch.
  const enrichMany = async (targets, { announce = true } = {}) => {
    const queue = targets.filter((lead) => lead.website).slice(0, 12);
    if (queue.length === 0) return { emails: 0, socials: 0, whatsapp: 0, checked: 0 };

    if (announce) {
      setEmailLookupMessage(
        `Reading ${queue.length} website${queue.length === 1 ? '' : 's'} for emails, social pages and WhatsApp numbers…`
      );
    }

    let emails = 0;
    let socials = 0;
    let whatsapp = 0;
    let checked = 0;

    for (let i = 0; i < queue.length; i += 3) {
      const chunk = queue.slice(i, i + 3);
      const results = await Promise.all(
        chunk.map(async (lead) => {
          try {
            return { lead, result: await lookupContacts(lead.website) };
          } catch (err) {
            return { lead, result: null };
          }
        })
      );

      const merged = new Map();
      for (const { lead, result } of results) {
        if (!result) continue;
        const next = applyLookup(lead, result);
        if (next.email && !lead.email) emails += 1;
        if (
          (next.facebook && !lead.facebook) ||
          (next.instagram && !lead.instagram) ||
          (next.linkedin && !lead.linkedin)
        ) {
          socials += 1;
        }
        if (next.whatsapp && !lead.whatsapp) whatsapp += 1;
        merged.set(lead.id, next);
      }

      if (merged.size > 0) setLeads((prev) => prev.map((item) => merged.get(item.id) || item));
      checked += chunk.length;
      if (announce) {
        setEmailLookupMessage(
          `Checked ${checked} of ${queue.length} websites — ${emails} email${emails === 1 ? '' : 's'}, ` +
            `${socials} social page${socials === 1 ? '' : 's'} and ${whatsapp} WhatsApp number${whatsapp === 1 ? '' : 's'} found.`
        );
      }
    }

    return { emails, socials, whatsapp, checked };
  };

  // The bulk button covers the whole visible list, not only the leads a search just added
  const handleFindMissingEmails = async () => {
    const targets = visibleLeads.filter(
      (lead) => lead.website && (!lead.email || !(lead.facebook || lead.instagram || lead.linkedin))
    );
    if (targets.length === 0) {
      setEmailLookupMessage('Every lead with a website already has an email or a social page.');
      return;
    }

    const result = await enrichMany(targets);
    setEmailLookupMessage(
      `Finished: added ${result.emails} email${result.emails === 1 ? '' : 's'}, ${result.socials} social ` +
        `page${result.socials === 1 ? '' : 's'} and ${result.whatsapp} WhatsApp number${result.whatsapp === 1 ? '' : 's'} ` +
        `from ${result.checked} website${result.checked === 1 ? '' : 's'}.`
    );
    setTimeout(() => setEmailLookupMessage(''), 12000);
  };

  // The list is shared, so everyone works from the same leads: an employee can see that a
  // colleague already emailed a business instead of writing to it twice
  const isAdmin = currentUser.role === 'Admin' || currentUser.permissions.admin;

  const selectedLeads = leads.filter((lead) => selectedLeadIds.includes(String(lead.id)));

  const toggleLeadSelection = (id) => {
    const key = String(id);
    setSelectedLeadIds((prev) => (prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key]));
  };

  // One delete-and-undo path for both buttons: the rows go for the whole team, and the same
  // 30-second strip brings them back. The caller words the message it wants shown.
  const removeLeadsWithUndo = async (batch, message) => {
    await deleteSharedLeads(batch);
    undoDeadline.current = Date.now() + UNDO_WINDOW_MS;
    // A batch already waiting to be undone stays undoable: the two are offered together
    setDeletedBatch((prev) => (prev ? [...prev, ...batch] : batch));
    const gone = new Set(batch.map((lead) => String(lead.id)));
    setLeads((prev) => prev.filter((lead) => !gone.has(String(lead.id))));
    setSelectedLeadIds((prev) => prev.filter((id) => !gone.has(id)));
    setFetchMessage(message || `Deleted ${batch.length} lead${batch.length === 1 ? '' : 's'}.`);
    setTimeout(() => setFetchMessage(''), 8000);
  };

  const handleDeleteSelected = async () => {
    if (!isAdmin || selectedLeads.length === 0 || isDeleting) return;

    const label = selectedLeads.length === 1 ? `“${selectedLeads[0].name}”` : `${selectedLeads.length} leads`;
    if (!window.confirm(`Delete ${label}? It is removed from the team's list for everyone.`)) return;

    setIsDeleting(true);
    try {
      await removeLeadsWithUndo(selectedLeads);
    } catch (err) {
      setFetchMessage(err.message);
    } finally {
      setIsDeleting(false);
    }
  };

  // Tagging a fresh sweep one row at a time is slow, so the offer can be set for every selected
  // lead at once. It is the same edit as a row's own list — marked here and stamped by the shared
  // store — so it reaches the team and the newest edit still wins.
  const handleTagSelected = (solution) => {
    if (selectedLeads.length === 0) return;

    const targets = new Set(selectedLeads.map((lead) => String(lead.id)));
    setLeads((prev) =>
      prev.map((item) => (targets.has(String(item.id)) ? tagSolution(item, solution, currentUser?.name || '') : item))
    );
    // The rows may leave the view (under "No offer tagged yet"), so a selection nobody can see is
    // cleared rather than left behind for the delete button
    const count = selectedLeads.length;
    setSelectedLeadIds([]);

    setFetchMessage(
      SOLUTION_OPTIONS.includes(solution)
        ? `Tagged ${count} lead${count === 1 ? '' : 's'} as ${solution} for the team.`
        : `Cleared the offer on ${count} lead${count === 1 ? '' : 's'} for the team.`
    );
    setTimeout(() => setFetchMessage(''), 8000);
  };

  // The same offer for the leads the last sweep added: the sweep picker tags them as they arrive,
  // and this catches up with a sweep that ran before an offer was chosen.
  const handleTagSweepLeads = (solution) => {
    if (sweepNewIds.size === 0) return;

    setLeads((prev) =>
      prev.map((item) =>
        sweepNewIds.has(String(item.id)) ? tagSolution(item, solution, currentUser?.name || '') : item
      )
    );
    setFetchMessage(
      `Tagged the ${sweepNewIds.size} lead${sweepNewIds.size === 1 ? '' : 's'} this sweep added as ${solution} for the team.`
    );
    setTimeout(() => setFetchMessage(''), 8000);
  };

  // A lead the team has already touched keeps its history, so the bulk cleanup never removes one
  const workedLeadIds = new Set((callLogs || []).map((log) => String(log.leadId ?? '')).filter(Boolean));
  const isWorkedLead = (lead) => {
    if (!lead) return true;
    if (lead.contactedBy || lead.contactedAt || lead.statusBy || lead.statusAt || lead.owner) return true;
    if (lead.status && lead.status !== 'New') return true;
    return workedLeadIds.has(String(lead.id));
  };

  // The cleanup's two lists from one pass: the rows it may remove, and the matching rows the team
  // already worked, which keep their history and are only reported
  const cleanupSplit = (list) => {
    const institutional = list.filter((lead) =>
      strictInstitutionReason({ name: lead.name || lead.company || '', website: lead.website || '' })
    );
    const removable = institutional.filter((lead) => !isWorkedLead(lead));
    return { removable, kept: institutional.length - removable.length };
  };

  // Rows fetched before the filter existed are still in the list. A stored lead keeps no map tags,
  // so the name, and the website when one is on file, are what is checked; the removal goes through
  // the same server call and the same undo window as a manual delete.
  const handleCleanupNonProspects = async () => {
    if (!isAdmin || isDeleting) return;

    const { removable: targets, kept } = cleanupSplit(leads);
    if (targets.length === 0) {
      setFetchMessage(
        kept > 0
          ? `Nothing to remove: the ${kept} institutional listing${kept === 1 ? '' : 's'} left ${kept === 1 ? 'has' : 'have'} already been contacted or worked, so ${kept === 1 ? 'it stays' : 'they stay'}.`
          : 'No consulates, government offices or landmarks in the list.'
      );
      setTimeout(() => setFetchMessage(''), 8000);
      return;
    }

    const label = `${targets.length} consulate, government office or landmark listing${targets.length === 1 ? '' : 's'}`;
    if (!window.confirm(`Remove ${label} from the team's list for everyone?`)) return;

    setIsDeleting(true);
    try {
      await removeLeadsWithUndo(
        targets,
        `Removed ${label} that are not sales prospects.` +
          (kept > 0 ? ` ${kept} already contacted ${kept === 1 ? 'was' : 'were'} left alone.` : '')
      );
    } catch (err) {
      setFetchMessage(err.message);
    } finally {
      setIsDeleting(false);
    }
  };

  // The window closes on its own; the strip disappears instead of lingering as a stale offer.
  // The interval clears itself at zero rather than re-rendering this screen every second while
  // the undo strip is already gone.
  useEffect(() => {
    if (!deletedBatch) return undefined;
    let timer = null;
    let done = false;
    const tick = () => {
      const left = Math.max(0, Math.ceil((undoDeadline.current - Date.now()) / 1000));
      setUndoSeconds(left);
      if (left === 0) {
        done = true;
        if (timer) clearInterval(timer);
        timer = null;
        setDeletedBatch(null);
      }
    };
    tick();
    if (!done) timer = setInterval(tick, 1000);
    return () => {
      done = true;
      if (timer) clearInterval(timer);
    };
  }, [deletedBatch]);

  const handleUndoDelete = async () => {
    if (!deletedBatch || isRestoring) return;

    const batch = deletedBatch;
    setIsRestoring(true);
    try {
      await restoreSharedLeads(batch);
      setLeads((prev) => {
        const known = new Set(prev.map((lead) => String(lead.id)));
        const add = batch.filter((lead) => !known.has(String(lead.id)));
        return add.length ? [...add, ...prev] : prev;
      });
      setDeletedBatch(null);
      setUndoSeconds(0);
      setFetchMessage(`Restored ${batch.length} lead${batch.length === 1 ? '' : 's'} for the team.`);
      setTimeout(() => setFetchMessage(''), 8000);
    } catch (err) {
      setFetchMessage(err.message);
    } finally {
      setIsRestoring(false);
    }
  };
  const visibleLeads = leads;

  // How many of the team's leads still have no offer, so the filter can say so at a glance rather
  // than leaving the untagged rows to be discovered one by one
  const untaggedCount = visibleLeads.filter((lead) => matchesSolution(lead, UNTAGGED_FILTER)).length;

  // How many of the last sweep's new leads still have no offer. The summary offers this count as
  // its next click, and it falls as the agent tags them, so it never points at finished work
  const sweepNewUntaggedCount = visibleLeads.filter(
    (lead) => sweepNewIds.has(String(lead.id)) && !solutionOf(lead)
  ).length;

  // A swept lead arrives with no interest recorded, so its row is where the team tags it; the IT
  // Solutions filter can only narrow by offer once the leads carry one
  const setLeadSolution = (lead, solution) => {
    setLeads((prev) =>
      prev.map((item) =>
        String(item.id) === String(lead.id) ? tagSolution(item, solution, currentUser?.name || '') : item
      )
    );
  };

  // What the one-click cleanup would remove, so the button never invites a click that does nothing
  const { removable: nonProspectLeads } = cleanupSplit(visibleLeads);

  // Filter logic (the rules themselves live above, beside the add-lead handler that reuses them)
  const filteredLeads = visibleLeads.filter(leadMatchesFilters);

  // Newest first, so page 1 is the top of the list: the lead a sweep just added is the first row
  // instead of being buried on the last page of a long list
  const sortedLeads = sortNewestFirst(filteredLeads);
  const pageCount = pageCountFor(sortedLeads.length);
  // A filter can shrink the list under the page the table is on
  const currentPage = clampPage(page, pageCount);
  const pagedLeads = pageSlice(sortedLeads, currentPage);
  const { first: firstShown, last: lastShown } = pageRange(sortedLeads.length, currentPage);

  // The untagged rows on the page, chosen by the same rule the Untagged filter uses, so what a
  // page-level tag touches is exactly what that view would list
  const untaggedOnPage = pagedLeads.filter((lead) => matchesSolution(lead, UNTAGGED_FILTER));

  // One offer for every untagged row on the page, so a fresh sweep is worked a page at a time
  // instead of a row at a time. Only untagged rows are touched: an offer someone chose is kept.
  const handleTagPageUntagged = (solution) => {
    if (untaggedOnPage.length === 0) return;

    const targets = new Set(untaggedOnPage.map((lead) => String(lead.id)));
    setLeads((prev) =>
      prev.map((item) =>
        targets.has(String(item.id)) && matchesSolution(item, UNTAGGED_FILTER)
          ? tagSolution(item, solution, currentUser?.name || '')
          : item
      )
    );
    setFetchMessage(
      `Tagged ${untaggedOnPage.length} untagged lead${untaggedOnPage.length === 1 ? '' : 's'} on this page as ${solution} for the team.`
    );
    setTimeout(() => setFetchMessage(''), 8000);
  };

  // Newest first means the leads a sweep just added are the first rows on page 1, so the sweep
  // summary comes back to the top of the list instead of jumping to its end
  const showNewestSweepLeads = () => {
    setPage(1);
    if (tableRef.current) tableRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // The sweep's untagged button filters instead of jumping: the new rows lead the list because it
  // is newest first, and the filter keeps the whole untagged backlog together to work through
  const showUntaggedSweepLeads = () => {
    setSolutionFilter(UNTAGGED_FILTER);
    if (tableRef.current) tableRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // A page number for the ends and for the pages around the current one; the gaps become "…"
  const pageNumbers = pageNumbersFor(pageCount, currentPage);

  // A new filter means a new list, so it starts at page 1; a shrinking list cannot leave the
  // table pointing at a page that is no longer there
  useEffect(() => {
    setPage(1);
  }, [
    searchTerm,
    countryFilter,
    solutionFilter,
    statusFilter,
    websiteFilter,
    emailFilter,
    contactFilter,
    channelFilter
  ]);

  useEffect(() => {
    if (page !== currentPage) setPage(currentPage);
  }, [page, currentPage]);

  const allFilteredSelected = isPageSelected(pagedLeads, selectedLeadIds);

  // Select-all covers the page on screen, so a bulk delete cannot take rows the agent never saw
  const toggleSelectAllVisible = () => {
    setSelectedLeadIds((prev) => togglePageSelection(pagedLeads, prev));
  };

  // The employees who have contacted someone in this list, so the filter only offers real names
  const contactedByNames = [...new Set(visibleLeads.map((lead) => lead.contactedBy).filter(Boolean))].sort();

  const noWebsiteCount = visibleLeads.filter((lead) => !lead.website).length;
  const emailCount = visibleLeads.filter((lead) => lead.email).length;
  const whatsappCount = visibleLeads.filter(isWhatsAppLead).length;
  const socialCount = visibleLeads.filter((lead) => lead.facebook || lead.instagram || lead.linkedin).length;
  const missingContactCount = visibleLeads.filter(
    (lead) => lead.website && (!lead.email || !(lead.facebook || lead.instagram || lead.linkedin))
  ).length;

  const getStatusBadge = (status) => {
    switch (status) {
      case 'Deal Completed':
        return (
          <span className="px-2.5 py-1 bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 rounded-full text-xs font-semibold flex items-center w-max">
            <CheckCircle className="w-3 h-3 mr-1" /> Deal Completed
          </span>
        );
      case 'Replied':
        return (
          <span className="px-2.5 py-1 bg-teal-100 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 rounded-full text-xs font-semibold flex items-center w-max">
            <MessageCircle className="w-3 h-3 mr-1" /> Replied
          </span>
        );
      case 'Considering':
        return (
          <span className="px-2.5 py-1 bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 rounded-full text-xs font-semibold flex items-center w-max">
            <Clock className="w-3 h-3 mr-1" /> Considering
          </span>
        );
      case 'Qualified':
        return (
          <span className="px-2.5 py-1 bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 rounded-full text-xs font-semibold flex items-center w-max">
            <Sparkles className="w-3 h-3 mr-1" /> Qualified
          </span>
        );
      case 'Contacted':
        return (
          <span className="px-2.5 py-1 bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 rounded-full text-xs font-semibold flex items-center w-max">
            <PhoneCall className="w-3 h-3 mr-1" /> Contacted
          </span>
        );
      case 'Denied':
        return (
          <span className="px-2.5 py-1 bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 rounded-full text-xs font-semibold flex items-center w-max">
            <XCircle className="w-3 h-3 mr-1" /> Denied
          </span>
        );
      default:
        return (
          <span className="px-2.5 py-1 glass-soft text-[var(--text-primary)]/80 rounded-full text-xs font-semibold flex items-center w-max">
            New
          </span>
        );
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Actions */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-[var(--text-primary)] flex items-center">
            <Users className="w-7 h-7 mr-2 text-blue-600" />
            Leads Generator Sub-System ({isAdmin ? 'All Leads' : 'My Leads'})
          </h1>
          <p className="text-sm text-muted mt-1">
            {isAdmin
              ? "Admin View: the team's shared leads for Canada, the USA and Egypt (Websites, Web Portals, Mobile Apps), with each contact credited to the employee who made it."
              : `Team View: the same shared leads the admins see. Logged in as ${currentUser.name}.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isAdmin && (
            <button
              onClick={handleCleanupNonProspects}
              disabled={isDeleting || nonProspectLeads.length === 0}
              title="Remove the consulates, government offices and landmarks nobody has contacted yet; worked leads are kept"
              className="px-4 py-2.5 bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white font-medium rounded-xl shadow-md transition-all flex items-center space-x-2 text-sm"
            >
              <Building2 className="w-4 h-4" />
              <span>Clean Up Consulates &amp; Landmarks ({nonProspectLeads.length})</span>
            </button>
          )}
          <select
            value={fetchCategory}
            onChange={(e) => {
              setFetchCategory(e.target.value);
              setCategoryChosenByAgent(true);
            }}
            title={
              countryFilter === 'Egypt'
                ? 'Shops, restaurants and clinics are the best covered listings in Egypt'
                : undefined
            }
            className="py-2.5 px-3 glass-input rounded-xl text-sm"
          >
            {CATEGORY_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
          <select
            value={sweepSolution}
            onChange={(event) => setSweepSolution(event.target.value)}
            title="Offers to tag the leads this sweep adds; nothing is tagged until you choose one"
            aria-label="IT solution for the leads this sweep adds"
            className="py-2.5 px-3 glass-input rounded-xl text-sm"
          >
            <option value="">Tag new leads: no offer</option>
            {SOLUTION_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <button
            onClick={handleFetchLiveLeads}
            disabled={isFetchingLive}
            className="px-4 py-2.5 goldbtn font-semibold rounded-xl transition-all flex items-center space-x-2 text-sm"
          >
            <RefreshCw className={`w-4 h-4 ${isFetchingLive ? 'animate-spin' : ''}`} />
            <span>{isFetchingLive ? 'Searching...' : 'Fetch Real Business Leads'}</span>
          </button>
          <button
            onClick={handleFindMissingEmails}
            disabled={missingContactCount === 0}
            title="Read each lead's own website for an email address, social pages and a WhatsApp link"
            className="px-4 py-2.5 glass-soft hover:bg-white/15 disabled:opacity-50 text-[var(--text-primary)]/85 font-medium rounded-xl transition-all flex items-center space-x-2 text-sm"
          >
            <AtSign className="w-4 h-4" />
            <span>Find Emails &amp; Socials ({missingContactCount})</span>
          </button>
          <button
            onClick={openAddModal}
            className="px-4 py-2.5 glass-soft hover:bg-white/15 text-[var(--text-primary)]/85 font-medium rounded-xl transition-all flex items-center space-x-2 text-sm"
          >
            <Plus className="w-4 h-4" />
            <span>Add Lead Manually</span>
          </button>
          <select
            value=""
            onChange={(event) => {
              if (event.target.value) handleTagSelected(event.target.value);
            }}
            disabled={selectedLeads.length === 0}
            title="Set the offer for every selected lead, for the whole team"
            aria-label="Set the IT solution for the selected leads"
            className="py-2.5 px-3 glass-input rounded-xl text-sm disabled:opacity-40"
          >
            <option value="">Tag selected ({selectedLeads.length})…</option>
            {SOLUTION_OPTIONS.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
            <option value="No offer">No offer</option>
          </select>
          {isAdmin && (
            <button
              onClick={handleDeleteSelected}
              disabled={selectedLeads.length === 0 || isDeleting}
              title="Delete the selected leads from the team's list"
              className="px-4 py-2.5 bg-red-600 hover:bg-red-700 disabled:opacity-40 text-white font-medium rounded-xl shadow-md transition-all flex items-center space-x-2 text-sm"
            >
              <Trash2 className="w-4 h-4" />
              <span>{isDeleting ? 'Deleting…' : `Delete Selected (${selectedLeads.length})`}</span>
            </button>
          )}
        </div>

        {countryFilter === 'All' && (
          <p className="text-[11px] text-muted">
            Each search sweeps two areas across <span className="font-semibold text-[var(--text-primary)]">Canada</span>
            , the <span className="font-semibold text-[var(--text-primary)]">USA</span> and{' '}
            <span className="font-semibold text-[var(--text-primary)]">Egypt</span>, rotating through regions all over
            each country, and merges the results. Search again to sweep the next areas; pick a country to sweep only
            that one.
          </p>
        )}

        {countryFilter === 'Egypt' && (
          <p className="text-[11px] text-muted">
            Egyptian listings are richest in shops, restaurants and clinics, so the search starts on{' '}
            <span className="font-semibold text-[var(--text-primary)]">Retail &amp; shops</span>. Choose another
            category above to override it.
          </p>
        )}
      </div>

      {fetchMessage && (
        <div className="p-4 accent-pill border border-blue-200 dark:border-blue-900 rounded-2xl text-xs text-blue-800 dark:text-blue-300 font-medium flex flex-wrap items-center gap-2">
          <Database className="w-4 h-4 text-blue-600 animate-pulse" />
          <span>{fetchMessage}</span>
          {sweepNewCount > 0 && (
            <div className="ml-auto flex flex-wrap items-center gap-2">
              {/* A sweep with no offer chosen leaves its rows untagged, so the summary points at
                  that work instead of only at the rows themselves. Amber, not gold: this warns
                  about work left, while gold buttons are the actions that do something. */}
              {sweepNewUntaggedCount > 0 && (
                <button
                  type="button"
                  onClick={showUntaggedSweepLeads}
                  title="List only the leads with no offer, so the ones this sweep added can be tagged"
                  className="whitespace-nowrap rounded-lg bg-amber-400 px-3 py-1.5 font-semibold text-amber-950 transition-colors hover:bg-amber-300"
                >
                  {sweepNewUntaggedCount} {sweepNewUntaggedCount === 1 ? 'needs' : 'need'} an offer
                </button>
              )}
              <button
                type="button"
                onClick={showNewestSweepLeads}
                className="whitespace-nowrap rounded-lg glass-soft px-3 py-1.5 font-semibold text-[var(--text-primary)]/85 transition-colors hover:bg-white/15"
              >
                Show newest {sweepNewCount}
              </button>
            </div>
          )}
        </div>
      )}

      {deletedBatch && (
        <div className="p-4 rounded-2xl border border-amber-300/60 bg-amber-50/70 dark:border-amber-900 dark:bg-amber-950/20 text-xs flex flex-wrap items-center justify-between gap-3">
          <span className="flex items-center gap-2 font-medium text-amber-800 dark:text-amber-300">
            <Undo2 className="w-4 h-4" />
            Deleted {deletedBatch.length} lead{deletedBatch.length === 1 ? '' : 's'} for the whole team. Undo available
            for {undoSeconds}s.
          </span>
          <button
            onClick={handleUndoDelete}
            disabled={isRestoring}
            className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white font-semibold"
          >
            {isRestoring ? 'Restoring…' : 'Undo delete'}
          </button>
        </div>
      )}

      {emailLookupMessage && (
        <div className="p-4 accent-pill border border-emerald-200 dark:border-emerald-900 rounded-2xl text-xs text-emerald-800 dark:text-emerald-300 font-medium flex items-center space-x-2">
          <AtSign className="w-4 h-4 text-emerald-600" />
          <span>{emailLookupMessage}</span>
        </div>
      )}

      {/* Filters & Search Bar */}
      <div className="glass p-4 space-y-4">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
          {/* Search */}
          <div className="relative col-span-1 sm:col-span-2">
            <Search className="absolute left-3.5 top-3 w-4 h-4 text-muted" />
            <input
              type="text"
              placeholder="Search by name, company, phone, or region..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-10 pr-4 py-2.5 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            />
          </div>

          {/* Country Filter */}
          <div>
            <select
              value={countryFilter}
              onChange={(e) => handleCountryChange(e.target.value)}
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">All Countries (mixed search)</option>
              {LEAD_COUNTRIES.map((country) => (
                <option key={country} value={country}>
                  {country}
                </option>
              ))}
            </select>
          </div>

          {/* Solution Filter */}
          <div>
            <select
              value={solutionFilter}
              onChange={(e) => setSolutionFilter(e.target.value)}
              title="Lists only the leads tagged with that offer; the untagged ones are under No offer tagged yet"
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">All IT Solutions</option>
              <option value={UNTAGGED_FILTER}>
                No offer tagged yet{untaggedCount > 0 ? ` (${untaggedCount})` : ''}
              </option>
              <option value="Website">Website</option>
              <option value="Web Portal">Web Portal</option>
              <option value="Mobile App">Mobile App</option>
            </select>
            {untaggedCount > 0 && solutionFilter !== UNTAGGED_FILTER && (
              <button
                type="button"
                onClick={() => setSolutionFilter(UNTAGGED_FILTER)}
                title="List only the leads with no offer"
                className="mt-1 inline-flex items-center gap-1 rounded-full border border-amber-400/40 bg-amber-400/10 px-2 py-0.5 text-[10px] font-semibold text-amber-500 transition-colors hover:bg-amber-400/20"
              >
                {untaggedCount} lead{untaggedCount === 1 ? '' : 's'} with no offer — tag them
              </button>
            )}
          </div>

          {/* Website Filter: a business with no site is the easiest website sale */}
          <div>
            <select
              value={websiteFilter}
              onChange={(e) => setWebsiteFilter(e.target.value)}
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">Any Website Status</option>
              <option value="NoWebsite">No website — best prospects</option>
              <option value="HasWebsite">Already has a website</option>
            </select>
          </div>

          {/* Email Filter: narrows the list to the leads outreach can actually reach */}
          <div>
            <select
              value={emailFilter}
              onChange={(e) => setEmailFilter(e.target.value)}
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">Any Email Status</option>
              <option value="WithEmail">Has an email — ready to write</option>
              <option value="NoEmail">No email yet</option>
            </select>
          </div>

          {/* Channel filter: hides the switchboard-only listings outreach cannot use */}
          <div>
            <select
              value={channelFilter}
              onChange={(e) => setChannelFilter(e.target.value)}
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">Any Contact Channel</option>
              <option value="Whatsapp">WhatsApp number on file</option>
              <option value="Email">Has an email</option>
              <option value="Social">Has a social page</option>
              <option value="Website">Has a website</option>
            </select>
          </div>

          {/* Contact Filter: whose last contact this was, so a manager can review one person */}
          <div>
            <select
              value={contactFilter}
              onChange={(e) => setContactFilter(e.target.value)}
              className="w-full py-2.5 px-3 glass-input rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-600 dark:text-white"
            >
              <option value="All">Contacted by anyone</option>
              <option value="None">Not contacted yet</option>
              {contactedByNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex items-center justify-between pt-2 border-t border-[var(--glass-border)] text-xs text-muted">
          <span>
            Matching <strong>{filteredLeads.length}</strong> of <strong>{visibleLeads.length}</strong> leads
            {solutionFilter !== 'All' && solutionFilter !== UNTAGGED_FILTER && (
              <span className="text-blue-500/90"> · only leads tagged {solutionFilter}</span>
            )}
            {solutionFilter === UNTAGGED_FILTER && (
              <span className="text-blue-500/90"> · set an offer in a lead's Solution cell to move it</span>
            )}
            <span className="text-emerald-500/90">
              {' '}
              · <strong>{emailCount}</strong> with an email
            </span>
            <span className="text-emerald-500/90">
              {' '}
              · <strong>{whatsappCount}</strong> on WhatsApp
            </span>
            <span className="text-blue-500/90">
              {' '}
              · <strong>{socialCount}</strong> with a social page
            </span>
            {noWebsiteCount > 0 && (
              <span className="text-amber-400/90">
                {' '}
                · <strong>{noWebsiteCount}</strong> have no website
              </span>
            )}
            <span className="opacity-60"> · lead data © OpenStreetMap contributors</span>
          </span>
          <div className="flex items-center space-x-2">
            <span>Status Filter:</span>
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="py-1 px-2 glass-input rounded-lg text-xs dark:text-white"
            >
              <option value="All">All Statuses</option>
              <option value="New">New</option>
              <option value="Contacted">Contacted</option>
              <option value="Qualified">Qualified</option>
              <option value="Considering">Considering</option>
              <option value="Deal Completed">Deal Completed</option>
              <option value="Denied">Denied</option>
            </select>
          </div>
        </div>
      </div>

      {/* Leads Table */}
      <div ref={tableRef} className="glass overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="glass-head text-xs font-semibold uppercase tracking-wider text-muted">
                {isAdmin && (
                  <th className="py-3.5 px-3 w-10">
                    <input
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllVisible}
                      aria-label="Select all leads on this page"
                      title={`Select the ${pagedLeads.length} lead${pagedLeads.length === 1 ? '' : 's'} on this page`}
                      className="h-4 w-4 rounded accent-blue-600 cursor-pointer"
                    />
                  </th>
                )}
                <th className="py-3.5 px-4">Contact & Company</th>
                <th className="py-3.5 px-4">Phone & Region</th>
                <th className="py-3.5 px-4">Solution</th>
                <th className="py-3.5 px-4">Potential Value</th>
                <th className="py-3.5 px-4">Status</th>
                <th className="py-3.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.07] text-sm">
              {filteredLeads.length === 0 ? (
                <tr>
                  <td colSpan={isAdmin ? 7 : 6} className="text-center py-12 text-muted">
                    No leads found matching your filters. Click "Fetch Live Business Leads (API)" to ingest live leads.
                  </td>
                </tr>
              ) : (
                pagedLeads.map((lead) => (
                  <tr
                    key={lead.id}
                    className={`row-hover transition-colors ${
                      sweepNewIds.has(String(lead.id)) ? 'bg-emerald-500/[0.06]' : ''
                    }`}
                  >
                    {isAdmin && (
                      <td className="py-4 px-3 align-top">
                        <input
                          type="checkbox"
                          checked={selectedLeadIds.includes(String(lead.id))}
                          onChange={() => toggleLeadSelection(lead.id)}
                          aria-label={`Select ${lead.name}`}
                          className="mt-1 h-4 w-4 rounded accent-blue-600 cursor-pointer"
                        />
                      </td>
                    )}
                    <td className="py-4 px-4">
                      <div className="font-semibold text-[var(--text-primary)]">
                        {lead.name}
                        {sweepNewIds.has(String(lead.id)) && (
                          <span className="ml-2 inline-flex items-center rounded px-1.5 py-0.5 align-middle text-[9px] font-bold uppercase tracking-wider bg-emerald-500/20 text-emerald-300">
                            New
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-muted flex items-center mt-0.5">
                        <Building2 className="w-3 h-3 mr-1 text-muted" /> {lead.company}
                      </div>
                      {lead.email ? (
                        <div className="text-xs mt-1 flex items-center text-emerald-600 dark:text-emerald-400">
                          <AtSign className="w-3 h-3 mr-1 shrink-0" />
                          <span className="truncate max-w-[190px]" title={lead.email}>
                            {lead.email}
                          </span>
                        </div>
                      ) : lead.website ? (
                        <button
                          onClick={() => handleFindEmail(lead)}
                          disabled={Boolean(emailBusy[lead.id])}
                          title={`Read the contact address published on ${lead.website}`}
                          aria-label={`Find the email address for ${lead.name || lead.company || 'this lead'}`}
                          className="mt-1 px-1.5 py-0.5 rounded text-[10px] font-bold border border-amber-400/30 bg-amber-400/15 text-amber-300 inline-flex items-center disabled:opacity-60"
                        >
                          <AtSign className="w-3 h-3 mr-1" />
                          {emailBusy[lead.id] ? 'Looking…' : 'Find email'}
                        </button>
                      ) : (
                        <div className="text-[10px] text-muted mt-1">
                          {lead.facebook || lead.instagram
                            ? 'no email on file · check the social page'
                            : 'no email · no website to check'}
                        </div>
                      )}
                      {(lead.facebook || lead.instagram || lead.linkedin) && (
                        <div className="flex items-center gap-2 mt-1 text-[10px] font-semibold">
                          {lead.facebook && (
                            <a
                              href={lead.facebook.startsWith('http') ? lead.facebook : `https://${lead.facebook}`}
                              target="_blank"
                              rel="noreferrer"
                              title="Open the Facebook page — its About tab shows contact details"
                              aria-label={`Open ${lead.name || lead.company || 'this lead'}'s Facebook page — its About tab shows contact details`}
                              className="text-blue-500 hover:underline inline-flex items-center"
                            >
                              <ExternalLink className="w-3 h-3 mr-0.5" /> Facebook
                            </a>
                          )}
                          {lead.instagram && (
                            <a
                              href={lead.instagram.startsWith('http') ? lead.instagram : `https://${lead.instagram}`}
                              target="_blank"
                              rel="noreferrer"
                              title="Open the Instagram profile — the bio often lists an email"
                              aria-label={`Open ${lead.name || lead.company || 'this lead'}'s Instagram profile — the bio often lists an email`}
                              className="text-pink-500 hover:underline inline-flex items-center"
                            >
                              <ExternalLink className="w-3 h-3 mr-0.5" /> Instagram
                            </a>
                          )}
                          {lead.linkedin && (
                            <a
                              href={lead.linkedin.startsWith('http') ? lead.linkedin : `https://${lead.linkedin}`}
                              target="_blank"
                              rel="noreferrer"
                              title="Open the LinkedIn page — decision makers can be reached there"
                              aria-label={`Open ${lead.name || lead.company || 'this lead'}'s LinkedIn page — decision makers can be reached there`}
                              className="text-sky-500 hover:underline inline-flex items-center"
                            >
                              <ExternalLink className="w-3 h-3 mr-0.5" /> LinkedIn
                            </a>
                          )}
                        </div>
                      )}
                    </td>
                    <td className="py-4 px-4">
                      <div className="font-mono text-xs font-medium text-[var(--text-primary)]">
                        {lead.displayPhone || lead.phone}
                      </div>
                      {isWhatsAppLead(lead) &&
                        (() => {
                          // The same opening line the dialler sends, so outreach reads the same
                          // wherever the conversation is started from
                          const link = whatsappLinkFor(
                            whatsappNumberFor(lead),
                            whatsAppOpeningMessage(lead, currentUser?.name)
                          );
                          const title = `This number was published as a mobile or WhatsApp line — message it on WhatsApp${lead.whatsapp ? ` (${lead.whatsapp})` : ''}`;
                          const badge =
                            'mt-1 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-emerald-400/15 text-emerald-300 border border-emerald-400/30';
                          // Without a number WhatsApp can open, the chip keeps marking the row
                          // rather than offering a button that would do nothing. Every row shows the
                          // same short badge, so the button's name carries the lead it messages:
                          // otherwise a list of these reads as one word repeated.
                          return link ? (
                            <button
                              type="button"
                              onClick={() => openWhatsAppChat(link.webLink)}
                              title={title}
                              aria-label={`Message ${lead.name || lead.company || 'this lead'} on WhatsApp`}
                              className={`${badge} cursor-pointer transition-colors hover:bg-emerald-400/25 hover:text-emerald-200 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/60`}
                            >
                              <MessageCircle className="w-3 h-3" /> WhatsApp
                            </button>
                          ) : (
                            <span title={title} className={badge}>
                              <MessageCircle className="w-3 h-3" /> WhatsApp
                            </span>
                          );
                        })()}
                      <div className="text-xs text-muted flex items-center mt-0.5">
                        <Globe className="w-3 h-3 mr-1 text-blue-500" /> {lead.country} • {lead.region}
                      </div>
                    </td>
                    <td className="py-4 px-4">
                      {solutionOf(lead) ? (
                        <select
                          value={solutionOf(lead)}
                          onChange={(e) => setLeadSolution(lead, e.target.value)}
                          title="Change the offer this lead is a candidate for"
                          aria-label={`IT solution interest for ${lead.name}`}
                          className="max-w-[130px] rounded-lg glass-input px-1.5 py-1 text-xs font-semibold text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-[#d4af37]"
                        >
                          {SOLUTION_OPTIONS.map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                          <option value="">Not specified</option>
                        </select>
                      ) : (
                        // An untagged row asks for the tag: a blank field read as a label, so the
                        // dashed chip is a select whose placeholder is the prompt itself — one
                        // control on one line, so picking an offer cannot resize the row
                        <select
                          value=""
                          onChange={(e) => setLeadSolution(lead, e.target.value)}
                          title="Choose the offer this lead is a candidate for"
                          aria-label={`Set the IT solution for ${lead.name}`}
                          className="max-w-[130px] cursor-pointer rounded-full border border-dashed border-[#d4af37]/80 bg-[#d4af37]/15 px-2.5 py-1 text-[11px] font-bold text-[var(--text-primary)] transition-colors hover:border-[#d4af37] hover:bg-[#d4af37] hover:text-[#0a0a0b] focus:outline-none focus:ring-2 focus:ring-[#d4af37]"
                        >
                          <option value="" disabled>
                            Set offer
                          </option>
                          {SOLUTION_OPTIONS.map((option) => (
                            <option key={option} value={option}>
                              {option}
                            </option>
                          ))}
                        </select>
                      )}
                      {lead.website ? (
                        <a
                          href={lead.website.startsWith('http') ? lead.website : `https://${lead.website}`}
                          target="_blank"
                          rel="noreferrer"
                          aria-label={`Open ${lead.name || lead.company || 'this lead'}'s website (${lead.website}) in a new tab`}
                          className="text-[10px] text-muted hover:text-[var(--text-primary)] underline underline-offset-2"
                        >
                          website on file
                        </a>
                      ) : (
                        <span
                          title="No website on file — the strongest prospect for a website project"
                          className="inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-400/15 text-amber-300 border border-amber-400/30"
                        >
                          <Globe className="w-3 h-3" />
                          No website
                        </span>
                      )}
                    </td>
                    <td className="py-4 px-4 font-semibold text-[var(--text-primary)]">
                      {lead.value ? (
                        `$${lead.value.toLocaleString()}`
                      ) : (
                        <span className="text-muted font-normal">—</span>
                      )}
                    </td>
                    <td className="py-4 px-4">
                      {getStatusBadge(lead.status)}
                      {lead.contactedBy && (
                        <div className="text-[10px] text-muted mt-1">
                          {lead.contactedBy}
                          {lead.contactedAt ? ` · ${new Date(lead.contactedAt).toLocaleDateString()}` : ''}
                        </div>
                      )}
                      {(() => {
                        const event =
                          requirementEvents[`id:${lead.id}`] ||
                          requirementEvents[`email:${(lead.email || '').toLowerCase()}`];
                        if (!event) return null;
                        return (
                          <button
                            onClick={onOpenRequirements}
                            title={
                              event.submittedAt
                                ? `Requirements submitted ${new Date(event.submittedAt).toLocaleString()} — open to price a quote`
                                : 'Requirements form sent, waiting for answers'
                            }
                            aria-label={`${event.submittedAt ? 'Requirements submitted' : 'Requirements form sent'} for ${lead.name || lead.company || 'this lead'} — open the Requirements panel`}
                            className={`mt-1.5 px-2 py-0.5 rounded-md text-[10px] font-bold inline-flex items-center gap-1 border ${
                              event.submittedAt
                                ? 'bg-emerald-400/15 text-emerald-300 border-emerald-400/30'
                                : 'bg-amber-400/15 text-amber-300 border-amber-400/30'
                            }`}
                          >
                            <ClipboardList className="w-3 h-3" />
                            {event.submittedAt ? 'Requirements in' : 'Form sent'}
                          </button>
                        );
                      })()}
                    </td>
                    <td className="py-4 px-4 text-right">
                      <button
                        onClick={() => {
                          onSelectLeadForCall(lead);
                          setActiveTab('dialler');
                        }}
                        aria-label={`Call ${lead.name || lead.company || 'this lead'} now`}
                        className="px-3 py-1.5 glass-soft hover:bg-white/15 text-[var(--text-primary)]/80 rounded-lg text-xs font-medium transition-all inline-flex items-center space-x-1.5"
                      >
                        <PhoneCall className="w-3.5 h-3.5" />
                        <span>Call Now</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pages: ten leads at a time, newest first */}
        {sortedLeads.length > 0 && (
          <div className="flex flex-col items-center justify-between gap-3 border-t border-[var(--glass-border)] px-4 py-3 text-xs text-muted sm:flex-row">
            <span>
              Showing{' '}
              <strong className="text-[var(--text-primary)]">
                {firstShown}–{lastShown}
              </strong>{' '}
              of <strong className="text-[var(--text-primary)]">{sortedLeads.length}</strong> leads
            </span>

            <div className="flex flex-wrap items-center gap-1">
              {/* Tagging for the rows in front of the agent: this page's untagged leads, or every
                  lead the last sweep added, so a sweep is worked a page at a time rather than a
                  row at a time */}
              {untaggedOnPage.length > 0 && (
                <select
                  value=""
                  onChange={(event) => {
                    if (event.target.value) handleTagPageUntagged(event.target.value);
                  }}
                  title="Give every untagged lead on this page one offer"
                  aria-label="Set one offer for the untagged leads on this page"
                  className="rounded-lg glass-input px-2 py-1.5 text-xs font-semibold"
                >
                  <option value="">Tag untagged on page ({untaggedOnPage.length})…</option>
                  {SOLUTION_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              )}

              {sweepNewIds.size > 0 && (
                <select
                  value=""
                  onChange={(event) => {
                    if (event.target.value) handleTagSweepLeads(event.target.value);
                  }}
                  title="Give every lead this sweep added one offer"
                  aria-label="Set one offer for the leads this sweep added"
                  className="rounded-lg glass-input px-2 py-1.5 text-xs font-semibold"
                >
                  <option value="">Tag this sweep's {sweepNewIds.size}…</option>
                  {SOLUTION_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              )}

              {/* Always available, unlike the sweep summary, so the leads a sweep added can be
                  found again after the message is gone. The order is newest first: this only
                  comes back to the first page, where the newest rows are. */}
              <button
                type="button"
                onClick={showNewestSweepLeads}
                disabled={currentPage <= 1}
                title="Jump to the first page, where the most recently added leads are"
                className="px-2.5 py-1.5 rounded-lg glass-soft font-semibold text-[var(--text-primary)] disabled:opacity-40"
              >
                Show newest{sweepNewIds.size > 0 ? ` (${sweepNewIds.size})` : ''}
              </button>

              <button
                onClick={() => setPage(Math.max(1, currentPage - 1))}
                disabled={currentPage === 1}
                className="px-2.5 py-1.5 rounded-lg glass-soft font-semibold text-[var(--text-primary)] disabled:opacity-40"
              >
                Prev
              </button>

              {pageNumbers.map((number, index) =>
                number === '…' ? (
                  <span key={`gap-${index}`} className="px-1.5 opacity-60">
                    …
                  </span>
                ) : (
                  <button
                    key={number}
                    onClick={() => setPage(number)}
                    aria-current={number === currentPage ? 'page' : undefined}
                    className={`min-w-[30px] px-2 py-1.5 rounded-lg font-semibold transition-colors ${
                      number === currentPage ? 'goldbtn' : 'glass-soft text-[var(--text-primary)] hover:bg-white/15'
                    }`}
                  >
                    {number}
                  </button>
                )
              )}

              <button
                onClick={() => setPage(Math.min(pageCount, currentPage + 1))}
                disabled={currentPage === pageCount}
                className="px-2.5 py-1.5 rounded-lg glass-soft font-semibold text-[var(--text-primary)] disabled:opacity-40"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Add Lead Modal. Rendered on the body: any ancestor with a filter or backdrop reaches
          position:fixed to itself, which put this form below the fold instead of on screen */}
      {isAddModalOpen &&
        createPortal(
          <div className="fixed inset-0 z-50 overflow-y-auto bg-black/70 p-4">
            <div className="flex min-h-full items-start justify-center">
              <div className="my-2 w-full max-w-lg overflow-hidden rounded-2xl border border-white/15 bg-black shadow-2xl">
                <div className="p-6 border-b border-[var(--glass-border)] flex items-center justify-between">
                  <h3 className="text-lg font-bold text-[var(--text-primary)]">Add New Business Lead</h3>
                  <button
                    onClick={() => setIsAddModalOpen(false)}
                    className="text-muted hover:text-slate-600 dark:hover:text-slate-200"
                  >
                    ✕
                  </button>
                </div>

                <form onSubmit={handleAddLead} className="p-6 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Contact Name *
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. John Doe"
                        value={newLead.name}
                        onChange={(e) => setNewLead({ ...newLead, name: e.target.value })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Company Name *
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="e.g. Acme Corp"
                        value={newLead.company}
                        onChange={(e) => setNewLead({ ...newLead, company: e.target.value })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Phone Number *
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="+1 (416) 555-0199"
                        value={newLead.phone}
                        onChange={(e) => {
                          setPhoneError('');
                          setNewLead({ ...newLead, phone: e.target.value });
                        }}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white font-mono"
                      />
                      {phoneError && <p className="mt-1 text-[11px] text-red-400">{phoneError}</p>}
                    </div>
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Email Address
                      </label>
                      <input
                        type="email"
                        placeholder="john@acmecorp.com"
                        value={newLead.email}
                        onChange={(e) => setNewLead({ ...newLead, email: e.target.value })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Country
                      </label>
                      <select
                        value={newLead.country}
                        onChange={(e) => {
                          const country = e.target.value;
                          // The phone field and the region follow the country, so the agent never has
                          // to know the dial code, and the region cannot stay on the last country's area
                          setNewLead((prev) => ({
                            ...prev,
                            country,
                            phone: withDialCode(prev.phone, country),
                            region: areasFor(country)[0] || ''
                          }));
                        }}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      >
                        {LEAD_COUNTRIES.map((country) => (
                          <option key={country} value={country}>
                            {country}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Region / State
                      </label>
                      {/* The country's own sweep areas are offered as suggestions; the field stays free
                      text, because a business can sit outside the areas the sweep covers */}
                      <input
                        type="text"
                        list="lead-region-options"
                        placeholder={areasFor(newLead.country)[0] || 'City or area'}
                        value={newLead.region}
                        onChange={(e) => setNewLead({ ...newLead, region: e.target.value })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      />
                      <datalist id="lead-region-options">
                        {areasFor(newLead.country).map((area) => (
                          <option key={area} value={area} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        IT Solution Interest
                      </label>
                      <select
                        value={newLead.solution}
                        onChange={(e) => setNewLead({ ...newLead, solution: e.target.value })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      >
                        <option value="Website">Website</option>
                        <option value="Web Portal">Web Portal</option>
                        <option value="Mobile App">Mobile App</option>
                      </select>
                    </div>
                    <div>
                      <label className="block z-0 block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                        Est. Value ($ USD/CAD)
                      </label>
                      <input
                        type="number"
                        value={newLead.value}
                        onChange={(e) => setNewLead({ ...newLead, value: Number(e.target.value) })}
                        className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold uppercase tracking-wider text-muted mb-1">
                      Initial Notes
                    </label>
                    <textarea
                      rows="3"
                      placeholder="Notes about business needs..."
                      value={newLead.notes}
                      onChange={(e) => setNewLead({ ...newLead, notes: e.target.value })}
                      className="w-full p-2.5 glass-input rounded-xl text-sm dark:text-white resize-none"
                    ></textarea>
                  </div>

                  <div className="flex justify-end space-x-3 pt-3 border-t border-[var(--glass-border)]">
                    <button
                      type="button"
                      onClick={() => setIsAddModalOpen(false)}
                      className="px-4 py-2 glass-soft text-[var(--text-primary)]/80 rounded-xl text-sm font-medium hover:bg-white/15 transition-all"
                    >
                      Cancel
                    </button>
                    <button type="submit" className="px-5 py-2 goldbtn rounded-xl text-sm font-semibold transition-all">
                      Save Lead
                    </button>
                  </div>
                </form>
              </div>
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
