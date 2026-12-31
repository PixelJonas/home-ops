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

export async function evaluate({ actual, mail, config, ledgerPath, log, now = new Date() }) {
  log.event('start', { mode: 'evaluate' });
  const writtenIds = await readLedgerIds(ledgerPath);

  const mapping = resolveTargets(config.targets, await actual.getCategories());
  const keyOfCategory = new Map(mapping.filter((m) => m.categoryId).map((m) => [m.categoryId, m.key]));

  const startDate = daysAgo(now, EVALUATION_DAYS);
  const { accounts, transactions } = await readTransactions(actual, isoDate(startDate), isoDate(now));
  const { evaluated, skipped } = selectCategorised(transactions, writtenIds);
  const found = await predictAll({ txs: evaluated, actual, mail, config, since: startDate });

  const pairs = found.predictions.map((p) => ({ truth: keyOfCategory.get(p.tx.category) ?? null, pred: p.key }));
  const score = scoreEvaluation(pairs, config.targets.map((t) => t.key));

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
    out_of_scope: score.outOfScope.total,
    out_of_scope_abstain: score.outOfScope.abstain,
    out_of_scope_assigned: score.outOfScope.assigned,
    out_of_scope_threshold: score.outOfScope.met ? 'met' : 'not_met',
  });
  log.event('evaluate-confusion', score.confusion);
  for (const [key, t] of Object.entries(score.targets)) {
    log.event('evaluate-target', {
      target: key,
      hit: t.hit,
      wrong: t.wrong,
      abstain: t.abstain,
      predictions: t.predictions,
      threshold: t.met ? 'met' : 'not_met',
    });
  }
  return score;
}
