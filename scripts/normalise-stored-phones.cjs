// One-off: the phone rule now runs on every push, but a number already in the shared lead list
// keeps whatever it was saved with until that lead is pushed again. Run this once with
// DATABASE_URL pointed at the team's database; it rewrites only the numbers the rule changes and
// reports them.
//
//   node scripts/normalise-stored-phones.cjs
const store = require('../lib/leads-store');

const main = async () => {
  if (!store.configured()) {
    console.error('DATABASE_URL is not set, so there is no shared lead list to normalise.');
    process.exitCode = 1;
    return;
  }

  const report = await store.normaliseStoredPhones();
  console.log(
    `Checked ${report.checked} lead${report.checked === 1 ? '' : 's'}; normalised ` +
      `${report.changed} lead${report.changed === 1 ? '' : 's'} ` +
      `(${report.numbers} number${report.numbers === 1 ? '' : 's'}).`
  );
  for (const row of report.leads) {
    console.log(`- ${row.name}`);
    for (const change of row.changes) console.log(`    ${change}`);
  }
};

main().catch((err) => {
  console.error('Could not normalise the stored leads:', err.message);
  process.exitCode = 1;
});
