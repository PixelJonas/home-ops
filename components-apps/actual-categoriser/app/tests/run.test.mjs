import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate, scoreEvaluation } from '../evaluate.mjs';
import { parseConfig } from '../config.mjs';
import { createLogger } from '../log.mjs';
import { isWriteMode, parseSince } from '../main.mjs';
import { checkMidgard } from '../midgard.mjs';
import { createModelClient } from '../model.mjs';
import { modelRun } from '../modelrun.mjs';
import { renderReport } from '../report.mjs';
import { isoDate, run } from '../run.mjs';
import { selectUncategorised } from '../select.mjs';
import { ORDER_A, allowAll, config, email, orderMailA, orderMailB, shipmentMailA1, shipmentMailA2 } from './fixtures.mjs';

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
  const score = await evaluate({ openActual: async () => actual, mail: fakeMail, config, ledgerPath, log: createLogger((l) => lines.push(l)), now });
  return { actual, lines, score };
}

// The model evaluation. Besides fakeActual's bookings: uuid(16) incoming
// money, uuid(17) older than 365 days, and 55 Voltshop bookings (electronics
// by the rules) of which only the newest 50 may be asked about. Of
// fakeActual's bookings the rules categorise 2, 4, 11, 12 and 14 as
// groceries (12 holds another category in Actual, 4 none), 1, 7 and 10 as
// household and 5 as clothing. The model's answer is picked by payee and
// notes in the prompt, where the made-up IBAN in the Voltshop notes is gone. `health` answers each call to Midgard's /healthz.
const ready = async () => Response.json({ state: 'ready', model: 'qwen' });
const modelAnswers = {
  'Freshmart|card 4711': 'groceries', // uuid(4)
  'Freshmart|': 'groceries', // uuid(11), uuid(12), uuid(14)
  'Amazon|': 'household', // uuid(2), groceries by the mail match
  'Amazon|Birthday present': 'none', // uuid(1), household by the mail match
  'Amazon|set by hand': 500, // uuid(7), household by the mail match
  'Megastore|': 'household', // uuid(10)
  'Threadly|': 'bananas', // uuid(5), clothing: invalid answer
  'Voltshop|ref V54': 'groceries',
  'Voltshop|ref V53': 'none',
};

async function evaluateModelWith(health = ready) {
  const actual = fakeActual();
  actual.transactions.push(
    { id: uuid(16), account: 'acc', date: '2026-11-09', amount: 2500, payee: 'p-fresh', notes: 'refund' },
    { id: uuid(17), account: 'acc', date: '2025-11-19', amount: -900, payee: 'p-volt', notes: 'too old' },
    ...Array.from({ length: 55 }, (_, i) => ({
      id: uuid(100 + i),
      account: 'acc',
      date: isoDate(new Date(Date.UTC(2026, 5, 1 + i))),
      amount: -1000 - i,
      payee: 'p-volt',
      notes: `ref V${i} DE75512108001245126199`,
    })),
  );
  const payees = actual.getPayees;
  actual.getPayees = async () => [...(await payees()), { id: 'p-volt', name: 'Voltshop' }];
  const lines = [];
  const requests = [];
  const asked = [];
  let opened = 0;
  let mailRead = 0;
  const client = createModelClient({
    apiKey: 'test-key',
    targets: config.targets,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const { payee, notes } = JSON.parse(body.messages[1].content);
      const label = `${payee}|${notes}`;
      asked.push(label);
      const answer = modelAnswers[label] ?? (payee === 'Voltshop' ? 'electronics' : assert.fail(`asked about ${label}`));
      if (typeof answer === 'number') return new Response('{}', { status: answer });
      return Response.json({ model: body.model, choices: [{ message: { content: answer } }] });
    },
  });
  const run = evaluate({
    openActual: async () => {
      opened += 1;
      return actual;
    },
    mail: {
      fetchEmails: async (...args) => {
        mailRead += 1;
        return fakeMail.fetchEmails(...args);
      },
    },
    config,
    ledgerPath: '/nonexistent/written-ids.jsonl',
    log: createLogger((l) => lines.push(l)),
    model: { checkHealth: () => checkMidgard({ fetch: health }), client },
    now,
  });
  const score = await run.catch((err) => err);
  return { actual, lines, requests, asked, score, opened: () => opened, mailRead: () => mailRead };
}

// The model run. Of the fixtures only uuid(3) (several Amazon candidates,
// payee Amazon) and uuid(6) (no rule, payee Corner Kiosk) wait for the
// model; `answers` and `asked` are keyed by the payee in the prompt.
// uuid(16) is incoming money. `onAsk` runs inside each model request, i.e.
// after the transaction was selected.
// `older` holds transactions to add before the lookback; Actual is read by
// date, so only `since` reaches them.
async function modelRunWith({ dir, cfg = allowAll, dryRun = false, answers = {}, health, onAsk = () => {}, older = [], since }) {
  const actual = fakeActual();
  actual.transactions.push({ id: uuid(16), account: 'acc', date: '2026-11-09', amount: 2500, payee: 'p-other' }, ...older);
  actual.getTransactions = async (accountId, start, end) =>
    accountId === 'acc' ? actual.transactions.filter((t) => t.date >= start && t.date <= end) : [];
  actual.sync = async () => actual.calls.push(['sync']);
  const lines = [];
  const asked = [];
  const healthCalls = [];
  let opened = 0;
  let mailRead = 0;
  const client = createModelClient({
    apiKey: 'test-key',
    targets: cfg.targets,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const { payee } = JSON.parse(body.messages[1].content);
      asked.push(payee);
      onAsk(payee, actual);
      const answer = answers[payee];
      if (typeof answer === 'number') return new Response('{}', { status: answer });
      return Response.json({ model: body.model, choices: [{ message: { content: answer ?? 'none' } }] });
    },
  });
  const result = await modelRun({
    checkHealth: () =>
      checkMidgard({
        fetch: async (url) => {
          healthCalls.push(url);
          return (health ?? (async () => Response.json({ state: 'idle', model: null })))();
        },
      }),
    client,
    openActual: async () => {
      opened += 1;
      return actual;
    },
    mail: {
      fetchEmails: async (...args) => {
        mailRead += 1;
        return fakeMail.fetchEmails(...args);
      },
    },
    config: cfg,
    dryRun,
    ledgerPath: join(dir, 'written-ids.jsonl'),
    suggestionLedgerPath: join(dir, 'model-suggested-ids.jsonl'),
    modelReportPath: join(dir, 'report-model.md'),
    log: createLogger((l) => lines.push(l)),
    now,
    since,
  });
  const updates = actual.calls.filter((c) => c[0] === 'updateTransaction');
  return { actual, lines, asked, healthCalls, updates, result, opened: () => opened, mailRead: () => mailRead };
}

const readJsonl = async (path) => (await readFile(path, 'utf8')).trimEnd().split('\n').map((l) => JSON.parse(l));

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

  // A charge of 25,00 with the number of order C equals no shipment and not
  // the order total: it takes the order's main category, electronics with
  // 30,00 of 40,00, and its notes get the order's products.
  const orderC = '999-0000003-0000003';
  const partial = fakeActual();
  partial.transactions.push({ id: uuid(20), account: 'acc', date: '2026-11-09', amount: -2500, payee: 'p-amzn', imported_payee: `AMZN ${orderC}` });
  const partialLines = [];
  const orderMailC = email({
    id: 'm5',
    subject: `Your order ${orderC} confirmation`,
    receivedAt: '2026-11-08T09:00:00Z',
    text: [`Order #${orderC}`, 'Zephyr charging cable 3m EUR 30,00', 'Moonbean coffee beans 500g EUR 10,00', 'Order total: EUR 40,00'].join('\n'),
  });
  await run({
    actual: partial,
    mail: { fetchEmails: async () => [...(await fakeMail.fetchEmails()), orderMailC] },
    config: allowAll,
    dryRun: false,
    ledgerPath: join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl'),
    log: createLogger((l) => partialLines.push(l)),
    now,
  });
  assert.deepEqual(partial.calls.find((c) => c[0] === 'updateTransaction' && c[1] === uuid(20)), [
    'updateTransaction', uuid(20), { category: 'cat-gadgets', notes: 'Amazon: Zephyr charging cable 3m; Moonbean coffee beans 500g' },
  ]);
  assert.match(partialLines.find((l) => l.startsWith('actual-categoriser summary ')), / amazon_order_main=1( |$)/);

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

  // The model run in write mode with modelAllowedTargets empty (the shipped
  // default): incoming money and the transactions the rules settle are not
  // sent; every answer is a suggestion, listed in the model report and
  // recorded in the suggestion ledger; no category is set.
  const answers = { 'Amazon': 'electronics', 'Corner Kiosk': 'none' };
  const dir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const suggestOnly = await modelRunWith({ dir, answers });
  assert.deepEqual(suggestOnly.asked, ['Amazon', 'Corner Kiosk']);
  assert.deepEqual(suggestOnly.updates, []);
  assert.equal(await readFile(join(dir, 'written-ids.jsonl'), 'utf8'), '');
  // Each suggestion ledger line records the released set it was answered
  // under, here the empty set.
  assert.deepEqual(await readJsonl(join(dir, 'model-suggested-ids.jsonl')), [
    { id: uuid(3), run_at: now.toISOString(), released: '' },
    { id: uuid(6), run_at: now.toISOString(), released: '' },
  ]);
  const modelReport = await readFile(join(dir, 'report-model.md'), 'utf8');
  assert.equal((await stat(join(dir, 'report-model.md'))).mode & 0o777, 0o600);
  assert.ok(modelReport.indexOf('### Gadgets (electronics): 1 suggestion') < modelReport.indexOf('### none: 1'));
  assert.ok(modelReport.indexOf(uuid(3)) < modelReport.indexOf('### none') && modelReport.indexOf(uuid(6)) > modelReport.indexOf('### none'));

  // A key in allowedTargets and modelAllowedTargets is set; the ledger line
  // marks the model as source. The other answer stays a suggestion.
  const modelAllowed = { ...allowAll, modelAllowedTargets: new Set(['electronics']) };
  const setDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const set = await modelRunWith({ dir: setDir, cfg: modelAllowed, answers });
  assert.deepEqual(set.updates, [['updateTransaction', uuid(3), { category: 'cat-gadgets' }]]);
  assert.deepEqual(await readJsonl(join(setDir, 'written-ids.jsonl')), [
    { id: uuid(3), changed: ['category'], run_at: now.toISOString(), source: 'model' },
  ]);
  assert.deepEqual(await readJsonl(join(setDir, 'model-suggested-ids.jsonl')), [{ id: uuid(6), run_at: now.toISOString(), released: 'electronics' }]);
  // The answer income sets no category, even with income in allowedTargets
  // and modelAllowedTargets: it is recorded as a suggestion.
  const incomeTarget = parseConfig({ categories: [{ key: 'income', actualName: 'Food', income: true }] }).targets;
  const withIncome = {
    ...modelAllowed,
    targets: [...allowAll.targets, ...incomeTarget],
    allowedTargets: new Set([...allowAll.allowedTargets, 'income']),
    modelAllowedTargets: new Set(['electronics', 'income']),
  };
  const incomeDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const incomeAnswer = await modelRunWith({ dir: incomeDir, cfg: withIncome, answers: { 'Amazon': 'income', 'Corner Kiosk': 'income' } });
  assert.deepEqual(incomeAnswer.updates, []);
  assert.deepEqual((await readJsonl(join(incomeDir, 'model-suggested-ids.jsonl'))).map((l) => l.id), [uuid(3), uuid(6)]);
  // In modelAllowedTargets but not in allowedTargets: a suggestion only.
  const notReleased = await modelRunWith({ dir: await mkdtemp(join(tmpdir(), 'categoriser-')), cfg: { ...config, modelAllowedTargets: new Set(['electronics']) }, answers });
  assert.deepEqual(notReleased.updates, []);

  // A category set by hand between selection and write is kept.
  const byHand = await modelRunWith({
    dir: await mkdtemp(join(tmpdir(), 'categoriser-')),
    cfg: modelAllowed,
    answers,
    onAsk: (payee, actual) => {
      if (payee === 'Amazon') actual.transactions.find((t) => t.id === uuid(3)).category = 'cat-misc';
    },
  });
  assert.deepEqual(byHand.updates, []);
  assert.ok(byHand.actual.calls.some((c) => c[0] === 'sync'), 'the budget is synced before the write');
  assert.equal(byHand.result.counts.kept_by_hand, 1);
});

// Fixtures plus an income target and a savings target, both with `create`.
// uuid(30) is incoming pay, uuid(31) an incoming Amazon refund, uuid(32) a
// savings plan.
async function coarseRun(dryRun, groups) {
  const extra = parseConfig({
    categories: [
      { key: 'income', actualName: 'Einnahmen', income: true, create: true },
      { key: 'savings', actualName: 'Sparen', create: true, group: 'Finanzen', bookingRules: ['\\bsparplan\\b'] },
    ],
  }).targets;
  const cfg = { ...allowAll, targets: [...allowAll.targets, ...extra], allowedTargets: new Set([...allowAll.allowedTargets, 'income', 'savings']) };
  const actual = fakeActual();
  actual.transactions.push(
    { id: uuid(30), account: 'acc', date: '2026-11-10', amount: 250000, payee: 'p-other', notes: 'pay november' },
    { id: uuid(31), account: 'acc', date: '2026-11-10', amount: 1999, payee: 'p-amzn', imported_payee: 'AMZN Mktp DE refund' },
    { id: uuid(32), account: 'acc', date: '2026-11-10', amount: -5000, payee: 'p-other', notes: 'Sparplan 7' },
  );
  let n = 0;
  actual.getCategoryGroups = async () => groups;
  actual.createCategoryGroup = async (group) => {
    actual.calls.push(['createCategoryGroup', group]);
    return `grp-new-${(n += 1)}`;
  };
  actual.createCategory = async (category) => {
    actual.calls.push(['createCategory', category]);
    return `cat-new-${(n += 1)}`;
  };
  const ledgerPath = join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl');
  const lines = [];
  const result = await run({ actual, mail: fakeMail, config: cfg, dryRun, ledgerPath, log: createLogger((l) => lines.push(l)), now });
  const creates = actual.calls.filter((c) => c[0].startsWith('create'));
  const updates = actual.calls.filter((c) => c[0] === 'updateTransaction' && c[1] >= uuid(30));
  return { lines, result, creates, updates, ledgerPath };
}

test('incoming money gets income, an Amazon refund stays incoming; write mode creates the missing categories of create targets', async () => {
  const groups = [{ id: 'grp-out', name: 'Ausgaben' }, { id: 'grp-in', name: 'Income', is_income: true }];
  const write = await coarseRun(false, groups);
  // Einnahmen goes into the income group; Finanzen is created first, then Sparen in it.
  assert.deepEqual(write.creates, [
    ['createCategory', { name: 'Einnahmen', group_id: 'grp-in', is_income: true }],
    ['createCategoryGroup', { name: 'Finanzen' }],
    ['createCategory', { name: 'Sparen', group_id: 'grp-new-2', is_income: false }],
  ]);
  assert.deepEqual(write.updates, [
    ['updateTransaction', uuid(30), { category: 'cat-new-1' }],
    ['updateTransaction', uuid(32), { category: 'cat-new-3' }],
  ]);
  assert.ok((await readFile(write.ledgerPath, 'utf8')).includes(`{"id":"${uuid(30)}","changed":["category"]`));
  for (const line of ['created-category key=income', 'created-group key=savings', 'created-category key=savings']) {
    assert.ok(write.lines.includes(`actual-categoriser ${line}`), line);
  }
  for (const name of ['Einnahmen', 'Finanzen', 'Sparen']) assert.ok(!write.lines.join('\n').includes(name), name);
  const summary = write.lines.find((l) => l.startsWith('actual-categoriser summary '));
  assert.match(summary, / reason_incoming=1 /);
  assert.deepEqual(write.result.unclear.filter((u) => u.reason === 'incoming').map((u) => u.tx.id), [uuid(31)]);
  // A target without `create` is never created: it stays missing.
  assert.deepEqual(
    write.result.mapping.map((m) => [m.key, m.status]),
    [['groceries', 'found'], ['electronics', 'found'], ['household', 'found'], ['clothing', 'missing'], ['income', 'created'], ['savings', 'created']],
  );

  // An existing group of that name (any case) is used, not created again.
  const existing = await coarseRun(false, [...groups, { id: 'grp-fin', name: 'finanzen' }]);
  assert.deepEqual(existing.creates.slice(1), [['createCategory', { name: 'Sparen', group_id: 'grp-fin', is_income: false }]]);

  // A dry run creates nothing and reports the categories as would create.
  const dry = await coarseRun(true, groups);
  assert.deepEqual(dry.creates, []);
  assert.deepEqual(dry.updates, []);
  assert.deepEqual(dry.result.mapping.slice(-2).map((m) => m.status), ['would create', 'would create']);
  assert.ok(renderReport(dry.result).includes('| Sparen | savings | would create | yes | 1 |'));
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

  // The model run: a model error records nothing, so the transaction keeps
  // waiting and the next run asks again; a suggested transaction is not
  // asked again. A dry run writes neither ledger.
  const modelDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const modelAllowed = { ...allowAll, modelAllowedTargets: new Set(['electronics']) };
  const dryModel = await modelRunWith({ dir: modelDir, cfg: modelAllowed, dryRun: true, answers: { 'Amazon': 'electronics' } });
  assert.deepEqual(dryModel.updates, []);
  assert.ok(!existsSync(join(modelDir, 'written-ids.jsonl')) && !existsSync(join(modelDir, 'model-suggested-ids.jsonl')));
  assert.equal(dryModel.result.waiting, 2);
  const errored = await modelRunWith({ dir: modelDir, cfg: modelAllowed, answers: { 'Amazon': 500, 'Corner Kiosk': 'none' } });
  assert.deepEqual(errored.asked, ['Amazon', 'Corner Kiosk']);
  assert.deepEqual(errored.updates, []);
  assert.equal(errored.result.waiting, 1);
  assert.equal(errored.lines.at(-1).split(' ').at(-1), 'waiting=1');
  const again = await modelRunWith({ dir: modelDir, cfg: modelAllowed, answers: { 'Amazon': 'electronics' } });
  assert.deepEqual(again.asked, ['Amazon']);
  // An ID counts as answered only under the released set it was answered
  // under. A line without `released` counts as the empty set, so it is asked
  // again once modelAllowedTargets is not empty; so is a line of an old-config
  // run with a different set.
  for (const line of [{}, { released: 'clothing,electronics' }]) {
    const releaseDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
    await writeFile(join(releaseDir, 'model-suggested-ids.jsonl'), `${JSON.stringify({ id: uuid(6), run_at: now.toISOString(), ...line })}\n`);
    const asked = await modelRunWith({ dir: releaseDir, cfg: modelAllowed, answers: { 'Amazon': 500 } });
    assert.deepEqual(asked.asked, ['Amazon', 'Corner Kiosk'], JSON.stringify(line));
  }
  assert.deepEqual(again.updates, [['updateTransaction', uuid(3), { category: 'cat-gadgets' }]]);
  assert.equal(again.lines.at(-1).split(' ').at(-1), 'waiting=0');
  assert.deepEqual(await readJsonl(join(modelDir, 'written-ids.jsonl')), [
    { id: uuid(3), changed: ['category'], run_at: now.toISOString(), source: 'model' },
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

test('evaluation threshold: 30 predictions, 95 % precision, out of scope assigned at most 2 %; the model evaluation counts agreement with the rules', async () => {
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

  // The threshold is for the rules only. The model evaluation asks about the
  // bookings of the last 365 days that the rules categorise, with or without
  // a category in Actual, at most the newest 50 per rules category, and
  // never about incoming money, an older booking or one without a rules
  // category. It counts the model's answers per rules category and writes
  // nothing.
  const byModel = await evaluateModelWith();
  assert.equal(byModel.actual.calls.filter((c) => c[0] === 'updateTransaction').length, 0);
  const newestVoltshop = Array.from({ length: 50 }, (_, i) => `Voltshop|ref V${54 - i}`);
  assert.deepEqual(byModel.asked, [
    'Freshmart|', 'Freshmart|card 4711', 'Amazon|', 'Freshmart|', 'Freshmart|', // uuid 11, 4, 2, 14, 12
    ...newestVoltshop,
    'Amazon|set by hand', 'Megastore|', 'Amazon|Birthday present', // uuid 7, 10, 1
    'Threadly|', // uuid 5
  ]);
  assert.deepEqual(byModel.lines, [
    'actual-categoriser start mode=evaluate predictor=model',
    'actual-categoriser midgard-available state=ready',
    'actual-categoriser evaluate-model-summary accounts=1 transactions=72 skipped_older=1 skipped_incoming=1 skipped_transfer=1 ' +
      'skipped_split_parent=1 skipped_starting_balance=0 skipped_deleted=0 amazon=4 mails=4 confirmations=4 rules_categorised=64 ' +
      'selected=59 asked=59 model_error_http_error=1 model_error_invalid_answer=1 midgard=available',
    'actual-categoriser evaluate-model-target target=groceries selected=5 agree=4 other=1 none=0 model_error=0 not_asked=0 chose_household=1',
    'actual-categoriser evaluate-model-target target=electronics selected=50 agree=48 other=1 none=1 model_error=0 not_asked=0 chose_groceries=1',
    'actual-categoriser evaluate-model-target target=household selected=3 agree=1 other=0 none=1 model_error=1 not_asked=0',
    'actual-categoriser evaluate-model-target target=clothing selected=1 agree=0 other=0 none=0 model_error=1 not_asked=0',
  ]);
  assert.ok(!byModel.lines.join('\n').includes('threshold'), 'the model evaluation logs no threshold');
});

test('the model evaluation sends no model request and reads nothing while Midgard is unavailable', async () => {
  const cases = [
    // Switched off: no answer at all.
    [async () => { throw new TypeError('fetch failed'); }, 'state=unavailable reason=unreachable'],
    // On, but a game holds the GPU: ADR-0005's busy_gaming, by state or by 503.
    [async () => Response.json({ state: 'busy', model: null }), 'state=busy_gaming reason=gate_closed'],
    [async () => new Response('', { status: 503 }), 'state=busy_gaming reason=gate_closed'],
    // Loading a model is not usable yet either.
    [async () => Response.json({ state: 'loading', model: null }), 'state=loading reason=loading'],
  ];
  for (const [health, cause] of cases) {
    const { requests, lines, score, opened, mailRead } = await evaluateModelWith(health);
    assert.equal(requests.length, 0, cause);
    assert.equal(opened(), 0, `${cause}: Actual is not opened`);
    assert.equal(mailRead(), 0, `${cause}: no mail is read`);
    assert.match(score.message, /^Midgard is not available/);
    assert.deepEqual(lines, ['actual-categoriser start mode=evaluate predictor=model', `actual-categoriser midgard-unavailable ${cause}`]);

    // The model run contacts only the health endpoint and ends without an
    // error: Actual, mail and the model client are never used.
    const modelDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
    const offline = await modelRunWith({ dir: modelDir, health });
    assert.equal(offline.healthCalls.length, 1, cause);
    assert.deepEqual([offline.asked.length, offline.opened(), offline.mailRead()], [0, 0, 0], cause);
    assert.equal(offline.result.available, false);
    assert.deepEqual(offline.lines, ['actual-categoriser start mode=write predictor=model', `actual-categoriser midgard-unavailable ${cause}`]);
  }

  // Midgard goes away during the model evaluation: healthy for the check at
  // the start and before the first three requests, then a game takes the
  // GPU. No request follows, one line names the cause, and the counts so far
  // are logged with the rest as not_asked.
  let healthCalls = 0;
  const lost = await evaluateModelWith(async () => (++healthCalls <= 4 ? ready() : Response.json({ state: 'busy', model: null })));
  assert.deepEqual(lost.asked, ['Freshmart|', 'Freshmart|card 4711', 'Amazon|']);
  assert.equal(healthCalls, 5, 'no health check after the loss either');
  assert.deepEqual(lost.lines.slice(1), [
    'actual-categoriser midgard-available state=ready',
    'actual-categoriser midgard-lost state=busy_gaming reason=gate_closed asked=3',
    'actual-categoriser evaluate-model-summary accounts=1 transactions=72 skipped_older=1 skipped_incoming=1 skipped_transfer=1 ' +
      'skipped_split_parent=1 skipped_starting_balance=0 skipped_deleted=0 amazon=4 mails=4 confirmations=4 rules_categorised=64 ' +
      'selected=59 asked=3 midgard=lost',
    'actual-categoriser evaluate-model-target target=groceries selected=5 agree=2 other=1 none=0 model_error=0 not_asked=2 chose_household=1',
    'actual-categoriser evaluate-model-target target=electronics selected=50 agree=0 other=0 none=0 model_error=0 not_asked=50',
    'actual-categoriser evaluate-model-target target=household selected=3 agree=0 other=0 none=0 model_error=0 not_asked=3',
    'actual-categoriser evaluate-model-target target=clothing selected=1 agree=0 other=0 none=0 model_error=0 not_asked=1',
  ]);
});

test('--since reads transactions older than lookbackDays; the summary counts reasons, unparsed mail and categories outside the lookback', async () => {
  // Older than lookbackDays (90) before now: groceries by the rules, and no rule.
  const old = [
    { id: uuid(20), account: 'acc', date: '2026-03-01', amount: -500, payee: 'p-fresh' },
    { id: uuid(21), account: 'acc', date: '2026-03-02', amount: -400, payee: 'p-other' },
  ];
  const mailWithoutOrder = email({ id: 'm5', subject: 'Your order news', receivedAt: '2026-11-01T09:00:00Z', text: 'No number here' });
  const mailSince = [];
  async function sinceRun(since) {
    const actual = fakeActual();
    actual.transactions.push(...old);
    actual.getTransactions = async (accountId, start, end) =>
      accountId === 'acc' ? actual.transactions.filter((t) => t.date >= start && t.date <= end) : [];
    const mail = {
      fetchEmails: async ({ since: from }) => {
        mailSince.push(isoDate(from));
        return [...(await fakeMail.fetchEmails()), mailWithoutOrder];
      },
    };
    const lines = [];
    await run({ actual, mail, config: allowAll, dryRun: true, ledgerPath: '/nonexistent/written-ids.jsonl', log: createLogger((l) => lines.push(l)), now, since });
    return lines.find((l) => l.startsWith('actual-categoriser summary '));
  }
  const tail = 'targets_missing=1 targets_allowed=4 skipped_categorised=6 skipped_transfer=1 skipped_split_parent=1 skipped_starting_balance=0 skipped_deleted=0';
  assert.equal(
    await sinceRun('2026-01-01'),
    'actual-categoriser summary accounts=1 transactions=17 uncategorised=9 amazon=3 mails=5 confirmations=4 proposed=5 proposed_category=5 ' +
      `suggested_only=0 proposed_notes=2 unclear=4 mails_unparsed=1 would_set_outside_lookback=1 written=0 ${tail} ` +
      'reason_no_rule=2 reason_several_candidates=1 reason_target_missing=1 amazon_items=2 amazon_several_candidates=1',
  );
  assert.equal(
    await sinceRun(undefined),
    'actual-categoriser summary accounts=1 transactions=15 uncategorised=7 amazon=3 mails=5 confirmations=4 proposed=4 proposed_category=4 ' +
      `suggested_only=0 proposed_notes=2 unclear=3 mails_unparsed=1 would_set_outside_lookback=0 written=0 ${tail} ` +
      'reason_no_rule=1 reason_several_candidates=1 reason_target_missing=1 amazon_items=2 amazon_several_candidates=1',
  );
  // Mail is read from mail.lookbackDays (180) before the start, as without --since.
  assert.deepEqual(mailSince, ['2025-07-05', '2026-02-23']);

  assert.equal(parseSince(undefined), undefined);
  assert.equal(parseSince('2026-01-01'), '2026-01-01');
  for (const bad of ['2026-1-1', '01.01.2026', '2026-02-30', '2026-01-01T00:00', '']) {
    assert.throws(() => parseSince(bad), /--since needs a date as YYYY-MM-DD/);
  }
  assert.throws(() => parseSince('2026-01-01', { evaluate: true }), /not with --evaluate/);
  assert.throws(() => parseSince('2026-01-01', { evaluate: true, model: true }), /not with --evaluate/);
  assert.equal(parseSince('2026-01-01', { model: true }), '2026-01-01');
});

test('log output holds counts and transaction IDs only, no booking content', async () => {
  const ledger = join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl');
  const evaluation = await evaluateWith(ledger);
  const byModel = await evaluateModelWith();
  assert.equal(byModel.requests.length, 59, 'the model saw the bookings');
  const offline = await evaluateModelWith(async () => Response.json({ state: 'busy' }));
  const modelDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const modelRunLines = [
    ...(await modelRunWith({ dir: modelDir, cfg: { ...allowAll, modelAllowedTargets: new Set(['electronics']) }, answers: { 'Amazon': 'electronics', 'Corner Kiosk': 503 } })).lines,
    // The fakes don't keep the first run's write, so uuid(3) is asked again.
    ...(await modelRunWith({ dir: modelDir, answers: { 'Amazon': 'none', 'Corner Kiosk': 'bananas' } })).lines,
  ];
  // Counts only, and the last line ends with the number still waiting.
  assert.equal(
    modelRunLines.at(-1),
    'actual-categoriser model-summary uncategorised=8 incoming=1 answered_before=0 settled_by_rules=5 amazon=3 mails=4 asked=2 ' +
      'set=0 suggested=1 suggested_none=1 kept_by_hand=0 model_error=1 model_error_invalid_answer=1 targets_model_allowed=0 waiting=1',
  );
  // --since: an uncategorised transaction older than lookbackDays (90) is asked
  // about only with it.
  const older = [{ id: uuid(21), account: 'acc', date: '2026-03-02', amount: -400, payee: 'p-other' }];
  const withoutSince = await modelRunWith({ dir: await mkdtemp(join(tmpdir(), 'categoriser-')), older });
  const withSince = await modelRunWith({ dir: await mkdtemp(join(tmpdir(), 'categoriser-')), older, since: '2026-01-01' });
  assert.deepEqual([withoutSince.asked.length, withSince.asked.length], [2, 3]);
  assert.equal(
    withSince.lines.at(-1),
    'actual-categoriser model-summary uncategorised=9 incoming=1 answered_before=0 settled_by_rules=5 amazon=3 mails=4 asked=3 ' +
      'set=0 suggested=3 suggested_none=3 kept_by_hand=0 model_error=0 targets_model_allowed=0 waiting=0',
  );
  for (const dryRun of [true, false]) {
    const { lines: runLines, result } = await runWith(dryRun);
    const lines = [...runLines, ...evaluation.lines, ...byModel.lines, ...offline.lines, ...modelRunLines];
    const logged = lines.join('\n');
    const report = renderReport(result);
    // Every piece of booking or mail content the report holds stays out of the logs.
    const content = [
      'Amazon', 'AMZN', 'Freshmart', 'Threadly', 'Corner Kiosk', 'Birthday present', 'card 4711', 'set by hand', 'Misc', 'cat-',
      ORDER_A, 'Zephyr', 'Moonbean', 'Bubbly', 'Glowfin', 'Your order', 'Shipped', '50.00', '5000', '12.34', '1234',
      'bananas', 'Kiosk', 'midgard-qwen', 'test-key', 'Voltshop', 'ref V', 'refund', 'too old', 'DE75', '10.54', '1054',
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
