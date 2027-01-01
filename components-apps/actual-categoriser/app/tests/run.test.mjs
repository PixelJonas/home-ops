import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate, scoreEvaluation } from '../evaluate.mjs';
import { createLogger } from '../log.mjs';
import { isWriteMode } from '../main.mjs';
import { renderReport } from '../report.mjs';
import { run } from '../run.mjs';
import { selectUncategorised } from '../select.mjs';
import { ORDER_A, allowAll, config, orderMailA, orderMailB, shipmentMailA1, shipmentMailA2 } from './fixtures.mjs';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function fakeActual() {
  const transactions = [
    { id: uuid(1), account: 'acc', date: '2026-11-06', amount: -5000, payee: 'p-amzn', imported_payee: `AMZN Mktp ${ORDER_A}`, notes: 'Birthday present' },
    { id: uuid(2), account: 'acc', date: '2026-11-04', amount: -3000, payee: 'p-amzn', imported_payee: 'AMZN Mktp DE' },
    { id: uuid(3), account: 'acc', date: '2026-11-06', amount: -2000, payee: 'p-amzn', imported_payee: 'AMZN Mktp DE' },
    { id: uuid(4), account: 'acc', date: '2026-11-07', amount: -1234, payee: 'p-fresh', notes: 'card 4711' },
    { id: uuid(5), account: 'acc', date: '2026-11-07', amount: -999, payee: 'p-thread' },
    { id: uuid(6), account: 'acc', date: '2026-11-07', amount: -777, payee: 'p-other' },
    { id: uuid(7), account: 'acc', date: '2026-11-08', amount: -5000, payee: 'p-amzn', imported_payee: `AMZN ${ORDER_A}`, category: 'cat-home', notes: 'set by hand' },
    { id: uuid(8), account: 'acc', date: '2026-11-08', amount: -100, payee: 'p-fresh', transfer_id: uuid(99) },
    {
      id: uuid(9), account: 'acc', date: '2026-11-08', amount: -600, payee: 'p-mega', is_parent: true,
      subtransactions: [
        { id: uuid(10), parent_id: uuid(9), is_child: true, account: 'acc', date: '2026-11-08', amount: -400, payee: 'p-mega', category: 'cat-home' },
        { id: uuid(11), parent_id: uuid(9), is_child: true, account: 'acc', date: '2026-11-08', amount: -200, payee: 'p-fresh' },
      ],
    },
    // Categorised by hand: only the evaluation reads these.
    { id: uuid(12), account: 'acc', date: '2026-10-01', amount: -4200, payee: 'p-fresh', category: 'cat-gadgets' },
    { id: uuid(13), account: 'acc', date: '2026-10-02', amount: -300, payee: 'p-other', category: 'cat-misc' },
    { id: uuid(14), account: 'acc', date: '2026-10-03', amount: -800, payee: 'p-fresh', category: 'cat-misc' },
    { id: uuid(15), account: 'acc', date: '2026-10-04', amount: -650, payee: 'p-other', category: 'cat-food' },
  ];
  const calls = [];
  return {
    calls,
    transactions,
    getCategories: async () => [
      { id: 'cat-food', name: 'Food' },
      { id: 'cat-gadgets', name: 'Gadgets' },
      { id: 'cat-home', name: 'Home' },
      { id: 'cat-misc', name: 'Misc' },
      { id: 'cat-salary', name: 'Food', is_income: true },
    ],
    getAccounts: async () => [
      { id: 'acc', name: 'Checking' },
      { id: 'off', name: 'Off budget', offbudget: true },
    ],
    getPayees: async () => [
      { id: 'p-amzn', name: 'Amazon' },
      { id: 'p-fresh', name: 'Freshmart' },
      { id: 'p-thread', name: 'Threadly' },
      { id: 'p-other', name: 'Corner Kiosk' },
      { id: 'p-mega', name: 'Megastore' },
    ],
    getTransactions: async (accountId) => {
      calls.push(['getTransactions', accountId]);
      return accountId === 'acc' ? transactions : [];
    },
    updateTransaction: async (id, fields) => calls.push(['updateTransaction', id, fields]),
  };
}

const fakeMail = { fetchEmails: async () => [orderMailA, shipmentMailA1, shipmentMailA2, orderMailB] };
const now = new Date('2026-11-20T00:00:00Z');

async function runWith(dryRun, ledgerPath, cfg = allowAll) {
  ledgerPath ??= join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl');
  const actual = fakeActual();
  const lines = [];
  const result = await run({ actual, mail: fakeMail, config: cfg, dryRun, ledgerPath, log: createLogger((l) => lines.push(l)), now });
  return { actual, lines, result };
}

async function evaluateWith(ledgerPath) {
  const actual = fakeActual();
  const lines = [];
  const score = await evaluate({ actual, mail: fakeMail, config, ledgerPath, log: createLogger((l) => lines.push(l)), now });
  return { actual, lines, score };
}

test('filter skips categorised transactions, transfers and split parents', () => {
  const { eligible, skipped } = selectUncategorised(fakeActual().transactions);
  assert.deepEqual(eligible.map((t) => t.id), [1, 2, 3, 4, 5, 6, 11].map(uuid));
  assert.deepEqual(skipped, { categorised: 6, transfer: 1, split_parent: 1, starting_balance: 0, deleted: 0 });
});

test('write mode changes only uncategorised transactions', async () => {
  const { actual } = await runWith(false);
  const updates = actual.calls.filter((c) => c[0] === 'updateTransaction');
  assert.deepEqual(updates, [
    ['updateTransaction', uuid(1), { category: 'cat-home', notes: 'Birthday present | Amazon: Zephyr braided charging cable 2m; Moonbean coffee beans 1kg; Bubbly kitchen sponge 10-pack' }],
    ['updateTransaction', uuid(2), { category: 'cat-food', notes: 'Amazon: Zephyr braided charging cable 2m; Moonbean coffee beans 1kg' }],
    ['updateTransaction', uuid(4), { category: 'cat-food' }],
    ['updateTransaction', uuid(11), { category: 'cat-food' }],
  ]);
  assert.ok(!actual.calls.some((c) => c[1] === 'off'), 'off-budget account is not read');

  // Empty allowed list (the shipped default): notes only, every category
  // stays a suggestion in the report.
  const { actual: none, result, lines } = await runWith(false, undefined, config);
  assert.deepEqual(none.calls.filter((c) => c[0] === 'updateTransaction'), [
    ['updateTransaction', uuid(1), { notes: 'Birthday present | Amazon: Zephyr braided charging cable 2m; Moonbean coffee beans 1kg; Bubbly kitchen sponge 10-pack' }],
    ['updateTransaction', uuid(2), { notes: 'Amazon: Zephyr braided charging cable 2m; Moonbean coffee beans 1kg' }],
  ]);
  assert.deepEqual(
    result.changes.map((c) => [c.tx.id, c.suggestion?.key, c.set]),
    [[uuid(1), 'household', false], [uuid(2), 'groceries', false], [uuid(4), 'groceries', false], [uuid(11), 'groceries', false]],
  );
  assert.equal(result.counts.written, 2);
  assert.equal(result.counts.suggested_only, 4);
  assert.ok(lines.includes(`actual-categoriser written ids=${uuid(1)},${uuid(2)}`));
  const report = renderReport(result);
  assert.equal(report.match(/proposals?, not released, suggestion only/g).length, 2);

  // One target released: the dry-run report marks its group as would set.
  const { result: dry } = await runWith(true, undefined, { ...config, allowedTargets: new Set(['groceries']) });
  assert.deepEqual(dry.changes.map((c) => c.set), [false, true, true, true]);
  const dryReport = renderReport(dry);
  assert.ok(dryReport.includes('## Food (groceries): 3 proposals, released, would set'));
  assert.ok(dryReport.includes('## Home (household): 1 proposal, not released, suggestion only'));
});

test('dry run is the default and writes nothing; write mode records the changed IDs', async () => {
  assert.equal(isWriteMode(false, {}), false);
  assert.equal(isWriteMode(false, { CATEGORISER_WRITE: 'yes please' }), false);
  assert.equal(isWriteMode(true, {}), true);
  assert.equal(isWriteMode(false, { CATEGORISER_WRITE: 'true' }), true);

  const dir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const ledgerPath = join(dir, 'written-ids.jsonl');
  const { actual, result } = await runWith(true, ledgerPath);
  assert.equal(actual.calls.filter((c) => c[0] === 'updateTransaction').length, 0);
  assert.ok(!existsSync(ledgerPath), 'a dry run creates no ledger');

  // An existing ledger with wider permissions: write mode appends and sets 0600,
  // a dry run leaves it as it is.
  const earlier = '{"id":"earlier","changed":["category"],"run_at":"2026-11-01T00:00:00.000Z"}\n';
  await writeFile(ledgerPath, earlier);
  await chmod(ledgerPath, 0o644);
  await runWith(true, ledgerPath);
  assert.equal(await readFile(ledgerPath, 'utf8'), earlier);
  assert.equal((await stat(ledgerPath)).mode & 0o777, 0o644);
  await runWith(false, ledgerPath);
  assert.equal((await stat(ledgerPath)).mode & 0o777, 0o600);
  const ledger = await readFile(ledgerPath, 'utf8');
  assert.ok(ledger.startsWith(earlier));
  const records = ledger.slice(earlier.length).trimEnd().split('\n').map((l) => JSON.parse(l));
  const runAt = now.toISOString();
  assert.deepEqual(records, [
    { id: uuid(1), changed: ['category', 'notes'], run_at: runAt },
    { id: uuid(2), changed: ['category', 'notes'], run_at: runAt },
    { id: uuid(4), changed: ['category'], run_at: runAt },
    { id: uuid(11), changed: ['category'], run_at: runAt },
  ]);

  // The evaluation writes nothing either, leaves the ledger as it is and
  // skips every ID in it (here the split child uuid(10)).
  const withChild = `${ledger}{"id":"${uuid(10)}","changed":["category"],"run_at":"${runAt}"}\n`;
  await writeFile(ledgerPath, withChild);
  const evaluation = await evaluateWith(ledgerPath);
  assert.equal(evaluation.actual.calls.filter((c) => c[0] === 'updateTransaction').length, 0);
  assert.equal(await readFile(ledgerPath, 'utf8'), withChild);
  assert.ok(
    evaluation.lines.includes(
      'actual-categoriser evaluate-summary accounts=1 transactions=15 evaluated=5 amazon=1 mails=4 confirmations=4 ' +
        'ledger_ids=6 targets_missing=1 skipped_uncategorised=7 skipped_ledger=1 skipped_transfer=1 skipped_split_parent=1 ' +
        'skipped_starting_balance=0 skipped_deleted=0 out_of_scope=2 out_of_scope_abstain=1 out_of_scope_assigned=1 out_of_scope_threshold=not_met',
    ),
    evaluation.lines.join('\n'),
  );
  // uuid(7): Amazon, household by items, set as household: hit. uuid(12)
  // electronics, uuid(14) out of scope: both predicted groceries, wrong.
  // uuid(15) groceries without a rule: abstain. uuid(13) out of scope: abstain.
  assert.deepEqual(evaluation.lines.slice(-5), [
    'actual-categoriser evaluate-confusion pred_household_true_household=1 pred_groceries_true_electronics=1 pred_groceries_true_out_of_scope=1',
    'actual-categoriser evaluate-target target=groceries hit=0 wrong=2 abstain=1 predictions=2 threshold=not_met',
    'actual-categoriser evaluate-target target=electronics hit=0 wrong=0 abstain=0 predictions=0 threshold=not_met',
    'actual-categoriser evaluate-target target=household hit=1 wrong=0 abstain=0 predictions=1 threshold=not_met',
    'actual-categoriser evaluate-target target=clothing hit=0 wrong=0 abstain=0 predictions=0 threshold=not_met',
  ]);

  assert.equal(result.changes.length, 4);
  assert.equal(result.counts.written, 0);

  // The dry-run report: a summary with the count per category, then one
  // section per category holding its proposals, then the unclear list.
  const report = renderReport(result);
  const section = (heading) => {
    const from = report.indexOf(`\n${heading}\n`);
    assert.ok(from >= 0, heading);
    const next = report.indexOf('\n## ', from + 1);
    return report.slice(from, next < 0 ? undefined : next);
  };
  const rowIds = (text) => [...text.matchAll(/^\| ([0-9a-f-]{36}) \|/gm)].map((m) => m[1]);
  assert.ok(section('## Summary').includes([
    '| Category | Target | In Actual | Released | Proposals |',
    '| --- | --- | --- | --- | --- |',
    '| Food | groceries | found | yes | 3 |',
    '| Gadgets | electronics | found | yes | 0 |',
    '| Home | household | found | yes | 1 |',
    '| Not In Actual | clothing | missing | yes | 0 |',
  ].join('\n')));
  assert.ok(report.indexOf('## Summary') < report.indexOf('## Food (groceries)'));
  assert.deepEqual(rowIds(section('## Food (groceries): 3 proposals, released, would set')), [uuid(2), uuid(4), uuid(11)]);
  assert.deepEqual(rowIds(section('## Home (household): 1 proposal, released, would set')), [uuid(1)]);
  assert.ok(!report.includes('## Gadgets'), 'a category without proposals has no section');
  assert.deepEqual(rowIds(section('## Amazon order matched, no category: 0')), []);
  const unclearSection = section('## Unclear, left uncategorised: 3');
  assert.ok(unclearSection.includes('| several-candidates | 1 |\n| target-missing | 1 |\n| no-rule | 1 |'));
  assert.deepEqual(rowIds(unclearSection), [uuid(3), uuid(5), uuid(6)]);
  assert.ok(report.indexOf('## Food (groceries)') < report.indexOf('## Unclear'));
  const unclear = Object.fromEntries(result.unclear.map((u) => [u.tx.id, u.reason]));
  assert.deepEqual(unclear, {
    [uuid(3)]: 'several-candidates',
    [uuid(5)]: 'target-missing',
    [uuid(6)]: 'no-rule',
  });
  assert.deepEqual(
    result.mapping.map((m) => [m.key, m.status]),
    [['groceries', 'found'], ['electronics', 'found'], ['household', 'found'], ['clothing', 'missing']],
  );
});

test('evaluation threshold: 30 predictions, 95 % precision, out of scope assigned at most 2 %', () => {
  const pairs = (n, truth, pred) => Array.from({ length: n }, () => ({ truth, pred }));
  const meets = (list) => {
    const { targets, outOfScope } = scoreEvaluation(list, ['a', 'b']);
    return { a: targets.a.met, b: targets.b.met, outOfScope: outOfScope.met };
  };
  // 29 hits are too few, 30 pass; abstentions do not count as predictions.
  assert.equal(meets([...pairs(29, 'a', 'a'), ...pairs(50, 'a', null)]).a, false);
  assert.equal(meets(pairs(30, 'a', 'a')).a, true);
  // 57 of 60 is exactly 95 %, 56 of 59 is below. A wrong prediction counts
  // against the predicted target, not the true one.
  assert.deepEqual(meets([...pairs(57, 'a', 'a'), ...pairs(3, 'b', 'a'), ...pairs(30, 'b', 'b')]), { a: true, b: true, outOfScope: true });
  assert.equal(meets([...pairs(56, 'a', 'a'), ...pairs(3, 'b', 'a')]).a, false);
  // Out of scope: 1 of 50 assigned (2 %) passes.
  assert.deepEqual(meets([...pairs(30, 'a', 'a'), ...pairs(49, null, null), ...pairs(1, null, 'a')]), { a: true, b: false, outOfScope: true });
  // 2 of 100 out of scope assigned to b passes; 2 of 99 fails a as well.
  const good = [...pairs(30, 'a', 'a'), ...pairs(57, 'b', 'b'), ...pairs(2, null, 'b')];
  assert.deepEqual(meets([...good, ...pairs(98, null, null)]), { a: true, b: true, outOfScope: true });
  assert.deepEqual(meets([...good, ...pairs(97, null, null)]), { a: false, b: false, outOfScope: false });
});

test('log output holds counts and transaction IDs only, no booking content', async () => {
  const evaluation = await evaluateWith(join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl'));
  for (const dryRun of [true, false]) {
    const { lines: runLines, result } = await runWith(dryRun);
    const lines = [...runLines, ...evaluation.lines];
    const logged = lines.join('\n');
    const report = renderReport(result);
    // Every piece of booking or mail content the report holds stays out of the logs.
    const content = [
      'Amazon', 'AMZN', 'Freshmart', 'Threadly', 'Corner Kiosk', 'Birthday present', 'card 4711', 'set by hand', 'Misc', 'cat-',
      ORDER_A, 'Zephyr', 'Moonbean', 'Bubbly', 'Glowfin', 'Your order', 'Shipped', '50.00', '5000', '12.34', '1234',
    ];
    for (const piece of content) {
      assert.ok(!logged.includes(piece), `log holds ${piece}`);
    }
    assert.ok(report.includes('Zephyr') && report.includes('Corner Kiosk'));
    for (const line of lines) {
      assert.match(line, /^actual-categoriser [a-z_-]+( [a-z_]+=([0-9]+|[a-z_-]+|[0-9a-f-]{36}(,[0-9a-f-]{36})*))*$/);
    }
  }
});
