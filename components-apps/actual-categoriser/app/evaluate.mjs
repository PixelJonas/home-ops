import { isAmazon } from './amazon.mjs';
import { bookingText } from './categorise.mjs';
import { SafeError } from './errors.mjs';
import { readLedgerIds } from './ledger.mjs';
import { daysAgo, isoDate, predictAll, readTransactions, resolveTargets } from './run.mjs';
import { selectCategorised } from './select.mjs';

// Measures the rules against the categories already in Actual. Nothing is
// written to Actual, the ledger or the report; the result goes to the log
// as counts only. It releases no category: only Jonas does, after reading a
// dry-run report, and a PR adds the target key to allowedTargets.

export const EVALUATION_DAYS = 365;
export const OUT_OF_SCOPE = 'out_of_scope';

// A reference threshold for reading the counts, per target: at least 30
// predictions and a precision hit / (hit + wrong) of at least 95 %. Across
// all targets, at most 2 % of the out-of-scope transactions may get a
// target. Integer arithmetic, so 19 of 20 is exactly 95 %. Meeting it
// changes nothing in a run.
export const MIN_PREDICTIONS = 30;
export const MIN_PRECISION_PCT = 95;
export const MAX_OUT_OF_SCOPE_ASSIGNED_PCT = 2;

// `pairs` holds one { truth, pred } per transaction: target keys, or null
// for a category outside the targets (truth) or no prediction (pred). A pair
// with `error` (the model failed on it) counts only in `modelError`: it is
// neither hit, wrong nor abstain, and not part of the out-of-scope counts.
//
// Per target T: hit = predicted T and true T; wrong = predicted T but true
// something else, out of scope included; abstain = true T, no prediction.
// A transaction of T predicted as another target counts as wrong for that
// other target and shows in the confusion counts.
export function scoreEvaluation(pairs, keys) {
  const targets = Object.fromEntries(keys.map((k) => [k, { hit: 0, wrong: 0, abstain: 0 }]));
  const outOfScope = { total: 0, abstain: 0, assigned: 0 };
  const confusion = {};
  let modelError = 0;
  for (const { truth, pred, error } of pairs) {
    if (error) {
      modelError += 1;
      continue;
    }
    if (truth === null) {
      outOfScope.total += 1;
      if (pred === null) outOfScope.abstain += 1;
      else outOfScope.assigned += 1;
    } else if (pred === null) {
      targets[truth].abstain += 1;
    }
    if (pred === null) continue;
    if (pred === truth) targets[pred].hit += 1;
    else targets[pred].wrong += 1;
    const cell = `pred_${pred}_true_${truth ?? OUT_OF_SCOPE}`;
    confusion[cell] = (confusion[cell] ?? 0) + 1;
  }

  outOfScope.met = outOfScope.assigned * 100 <= MAX_OUT_OF_SCOPE_ASSIGNED_PCT * outOfScope.total;
  for (const t of Object.values(targets)) {
    t.predictions = t.hit + t.wrong;
    t.met =
      outOfScope.met &&
      t.predictions >= MIN_PREDICTIONS &&
      t.hit * 100 >= MIN_PRECISION_PCT * t.predictions;
  }
  return { targets, outOfScope, confusion, modelError };
}

// The model as predictor: one request per transaction, in order. `none` is
// an abstain. Incoming money gets no request and abstains, as with the
// rules. An error is kept with its kind and counted apart. No mail is read.
export async function predictWithModel({ txs, actual, config, client }) {
  const payeeName = new Map((await actual.getPayees()).map((p) => [p.id, p.name]));
  const predictions = [];
  for (const tx of txs) {
    if (tx.amount > 0) {
      predictions.push({ tx, key: null });
      continue;
    }
    const result = await client.predict({
      payee: payeeName.get(tx.payee),
      importedPayee: tx.imported_payee,
      notes: tx.notes,
      amount: tx.amount,
    });
    predictions.push({ tx, key: result.key ?? null, error: result.error });
  }
  const amazon = txs.filter((tx) => isAmazon(bookingText(tx, payeeName.get(tx.payee)), config.amazonPattern)).length;
  return { predictions, amazon, mails: 0, confirmations: 0 };
}

// Stops unless Midgard is usable (idle or ready, see midgard.mjs). The log
// names the state and the reason from the health answer.
export async function requireMidgard({ checkHealth, log }) {
  const health = await checkHealth();
  if (!health.usable) {
    log.event('midgard-unavailable', { state: health.state, reason: health.reason });
    throw new SafeError(`Midgard is not available (${health.state}, ${health.reason})`);
  }
  log.event('midgard-available', { state: health.state });
}

// Measures against the categories already in Actual. Nothing is written to
// Actual, the ledger or the report; the result goes to the log as counts
// only. With `model` ({ checkHealth, client }) the local model predicts in
// place of the rules: Midgard is asked first, and when it is unavailable the
// run stops before the ledger or Actual is read and before any model
// request. `openActual` opens the adapter, which is closed at the end.
export async function evaluate({ openActual, mail, config, ledgerPath, log, model, now = new Date() }) {
  log.event('start', model ? { mode: 'evaluate', predictor: 'model' } : { mode: 'evaluate' });
  if (model) await requireMidgard({ checkHealth: model.checkHealth, log });
  const writtenIds = await readLedgerIds(ledgerPath);
  const actual = await openActual();
  try {
    return await scoreAgainstActual({ actual, mail, config, writtenIds, log, model, now });
  } finally {
    await actual.close?.();
  }
}

async function scoreAgainstActual({ actual, mail, config, writtenIds, log, model, now }) {
  const mapping = resolveTargets(config.targets, await actual.getCategories());
  const keyOfCategory = new Map(mapping.filter((m) => m.categoryId).map((m) => [m.categoryId, m.key]));

  const startDate = daysAgo(now, EVALUATION_DAYS);
  const { accounts, transactions } = await readTransactions(actual, isoDate(startDate), isoDate(now));
  const { evaluated, skipped } = selectCategorised(transactions, writtenIds);
  const found = model
    ? await predictWithModel({ txs: evaluated, actual, config, client: model.client })
    : await predictAll({ txs: evaluated, actual, mail, config, since: startDate });

  const pairs = found.predictions.map((p) => ({
    truth: keyOfCategory.get(p.tx.category) ?? null,
    pred: p.key,
    error: p.error,
  }));
  const result = scoreEvaluation(pairs, config.targets.map((t) => t.key));

  log.event('evaluate-summary', {
    accounts: accounts.length,
    transactions: evaluated.length + Object.values(skipped).reduce((a, b) => a + b, 0),
    evaluated: evaluated.length,
    amazon: found.amazon,
    mails: found.mails,
    confirmations: found.confirmations,
    ledger_ids: writtenIds.size,
    targets_missing: mapping.filter((m) => m.status !== 'found').length,
    ...Object.fromEntries(Object.entries(skipped).map(([k, v]) => [`skipped_${k}`, v])),
    out_of_scope: result.outOfScope.total,
    out_of_scope_abstain: result.outOfScope.abstain,
    out_of_scope_assigned: result.outOfScope.assigned,
    out_of_scope_threshold: result.outOfScope.met ? 'met' : 'not_met',
    ...(model ? { model_error: result.modelError, ...modelErrorKinds(found.predictions) } : {}),
  });
  log.event('evaluate-confusion', result.confusion);
  for (const [key, t] of Object.entries(result.targets)) {
    log.event('evaluate-target', {
      target: key,
      hit: t.hit,
      wrong: t.wrong,
      abstain: t.abstain,
      predictions: t.predictions,
      threshold: t.met ? 'met' : 'not_met',
    });
  }
  return result;
}

// model_error_<kind>=n per error kind (see model.mjs), so an operator can
// tell a timeout from a wrong answer without seeing either.
function modelErrorKinds(predictions) {
  const kinds = {};
  for (const { error } of predictions) if (error) kinds[`model_error_${error}`] = (kinds[`model_error_${error}`] ?? 0) + 1;
  return kinds;
}
