// The phone rule arrived after the shared list was already full, and a push only rewrites the copy
// it carries. This one-off pass has to fix the numbers sitting in the store, touch nothing else,
// and be safe to run twice.
process.env.DATABASE_URL = '';

const test = require('node:test');
const assert = require('node:assert/strict');

const kv = require('../lib/kv-store');
const store = require('../lib/leads-store');

const KEY = 'omnisales:leads';

// Written straight to the row, because a normal upsert would normalise the numbers on the way in
// and leave nothing for the pass to find
const seed = async (rows) => {
  await kv.write(KEY, Object.fromEntries(rows.map((lead) => [`id:${lead.id}`, lead])));
};

test('the pass normalises the stored numbers and reports what changed', async () => {
  await seed([
    { id: 'bf-1', name: 'Cairo Print', phone: '0100 123 4567', whatsapp: '+20', country: 'Egypt' },
    { id: 'bf-2', name: 'Maple Dental', phone: '(416) 555-0192', country: 'Canada' },
    { id: 'bf-3', name: 'Already Fine', phone: '+201012345678', country: 'Egypt' },
    { id: 'bf-4', name: 'No Number', country: 'USA' }
  ]);

  const report = await store.normaliseStoredPhones();

  assert.equal(report.checked, 4, 'every stored lead was looked at');
  assert.equal(report.changed, 2, 'only the two rows the rule changes');
  assert.equal(report.numbers, 3, 'one phone and one bare code, plus the Canadian number');

  const stored = await kv.read(KEY, {});
  assert.equal(stored['id:bf-1'].phone, '+201001234567', 'the trunk zero is dropped');
  assert.equal(stored['id:bf-1'].whatsapp, '', 'a bare dial code becomes no number');
  assert.equal(stored['id:bf-2'].phone, '+14165550192');
  assert.equal(stored['id:bf-3'].phone, '+201012345678', 'an international number is left alone');
  assert.equal(stored['id:bf-4'].phone, undefined, 'a lead with no number is left alone');
  assert.equal(stored['id:bf-1'].name, 'Cairo Print', 'nothing but the numbers is touched');

  // The report names the rows, so the run can be checked against the store by hand
  assert.deepEqual(report.leads.map((row) => row.name).sort(), ['Cairo Print', 'Maple Dental']);

  const again = await store.normaliseStoredPhones();
  assert.equal(again.changed, 0, 'a second run has nothing left to do');
  assert.equal(again.checked, 4);

  await kv.write(KEY, {});
});
