import { basename, dirname, join } from 'node:path';
import { openAppendOnly, openLedger, openSuggestionLedger, readLedgerIds, releasedKey } from './ledger.mjs';
import { daysAgo, isoDate, predictAll, readTransactions, resolveTargets } from './run.mjs';
import { selectUncategorised } from './select.mjs';

// The model run (`node main.mjs --model`): the local model on Midgard
// categorises the transactions that wait for it. It runs every 15 minutes
// during the day and is cheap while Midgard is unavailable: then it asks
// Midgard's health endpoint and nothing else.

export const MODEL_REPORT_SUFFIX = '-model';
export const MODEL_SOURCE = 'model';

// The model report sits next to the daily report:
// /report/actual-categoriser-report.md gives
// /report/actual-categoriser-report-model.md.
export function modelReportPathFor(reportPath) {
  const name = basename(reportPath);
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  return join(dirname(reportPath), `${stem}${MODEL_REPORT_SUFFIX}${ext}`);
}

// A transaction waits for the model when it is uncategorised in the
// lookback or since the --since date (`eligible`, see selectUncategorised),
// is not incoming money, has no model result under the current released set
// yet (`answeredIds`, the suggestion ledger) and the rule path, Amazon mail match included, gives it
// no category. Mail is read only for the Amazon transactions among the
// candidates.
export async function selectWaiting({ eligible, answeredIds, actual, mail, config, since }) {
  const counts = { incoming: 0, answered_before: 0, settled_by_rules: 0 };
  const candidates = [];
  for (const tx of eligible) {
    if (tx.amount > 0) counts.incoming += 1;
    else if (answeredIds.has(tx.id)) counts.answered_before += 1;
    else candidates.push(tx);
  }
  const found = await predictAll({ txs: candidates, actual, mail, config, since });
  const waiting = [];
  for (const p of found.predictions) {
    if (p.key) counts.settled_by_rules += 1;
    else waiting.push({ tx: p.tx, text: p.text });
  }
  return { waiting, counts: { ...counts, amazon: found.amazon, mails: found.mails } };
}

// The category the transaction has in Actual right now. The budget is synced
// first, so a category set by hand since the run read the budget is seen.
// A transaction no longer found, or deleted, counts as categorised: it is
// not written.
async function currentCategory(actual, tx, start, end) {
  await actual.sync();
  const all = await actual.getTransactions(tx.account, start, end);
  const stack = [...all];
  while (stack.length) {
    const t = stack.pop();
    if (t.id === tx.id) return t.tombstone ? 'deleted' : t.category ?? null;
    stack.push(...(t.subtransactions ?? []));
  }
  return 'not-found';
}

// One model run. `checkHealth` answers Midgard's availability (midgard.mjs),
// `client` is the model client (model.mjs), `actual` and `mail` the adapters
// opened only when Midgard is available (`openActual()`, `mail`). In a dry
// run nothing is written to Actual or to either ledger; the model report is
// written either way.
//
// For each waiting transaction the model answers a target key, `none` or an
// error. A key in both allowedTargets and modelAllowedTargets whose Actual
// category exists is set in write mode, unless the transaction got a
// category since it was read, and the ledger line carries source=model.
// Every other answer is a suggestion: listed in the model report and, in
// write mode, recorded in the suggestion ledger with the current released
// set so it is not asked again until modelAllowedTargets changes. An
// error records nothing: the transaction keeps waiting.
//
// `since` ('YYYY-MM-DD', optional) reads transactions from that date instead
// of `lookbackDays` before `now`.
export async function modelRun({
  checkHealth,
  client,
  openActual,
  mail,
  config,
  dryRun,
  ledgerPath,
  suggestionLedgerPath,
  modelReportPath,
  log,
  now = new Date(),
  since,
}) {
  log.event('start', { mode: dryRun ? 'dry-run' : 'write', predictor: 'model' });
  const health = await checkHealth();
  if (!health.usable) {
    log.event('midgard-unavailable', { state: health.state, reason: health.reason });
    return { available: false, health };
  }
  log.event('midgard-available', { state: health.state });

  const answeredIds = await readLedgerIds(suggestionLedgerPath, { released: releasedKey(config.modelAllowedTargets) });
  const actual = await openActual();
  try {
    return await askModel({ actual, client, mail, config, dryRun, ledgerPath, suggestionLedgerPath, modelReportPath, answeredIds, log, now, since });
  } finally {
    await actual.close?.();
  }
}

async function askModel({ actual, client, mail, config, dryRun, ledgerPath, suggestionLedgerPath, modelReportPath, answeredIds, log, now, since }) {
  const mapping = resolveTargets(config.targets, await actual.getCategories());
  const categoryOf = new Map(mapping.map((m) => [m.key, m]));
  const payeeName = new Map((await actual.getPayees()).map((p) => [p.id, p.name]));

  const startDate = since ? new Date(`${since}T00:00:00Z`) : daysAgo(now, config.lookbackDays);
  const start = isoDate(startDate);
  const end = isoDate(now);
  const { transactions } = await readTransactions(actual, start, end);
  const { eligible } = selectUncategorised(transactions);
  const selection = await selectWaiting({ eligible, answeredIds, actual, mail, config, since: startDate });

  const counts = { set: 0, suggested: 0, suggested_none: 0, kept_by_hand: 0, model_error: 0 };
  const errorKinds = {};
  const suggestions = [];
  let recorded = 0;
  const ledger = dryRun ? null : await openLedger(ledgerPath);
  const suggestionLedger = dryRun ? null : await openSuggestionLedger(suggestionLedgerPath, releasedKey(config.modelAllowedTargets));
  try {
    for (const { tx, text } of selection.waiting) {
      const result = await client.predict({
        payee: payeeName.get(tx.payee),
        importedPayee: tx.imported_payee,
        notes: tx.notes,
      });
      if (result.error) {
        counts.model_error += 1;
        errorKinds[`model_error_${result.error}`] = (errorKinds[`model_error_${result.error}`] ?? 0) + 1;
        continue;
      }
      const target = result.key ? categoryOf.get(result.key) : null;
      // The model is asked about outgoing money only, which never gets the
      // income target: such an answer stays a suggestion.
      const release =
        target?.categoryId && !target.income && config.allowedTargets.has(target.key) && config.modelAllowedTargets.has(target.key);
      if (release) {
        if (dryRun) {
          counts.set += 1;
          continue;
        }
        if ((await currentCategory(actual, tx, start, end)) !== null) {
          counts.kept_by_hand += 1;
          continue;
        }
        await actual.updateTransaction(tx.id, { category: target.categoryId });
        await ledger.append(tx.id, ['category'], now, MODEL_SOURCE);
        counts.set += 1;
        recorded += 1;
        continue;
      }
      suggestions.push({ tx, text, key: result.key });
      counts.suggested += 1;
      if (!result.key) counts.suggested_none += 1;
      if (!dryRun) {
        await suggestionLedger.append(tx.id, now);
        recorded += 1;
      }
    }
  } finally {
    await ledger?.close();
    await suggestionLedger?.close();
  }

  if (suggestions.length) {
    await appendModelReport(modelReportPath, renderModelRun({ suggestions, mapping, dryRun, model: client.model, now }));
  }

  log.event('model-summary', {
    uncategorised: eligible.length,
    ...selection.counts,
    asked: selection.waiting.length,
    ...counts,
    ...errorKinds,
    targets_model_allowed: config.modelAllowedTargets.size,
    waiting: selection.waiting.length - recorded - counts.kept_by_hand,
  });
  return { available: true, counts, suggestions, waiting: selection.waiting.length - recorded - counts.kept_by_hand };
}

function cell(value) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/\|/gu, '\\|')
    .trim();
}

const HEAD = ['| ID | Date | Amount | Booking text |', '| --- | --- | --- | --- |'];
const row = (s) => `| ${s.tx.id} | ${s.tx.date} | ${(s.tx.amount / 100).toFixed(2)} | ${cell(s.text)} |`;

// One run's block in the model report: one section per suggested category
// in the order of the targets, then the `none` answers.
export function renderModelRun({ suggestions, mapping, dryRun, model, now }) {
  const out = ['', `## Model run ${now.toISOString()}${dryRun ? ' (dry run, nothing recorded)' : ''}, ${cell(model)}`];
  for (const m of mapping) {
    const group = suggestions.filter((s) => s.key === m.key);
    if (group.length === 0) continue;
    out.push('', `### ${cell(m.actualName)} (${m.key}): ${group.length} ${group.length === 1 ? 'suggestion' : 'suggestions'}`, '', ...HEAD);
    for (const s of group) out.push(row(s));
  }
  const none = suggestions.filter((s) => !s.key);
  if (none.length) {
    out.push('', `### none: ${none.length}`, '', ...HEAD);
    for (const s of none) out.push(row(s));
  }
  out.push('');
  return out.join('\n');
}

// The model report collects the suggestions of every run, newest last: a
// suggested transaction is not asked again, so a later run must not drop it.
// Mode 0600; it holds booking content. Jonas may delete it after reading.
export async function appendModelReport(path, block) {
  const file = await openAppendOnly(path);
  try {
    const { size } = await file.stat();
    await file.write(size === 0 ? `# actual-categoriser model suggestions\n${block}` : block);
  } finally {
    await file.close();
  }
}
