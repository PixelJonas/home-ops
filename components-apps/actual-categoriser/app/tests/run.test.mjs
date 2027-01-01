import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { evaluate, scoreEvaluation } from '../evaluate.mjs';
import { createLogger } from '../log.mjs';
import { isWriteMode } from '../main.mjs';
import { checkMidgard } from '../midgard.mjs';
import { createModelClient } from '../model.mjs';
import { modelRun } from '../modelrun.mjs';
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
  const score = await evaluate({ openActual: async () => actual, mail: fakeMail, config, ledgerPath, log: createLogger((l) => lines.push(l)), now });
  return { actual, lines, score };
}

// The model as predictor. `health` answers Midgard's /healthz; the model's
// answer is picked by the booking's amount, the only field that tells the
// fixtures apart. The mail adapter must not be used.
const modelAnswers = {
  '-50.00': 'household', // uuid(7), true household: hit
  '-4.00': 'none', // uuid(10), true household: abstain
  '-42.00': 'electronics', // uuid(12), true electronics: hit
  '-3.00': 500, // uuid(13), out of scope: HTTP error
  '-8.00': 'groceries', // uuid(14), out of scope: assigned, wrong
  '-6.50': 'bananas', // uuid(15), true groceries: invalid answer
};

async function evaluateModelWith(ledgerPath, health = async () => Response.json({ state: 'ready', model: 'qwen' })) {
  const actual = fakeActual();
  const lines = [];
  const requests = [];
  let opened = 0;
  const client = createModelClient({
    apiKey: 'test-key',
    targets: config.targets,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      const answer = modelAnswers[JSON.parse(body.messages[1].content).amount_eur];
      if (typeof answer === 'number') return new Response('{}', { status: answer });
      return Response.json({ model: body.model, choices: [{ message: { content: answer } }] });
    },
  });
  const noMail = { fetchEmails: async () => assert.fail('the model evaluation reads no mail') };
  const run = evaluate({
    openActual: async () => {
      opened += 1;
      return actual;
    },
    mail: noMail,
    config,
    ledgerPath,
    log: createLogger((l) => lines.push(l)),
    model: { checkHealth: () => checkMidgard({ fetch: health }), client },
    now,
  });
  const score = await run.catch((err) => err);
  return { actual, lines, requests, score, opened: () => opened };
}

// The model run. Of the fixtures only uuid(3) (several Amazon candidates,
// -20.00) and uuid(6) (no rule, -7.77) wait for the model; `answers` is
// keyed by amount like modelAnswers. uuid(16) is incoming money. `onAsk`
// runs inside each model request, i.e. after the transaction was selected.
async function modelRunWith({ dir, cfg = allowAll, dryRun = false, answers = {}, health, onAsk = () => {} }) {
  const actual = fakeActual();
  actual.transactions.push({ id: uuid(16), account: 'acc', date: '2026-11-09', amount: 2500, payee: 'p-other' });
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
      const amount = JSON.parse(body.messages[1].content).amount_eur;
      asked.push(amount);
      onAsk(amount, actual);
      const answer = answers[amount];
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
  const answers = { '-20.00': 'electronics', '-7.77': 'none' };
  const dir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const suggestOnly = await modelRunWith({ dir, answers });
  assert.deepEqual(suggestOnly.asked, ['-20.00', '-7.77']);
  assert.deepEqual(suggestOnly.updates, []);
  assert.equal(await readFile(join(dir, 'written-ids.jsonl'), 'utf8'), '');
  assert.deepEqual(await readJsonl(join(dir, 'model-suggested-ids.jsonl')), [
    { id: uuid(3), run_at: now.toISOString() },
    { id: uuid(6), run_at: now.toISOString() },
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
  assert.deepEqual(await readJsonl(join(setDir, 'model-suggested-ids.jsonl')), [{ id: uuid(6), run_at: now.toISOString() }]);
  // In modelAllowedTargets but not in allowedTargets: a suggestion only.
  const notReleased = await modelRunWith({ dir: await mkdtemp(join(tmpdir(), 'categoriser-')), cfg: { ...config, modelAllowedTargets: new Set(['electronics']) }, answers });
  assert.deepEqual(notReleased.updates, []);

  // A category set by hand between selection and write is kept.
  const byHand = await modelRunWith({
    dir: await mkdtemp(join(tmpdir(), 'categoriser-')),
    cfg: modelAllowed,
    answers,
    onAsk: (amount, actual) => {
      if (amount === '-20.00') actual.transactions.find((t) => t.id === uuid(3)).category = 'cat-misc';
    },
  });
  assert.deepEqual(byHand.updates, []);
  assert.ok(byHand.actual.calls.some((c) => c[0] === 'sync'), 'the budget is synced before the write');
  assert.equal(byHand.result.counts.kept_by_hand, 1);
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

  // The model evaluation: same selection and count lines, plus model_error.
  // A model error is neither hit, wrong nor abstain; none is an abstain.
  const byModel = await evaluateModelWith(join(dir, 'no-ledger.jsonl'));
  assert.equal(byModel.actual.calls.filter((c) => c[0] === 'updateTransaction').length, 0);
  assert.equal(byModel.requests.length, 6);
  assert.deepEqual(byModel.lines.slice(0, 2), [
    'actual-categoriser start mode=evaluate predictor=model',
    'actual-categoriser midgard-available state=ready',
  ]);
  assert.deepEqual(byModel.lines.slice(2), [
    'actual-categoriser evaluate-summary accounts=1 transactions=15 evaluated=6 amazon=1 mails=0 confirmations=0 ' +
      'ledger_ids=0 targets_missing=1 skipped_uncategorised=7 skipped_ledger=0 skipped_transfer=1 skipped_split_parent=1 ' +
      'skipped_starting_balance=0 skipped_deleted=0 out_of_scope=1 out_of_scope_abstain=0 out_of_scope_assigned=1 out_of_scope_threshold=not_met ' +
      'model_error=2 model_error_http_error=1 model_error_invalid_answer=1',
    'actual-categoriser evaluate-confusion pred_household_true_household=1 pred_electronics_true_electronics=1 pred_groceries_true_out_of_scope=1',
    'actual-categoriser evaluate-target target=groceries hit=0 wrong=1 abstain=0 predictions=1 threshold=not_met',
    'actual-categoriser evaluate-target target=electronics hit=1 wrong=0 abstain=0 predictions=1 threshold=not_met',
    'actual-categoriser evaluate-target target=household hit=1 wrong=0 abstain=1 predictions=1 threshold=not_met',
    'actual-categoriser evaluate-target target=clothing hit=0 wrong=0 abstain=0 predictions=0 threshold=not_met',
  ]);

  // The model run: a model error records nothing, so the transaction keeps
  // waiting and the next run asks again; a suggested transaction is not
  // asked again. A dry run writes neither ledger.
  const modelDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const modelAllowed = { ...allowAll, modelAllowedTargets: new Set(['electronics']) };
  const dryModel = await modelRunWith({ dir: modelDir, cfg: modelAllowed, dryRun: true, answers: { '-20.00': 'electronics' } });
  assert.deepEqual(dryModel.updates, []);
  assert.ok(!existsSync(join(modelDir, 'written-ids.jsonl')) && !existsSync(join(modelDir, 'model-suggested-ids.jsonl')));
  assert.equal(dryModel.result.waiting, 2);
  const errored = await modelRunWith({ dir: modelDir, cfg: modelAllowed, answers: { '-20.00': 500, '-7.77': 'none' } });
  assert.deepEqual(errored.asked, ['-20.00', '-7.77']);
  assert.deepEqual(errored.updates, []);
  assert.equal(errored.result.waiting, 1);
  assert.equal(errored.lines.at(-1).split(' ').at(-1), 'waiting=1');
  const again = await modelRunWith({ dir: modelDir, cfg: modelAllowed, answers: { '-20.00': 'electronics' } });
  assert.deepEqual(again.asked, ['-20.00']);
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

test('the model evaluation sends no model request and reads nothing while Midgard is unavailable', async () => {
  const ledgerPath = join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl');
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
    const { requests, lines, score, opened } = await evaluateModelWith(ledgerPath, health);
    assert.equal(requests.length, 0, cause);
    assert.equal(opened(), 0, `${cause}: Actual is not opened`);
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
});

test('log output holds counts and transaction IDs only, no booking content', async () => {
  const ledger = join(await mkdtemp(join(tmpdir(), 'categoriser-')), 'written-ids.jsonl');
  const evaluation = await evaluateWith(ledger);
  const byModel = await evaluateModelWith(ledger);
  assert.equal(byModel.requests.length, 6, 'the model saw the bookings');
  const offline = await evaluateModelWith(ledger, async () => Response.json({ state: 'busy' }));
  const modelDir = await mkdtemp(join(tmpdir(), 'categoriser-'));
  const modelRunLines = [
    ...(await modelRunWith({ dir: modelDir, cfg: { ...allowAll, modelAllowedTargets: new Set(['electronics']) }, answers: { '-20.00': 'electronics', '-7.77': 503 } })).lines,
    // The fakes don't keep the first run's write, so uuid(3) is asked again.
    ...(await modelRunWith({ dir: modelDir, answers: { '-20.00': 'none', '-7.77': 'bananas' } })).lines,
  ];
  // Counts only, and the last line ends with the number still waiting.
  assert.equal(
    modelRunLines.at(-1),
    'actual-categoriser model-summary uncategorised=8 incoming=1 answered_before=0 settled_by_rules=5 amazon=3 mails=4 asked=2 ' +
      'set=0 suggested=1 suggested_none=1 kept_by_hand=0 model_error=1 model_error_invalid_answer=1 targets_model_allowed=0 waiting=1',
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
      'bananas', 'Kiosk', 'midgard-qwen', 'test-key',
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
