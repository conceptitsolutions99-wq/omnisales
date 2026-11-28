// The offers the team sells, in the order the filters and the rows offer them
export const SOLUTION_OPTIONS = ['Website', 'Web Portal', 'Mobile App'];

export const solutionOf = (lead) => String(lead?.solution || '').trim();

// How each offer is named in copy: the noun for "a mobile app" and the plural for "mobile apps"
const OFFERS = {
  Website: { key: 'website', noun: 'website', plural: 'websites' },
  'Web Portal': { key: 'web-portal', noun: 'web portal', plural: 'web portals' },
  'Mobile App': { key: 'mobile-app', noun: 'mobile app', plural: 'mobile apps' }
};

// The line the outreach copy can use whatever the lead is tagged with
const OFFER_PLURALS = SOLUTION_OPTIONS.map((option) => OFFERS[option].plural);
export const OFFER_CATALOGUE = `${OFFER_PLURALS.slice(0, -1).join(', ')} and ${OFFER_PLURALS[OFFER_PLURALS.length - 1]}`;

// The offer a lead is being sold, in the words the templates use. An untagged lead is not
// quietly treated as a website: until the team tags it, the copy names what the team sells
// rather than putting words in the customer's mouth.
export const offerFor = (lead) => {
  const label = solutionOf(lead);
  const offer = OFFERS[label];
  if (!offer) {
    return { key: 'untagged', label: '', tagged: false, noun: 'website or app', plural: 'websites and apps' };
  }
  return { ...offer, label, tagged: true };
};

// Tagging from the list is an edit, not a discovery, so it carries a timestamp: the shared store
// lets the newest edit win and a browser that has not synced yet cannot untag the lead with its
// stale copy. The browser only marks that the offer changed; the store stamps it with its own
// clock, because a machine running ahead would otherwise hold a future time that every later edit
// — and so every later change of offer — would lose against.
export const tagSolution = (lead, solution, by = '') => ({
  ...lead,
  solution: SOLUTION_OPTIONS.includes(solution) ? solution : '',
  solutionEdited: true,
  solutionBy: by
});

// A sweep can tag the leads it adds, so a morning's list is not tagged row by row. The picker
// starts on no offer and that is a no-op rather than a clear: a sweep must not assume, or quietly
// untag, an offer the agent never chose.
export const tagSweptLeads = (leads = [], solution, by = '') =>
  SOLUTION_OPTIONS.includes(solution) ? leads.map((lead) => tagSolution(lead, solution, by)) : leads;

// A lead swept from the map arrives with no interest recorded. The offer filters name one offer,
// so they list only the leads tagged with it: mixing the untagged businesses into every offer made
// the filter show the same list three times. The untagged leads keep a view of their own, where
// tagging a row moves it into its offer.
export const UNTAGGED_FILTER = 'Untagged';

export const matchesSolution = (lead, filter) => {
  if (!filter || filter === 'All') return true;
  const interest = solutionOf(lead);
  if (filter === UNTAGGED_FILTER) return !interest;
  return interest === filter;
};
