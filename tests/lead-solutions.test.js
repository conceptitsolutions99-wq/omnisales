// The IT Solutions filter only narrows the list when leads carry an offer. An untagged lead is a
// candidate for every offer; a tagged one answers for its own offer alone.
const test = require('node:test');
const assert = require('node:assert/strict');

const solutions = () => import('../src/lib/lead-solutions.mjs');

test('the offers are the three the team sells', async () => {
  const { SOLUTION_OPTIONS } = await solutions();
  assert.deepEqual(SOLUTION_OPTIONS, ['Website', 'Web Portal', 'Mobile App']);
});

test('an untagged lead is listed under No offer tagged yet, not under an offer', async () => {
  const { matchesSolution } = await solutions();

  // The offer filters have to segment the list: the same untagged businesses under every offer
  // would make Website, Web Portal and Mobile App show one identical list.
  for (const filter of ['Website', 'Web Portal', 'Mobile App']) {
    assert.equal(matchesSolution({ solution: '' }, filter), false, `untagged is not under ${filter}`);
    assert.equal(matchesSolution({}, filter), false, 'a lead with no solution key is not either');
  }

  assert.equal(matchesSolution({ solution: '' }, 'Untagged'), true);
  assert.equal(matchesSolution({}, 'Untagged'), true);
  assert.equal(matchesSolution({ solution: 'Website' }, 'Untagged'), false);
  assert.equal(matchesSolution({ solution: '' }, 'All'), true);
  assert.equal(matchesSolution({ solution: 'Website' }, 'All'), true);
});

test('a tagged lead matches its own offer and nothing else', async () => {
  const { matchesSolution } = await solutions();

  const lead = { solution: 'Web Portal' };
  assert.equal(matchesSolution(lead, 'Web Portal'), true);
  assert.equal(matchesSolution(lead, 'Website'), false);
  assert.equal(matchesSolution(lead, 'Mobile App'), false);
  assert.equal(matchesSolution(lead, 'All'), true);
  assert.equal(matchesSolution(lead, 'Untagged'), false, 'a tagged lead is not in the untagged list');
});

test('the outreach copy names the offer the lead is tagged with', async () => {
  const { offerFor, OFFER_CATALOGUE } = await solutions();

  assert.equal(OFFER_CATALOGUE, 'websites, web portals and mobile apps');
  assert.deepEqual(offerFor({ solution: 'Mobile App' }), {
    key: 'mobile-app',
    noun: 'mobile app',
    plural: 'mobile apps',
    label: 'Mobile App',
    tagged: true
  });
  assert.equal(offerFor({ solution: ' Web Portal ' }).noun, 'web portal');
  assert.equal(offerFor({ solution: 'Website' }).noun, 'website');

  // An untagged lead is not quietly sold a website: the copy says what the team actually sells
  const untagged = offerFor({ solution: '' });
  assert.equal(untagged.tagged, false);
  assert.equal(untagged.noun, 'website or app');
  assert.equal(untagged.plural, 'websites and apps');
  assert.notEqual(untagged.noun, 'website');
});

test('tagging a lead only stores a real offer, and leaves the stamp to the store', async () => {
  const { tagSolution } = await solutions();

  const tagged = tagSolution({ id: 1, solution: '' }, 'Website', 'Sarah');
  assert.equal(tagged.solution, 'Website');
  assert.equal(tagged.solutionBy, 'Sarah');
  // A stamp made here would be the machine's clock: a machine running ahead would hold a future
  // time that every later edit loses against, so the edit is only marked for the store to stamp.
  assert.equal(tagged.solutionEdited, true, 'the edit is marked for the store');
  assert.equal(tagged.solutionAt, undefined, 'the browser does not set the timestamp');

  // Clearing is an edit too; a value that is not one of the offers is treated as a clear
  assert.equal(tagSolution(tagged, '', 'Sarah').solution, '');
  assert.equal(tagSolution(tagged, 'Banner ads', 'Sarah').solution, '');
  assert.equal(tagged.solution, 'Website', 'the lead handed in is not changed');
});

test('a tag the server has stamped is no longer pending in the browser', async () => {
  const { tagSolution } = await solutions();
  const { mergeLeadLists } = await import('../src/lib/lead-key.mjs');

  const phone = '+1 416 555 0199';
  const pending = tagSolution({ id: 'tag-1', phone, solution: '' }, 'Mobile App', 'Sarah');

  // The store answers with its own stamp for the tag the browser is waiting to save
  const { solutionEdited: _pending, ...saved } = pending;
  const stamped = { ...saved, solutionAt: '2026-11-28T21:00:00.000Z' };
  const [merged] = mergeLeadLists([pending], [stamped]);
  assert.equal(merged.solution, 'Mobile App');
  assert.equal(merged.solutionAt, '2026-11-28T21:00:00.000Z', "the store's stamp is kept");
  assert.equal(merged.solutionEdited, undefined, 'the pending request is spent');

  // An edit that has not reached the store is still pending, so the next push carries it
  const newer = tagSolution({ id: 'tag-1', phone, solution: '' }, 'Website', 'Sarah');
  const [stillPending] = mergeLeadLists([newer], [stamped]);
  assert.equal(stillPending.solutionEdited, true, 'the unsaved edit still needs the store');
  assert.equal(stillPending.solution, 'Website');
});

test('a browser that did not make the edit takes the server\'s newer offer', async () => {
  const { mergeLeadLists } = await import('../src/lib/lead-key.mjs');

  const phone = '+1 416 555 0177';
  const local = {
    id: 'adopt-1',
    phone,
    solution: 'Website',
    solutionAt: '2026-11-28T20:00:00.000Z',
    solutionBy: 'Sarah'
  };
  const remote = {
    ...local,
    solution: 'Mobile App',
    solutionAt: '2026-11-28T21:00:00.000Z',
    solutionBy: 'David'
  };

  const [merged] = mergeLeadLists([local], [remote]);
  assert.equal(merged.solution, 'Mobile App', 'the stored tag wins over the one this browser fetched');
  assert.equal(merged.solutionAt, '2026-11-28T21:00:00.000Z', "the store's stamp travels with it");
  assert.equal(merged.solutionBy, 'David');
});

test('an untag stored elsewhere clears the tag in a browser that did not make it', async () => {
  const { mergeLeadLists } = await import('../src/lib/lead-key.mjs');

  const phone = '+1 416 555 0166';
  const local = { id: 'adopt-2', phone, solution: 'Website', solutionAt: '2026-11-28T20:00:00.000Z' };
  const remote = { ...local, solution: '', solutionAt: '2026-11-28T21:00:00.000Z', solutionBy: 'David' };

  const [merged] = mergeLeadLists([local], [remote]);
  assert.equal(merged.solution, '', 'the lead is untagged everywhere');
  assert.equal(merged.solutionAt, '2026-11-28T21:00:00.000Z');
});

test('an older stored copy does not undo the tag this browser already shows', async () => {
  const { mergeLeadLists } = await import('../src/lib/lead-key.mjs');

  const phone = '+1 416 555 0155';
  const local = { id: 'adopt-3', phone, solution: 'Mobile App', solutionAt: '2026-11-28T22:00:00.000Z' };
  const remote = { ...local, solution: 'Website', solutionAt: '2026-11-28T20:00:00.000Z' };

  const [merged] = mergeLeadLists([local], [remote]);
  assert.equal(merged.solution, 'Mobile App', 'only a newer stamp replaces the tag');
  assert.equal(merged.solutionAt, '2026-11-28T22:00:00.000Z');
});

test('a sweep tags only what it adds, and assumes nothing by default', async () => {
  const { SOLUTION_OPTIONS, tagSweptLeads } = await solutions();

  const swept = [{ id: 'sweep-1' }, { id: 'sweep-2' }];

  // The picker starts on no offer: the sweep leaves every row exactly as it came
  assert.equal(tagSweptLeads(swept), swept, 'untagged is a no-op, not a guess or a clear');
  assert.equal(tagSweptLeads(swept, ''), swept);
  assert.equal(tagSweptLeads(swept, 'All'), swept, 'anything that is not an offer is a no-op');

  // A chosen offer tags the sweep's own leads, and only those
  const tagged = tagSweptLeads(swept, 'Mobile App', 'Sarah');
  assert.deepEqual(tagged.map((lead) => lead.solution), ['Mobile App', 'Mobile App']);
  assert.ok(tagged.every((lead) => lead.solutionEdited === true), 'the store still stamps the edit');
  assert.equal(tagged[0].solutionBy, 'Sarah');
  assert.equal(swept[0].solution, undefined, 'the rows handed in are not changed');
  assert.equal(tagSweptLeads([], 'Website').length, 0, 'a sweep that found nothing tags nothing');

  for (const option of SOLUTION_OPTIONS) {
    assert.equal(tagSweptLeads(swept, option)[0].solution, option);
  }
});

test('a blank or padded solution counts as untagged', async () => {
  const { matchesSolution, solutionOf } = await solutions();

  assert.equal(solutionOf({ solution: '   ' }), '');
  assert.equal(matchesSolution({ solution: '   ' }, 'Website'), false);
  assert.equal(matchesSolution({ solution: '   ' }, 'Untagged'), true);

  // A tag that reached us with padding still answers for its own offer
  assert.equal(solutionOf({ solution: ' Website ' }), 'Website');
  assert.equal(matchesSolution({ solution: ' Website ' }, 'Website'), true);
  assert.equal(matchesSolution({ solution: ' Website ' }, 'Mobile App'), false);
});
