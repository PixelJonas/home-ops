import { SafeError } from './errors.mjs';
import { readLedgerIds } from './ledger.mjs';
import { daysAgo, isoDate, predictAll, readTransactions, resolveTargets } from './run.mjs';
import { selectCategorised, selectForModelEvaluation } from './select.mjs';

// Two measurements, neither of which writes to Actual, the ledger or the
// report; the result goes to the log as counts only.
// - `--evaluate`: the rules against the categories already in Actual.
// - `--evaluate --model`: the local model on Midgard against the rules.
// Neither releases a category. Jonas releases the rules per category after
// reading a dry-run report, and the model per category after reading its
// suggestions in the model report; a PR then adds the key to allowedTargets
// or modelAllowedTargets.

export const EVALUATION_DAYS = 365;
// The model evaluation asks about at most this many transactions per rules
// category, newest first, so that a run fits into the time Midgard is on.
export const MODEL_PER_CATEGORY = 50;
export const OUT_OF_SCOPE = 'out_of_scope';

// A reference threshold for reading the rules evaluation, per target: at
// least 30 predictions and a precision hit / (hit + wrong) of at least 95 %. Across
// all targets, at most 2 % of the out-of-scope transactions may get a
// target. Integer arithmetic, so 19 of 20 is exactly 95 %. Meeting it
// changes nothing in a run.
export const MIN_PREDICTIONS = 30;
export const MIN_PRECISION_PCT = 95;
export const MAX_OUT_OF_SCOPE_ASSIGNED_PCT = 2;

// `pairs` holds one { truth, pred } per transaction: target keys, or null
// for a category outside the targets (truth) or no prediction (pred).
//
// Per target T: hit = predicted T and true T; wrong = predicted T but true
// something else, out of scope included; abstain = true T, no prediction.
// A transaction of T predicted as another target counts as wrong for that
// other target and shows in the confusion counts.
export function scoreEvaluation(pairs, keys) {
  const targets = Object.fromEntries(keys.map((k) => [k, { hit: 0, wrong: 0, abstain: 0 }]));
  const outOfScope = { total: 0, abstain: 0, assigned: 0 };
  const confusion = {};
  for (const { truth, pred } of pairs) {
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
  return { targets, outOfScope, confusion };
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

// Runs one evaluation. Without `model` it measures the rules against the
// categories in Actual. With `model` ({ checkHealth, client }) it measures
// the model against the rules (compareModelWithRules): Midgard is asked
// first, and when it is unavailable the run stops before Actual is read and
// before any model request. `openActual` opens the adapter, which is closed
// at the end.
export async function evaluate({ openActual, mail, config, ledgerPath, log, model, now = new Date() }) {
  log.event('start', model ? { mode: 'evaluate', predictor: 'model' } : { mode: 'evaluate' });
  if (model) await requireMidgard({ checkHealth: model.checkHealth, log });
  const writtenIds = model ? null : await readLedgerIds(ledgerPath);
  const actual = await openActual();
  try {
    if (model) return await compareModelWithRules({ actual, mail, config, log, model, now });
    return await scoreAgainstActual({ actual, mail, config, writtenIds, log, now });
  } finally {
    await actual.close?.();
  }
}

// The rules' answer for every booking of the last EVALUATION_DAYS days, with
// or without a category in Actual, incoming money left out. The bookings the
// rules give a category, Amazon mail match included, are grouped by that
// category, newest first, at most MODEL_PER_CATEGORY each.
export async function selectByRules({ actual, mail, config, now }) {
  const startDate = daysAgo(now, EVALUATION_DAYS);
  const { accounts, transactions } = await readTransactions(actual, isoDate(startDate), isoDate(now));
  const { candidates, skipped } = selectForModelEvaluation(transactions, isoDate(startDate));
  const found = await predictAll({ txs: candidates, actual, mail, config, since: startDate });
  const byKey = new Map(config.targets.map((t) => [t.key, []]));
  for (const p of found.predictions) if (p.key) byKey.get(p.key).push(p.tx);
  let categorised = 0;
  for (const [key, txs] of byKey) {
    categorised += txs.length;
    byKey.set(key, txs.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, MODEL_PER_CATEGORY));
  }
  const counts = {
    accounts: accounts.length,
    transactions: candidates.length + Object.values(skipped).reduce((a, b) => a + b, 0),
    ...Object.fromEntries(Object.entries(skipped).map(([k, v]) => [`skipped_${k}`, v])),
    amazon: found.amazon,
    mails: found.mails,
    confirmations: found.confirmations,
    rules_categorised: categorised,
  };
  return { byKey, counts };
}

// Asks the model about each selected booking, category by category in the
// order of the targets, and compares its answer with the rules' category:
// agree, other (another category, counted per chosen category as
// chose_<key>), none, or model_error. Midgard's health is asked before every
// request; once it is unavailable no further request is sent, one
// midgard-lost line names the cause, and the rest counts as not_asked. The
// counts so far are logged either way.
async function compareModelWithRules({ actual, mail, config, log, model, now }) {
  const { byKey, counts } = await selectByRules({ actual, mail, config, now });
  const payeeName = new Map((await actual.getPayees()).map((p) => [p.id, p.name]));
  const targets = {};
  const errorKinds = {};
  let asked = 0;
  let lost = null;
  for (const [key, txs] of byKey) {
    const t = { selected: txs.length, agree: 0, other: 0, none: 0, model_error: 0, not_asked: 0, chose: {} };
    targets[key] = t;
    for (const tx of txs) {
      if (!lost) {
        const health = await model.checkHealth();
        if (!health.usable) {
          lost = health;
          log.event('midgard-lost', { state: health.state, reason: health.reason, asked });
        }
      }
      if (lost) {
        t.not_asked += 1;
        continue;
      }
      asked += 1;
      const result = await model.client.predict({
        payee: payeeName.get(tx.payee),
        importedPayee: tx.imported_payee,
        notes: tx.notes,
      });
      if (result.error) {
        t.model_error += 1;
        errorKinds[`model_error_${result.error}`] = (errorKinds[`model_error_${result.error}`] ?? 0) + 1;
      } else if (result.key === null) t.none += 1;
      else if (result.key === key) t.agree += 1;
      else {
        t.other += 1;
        t.chose[result.key] = (t.chose[result.key] ?? 0) + 1;
      }
    }
  }

  log.event('evaluate-model-summary', {
    ...counts,
    selected: Object.values(targets).reduce((n, t) => n + t.selected, 0),
    asked,
    ...errorKinds,
    midgard: lost ? 'lost' : 'available',
  });
  for (const [key, { chose, ...t }] of Object.entries(targets)) {
    const instead = Object.fromEntries(Object.entries(chose).map(([k, v]) => [`chose_${k}`, v]));
    log.event('evaluate-model-target', { target: key, ...t, ...instead });
  }
  return { targets, asked, lost };
}

async function scoreAgainstActual({ actual, mail, config, writtenIds, log, now }) {
  const mapping = resolveTargets(config.targets, await actual.getCategories());
  const keyOfCategory = new Map(mapping.filter((m) => m.categoryId).map((m) => [m.categoryId, m.key]));

  const startDate = daysAgo(now, EVALUATION_DAYS);
  const { accounts, transactions } = await readTransactions(actual, isoDate(startDate), isoDate(now));
  const { evaluated, skipped } = selectCategorised(transactions, writtenIds);
  const found = await predictAll({ txs: evaluated, actual, mail, config, since: startDate });

  const pairs = found.predictions.map((p) => ({ truth: keyOfCategory.get(p.tx.category) ?? null, pred: p.key }));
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
