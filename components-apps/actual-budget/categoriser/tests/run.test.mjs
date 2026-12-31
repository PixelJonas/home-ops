import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLogger } from '../log.mjs';
import { isWriteMode } from '../main.mjs';
import { renderReport } from '../report.mjs';
import { run } from '../run.mjs';
import { selectUncategorised } from '../select.mjs';
import { ORDER_A, config, orderMailA, orderMailB, shipmentMailA1, shipmentMailA2 } from './fixtures.mjs';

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
  ];
  const calls = [];
  return {
    calls,
    transactions,
    getCategories: async () => [
      { id: 'cat-food', name: 'Food' },
      { id: 'cat-gadgets', name: 'Gadgets' },
      { id: 'cat-home', name: 'Home' },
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

async function runWith(dryRun) {
  const actual = fakeActual();
  const lines = [];
  const result = await run({ actual, mail: fakeMail, config, dryRun, log: createLogger((l) => lines.push(l)), now });
  return { actual, lines, result };
}

test('filter skips categorised transactions, transfers and split parents', () => {
  const { eligible, skipped } = selectUncategorised(fakeActual().transactions);
  assert.deepEqual(eligible.map((t) => t.id), [1, 2, 3, 4, 5, 6, 11].map(uuid));
  assert.deepEqual(skipped, { categorised: 2, transfer: 1, split_parent: 1, starting_balance: 0, deleted: 0 });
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
});

test('dry run is the default and writes nothing', async () => {
  assert.equal(isWriteMode(false, {}), false);
  assert.equal(isWriteMode(false, { CATEGORISER_WRITE: 'yes please' }), false);
  assert.equal(isWriteMode(true, {}), true);
  assert.equal(isWriteMode(false, { CATEGORISER_WRITE: 'true' }), true);

  const { actual, result } = await runWith(true);
  assert.equal(actual.calls.filter((c) => c[0] === 'updateTransaction').length, 0);
  assert.equal(result.changes.length, 4);
  assert.equal(result.counts.written, 0);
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

test('log output holds counts and transaction IDs only, no booking content', async () => {
  for (const dryRun of [true, false]) {
    const { lines, result } = await runWith(dryRun);
    const logged = lines.join('\n');
    const report = renderReport(result);
    // Every piece of booking or mail content the report holds stays out of the logs.
    const content = [
      'Amazon', 'AMZN', 'Freshmart', 'Threadly', 'Corner Kiosk', 'Birthday present', 'card 4711', 'set by hand',
      ORDER_A, 'Zephyr', 'Moonbean', 'Bubbly', 'Glowfin', 'Your order', 'Shipped', '50.00', '5000', '12.34', '1234',
    ];
    for (const piece of content) {
      assert.ok(!logged.includes(piece), `log holds ${piece}`);
    }
    assert.ok(report.includes('Zephyr') && report.includes('Corner Kiosk'));
    for (const line of lines) {
      assert.match(line, /^actual-categoriser [a-z_-]+( [a-z_]+=([0-9]+|[a-z-]+|[0-9a-f-]{36}(,[0-9a-f-]{36})*))*$/);
    }
  }
});
