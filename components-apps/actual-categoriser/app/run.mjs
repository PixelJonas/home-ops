import { isAmazon } from './amazon.mjs';
import { bookingText, categoriseBooking, categoriseItems, categoriseWholeOrder } from './categorise.mjs';
import { parseConfirmation } from './mailparse.mjs';
import { matchTransaction } from './matcher.mjs';
import { openLedger } from './ledger.mjs';
import { mergeNotes } from './notes.mjs';
import { selectUncategorised } from './select.mjs';

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

function daysAgo(now, days) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - days);
  return d;
}

// Maps each target to the Actual category of the same name (case-insensitive,
// income categories excluded). The program never creates a category.
export function resolveTargets(targets, actualCategories) {
  const byName = new Map();
  for (const c of actualCategories) {
    if (c.is_income) continue;
    const name = c.name.trim().toLowerCase();
    byName.set(name, [...(byName.get(name) ?? []), c]);
  }
  return targets.map((t) => {
    const found = byName.get(t.actualName.trim().toLowerCase()) ?? [];
    if (found.length === 1) return { key: t.key, actualName: t.actualName, categoryId: found[0].id, status: 'found' };
    return { key: t.key, actualName: t.actualName, categoryId: null, status: found.length ? 'ambiguous' : 'missing' };
  });
}

// One pass over Actual. `actual` and `mail` are adapters (see actual.mjs and
// jmap.mjs); tests pass fakes. In a dry run nothing is written to Actual and
// the ledger at `ledgerPath` is not touched. In write mode every changed
// transaction is appended to the ledger right after its update.
export async function run({ actual, mail, config, dryRun, ledgerPath, log, now = new Date() }) {
  log.event('start', { mode: dryRun ? 'dry-run' : 'write' });

  const mapping = resolveTargets(config.targets, await actual.getCategories());
  const categoryOf = new Map(mapping.map((m) => [m.key, m]));

  const start = isoDate(daysAgo(now, config.lookbackDays));
  const end = isoDate(now);
  const accounts = (await actual.getAccounts()).filter((a) => !a.offbudget && !a.closed);
  const transactions = [];
  for (const account of accounts) transactions.push(...(await actual.getTransactions(account.id, start, end)));
  const { eligible, skipped } = selectUncategorised(transactions);

  const payeeName = new Map((await actual.getPayees()).map((p) => [p.id, p.name]));
  const texts = new Map(eligible.map((tx) => [tx.id, bookingText(tx, payeeName.get(tx.payee))]));
  const amazonTx = eligible.filter((tx) => isAmazon(texts.get(tx.id), config.amazonPattern));

  let records = [];
  let mailCount = 0;
  if (amazonTx.length > 0) {
    const since = daysAgo(now, config.lookbackDays + config.mailLookbackDays);
    const emails = await mail.fetchEmails({ mailbox: config.mailbox, since });
    mailCount = emails.length;
    records = emails.map(parseConfirmation).filter(Boolean);
  }

  const changes = [];
  const unclear = [];
  for (const tx of eligible) {
    const text = texts.get(tx.id);
    let key = null;
    let reason;
    let notes = null;
    let match = null;
    if (amazonTx.includes(tx)) {
      match = matchTransaction(tx, text, records, config);
      if (match.status !== 'matched') {
        unclear.push({ tx, text, reason: match.reason });
        continue;
      }
      const categorise = match.chargeItemsKnown ? categoriseItems : categoriseWholeOrder;
      ({ key, reason } = categorise(match.items, config.targets));
      const merged = mergeNotes(tx.notes, match.items.map((it) => it.name));
      if (merged !== (tx.notes ?? '')) notes = merged;
    } else {
      ({ key, reason } = categoriseBooking(text, config.targets));
    }

    let category = null;
    if (key) {
      const target = categoryOf.get(key);
      if (target.categoryId) category = target;
      else reason = `target-${target.status}`;
    }
    if (!category && !notes) {
      unclear.push({ tx, text, reason, match });
      continue;
    }
    changes.push({ tx, text, category, notes, reason, match });
  }

  let written = 0;
  if (!dryRun) {
    if (!ledgerPath) throw new Error('write mode needs a ledger path');
    const ledger = await openLedger(ledgerPath);
    try {
      for (const change of changes) {
        const fields = {};
        if (change.category) fields.category = change.category.categoryId;
        if (change.notes !== null) fields.notes = change.notes;
        await actual.updateTransaction(change.tx.id, fields);
        await ledger.append(change.tx.id, Object.keys(fields), now);
        written += 1;
      }
    } finally {
      await ledger.close();
    }
  }

  const counts = {
    accounts: accounts.length,
    transactions: eligible.length + Object.values(skipped).reduce((a, b) => a + b, 0),
    uncategorised: eligible.length,
    amazon: amazonTx.length,
    mails: mailCount,
    confirmations: records.length,
    proposed: changes.length,
    proposed_category: changes.filter((c) => c.category).length,
    proposed_notes: changes.filter((c) => c.notes !== null).length,
    unclear: unclear.length,
    written,
    targets_missing: mapping.filter((m) => m.status !== 'found').length,
    ...Object.fromEntries(Object.entries(skipped).map(([k, v]) => [`skipped_${k}`, v])),
  };
  log.event('summary', counts);
  log.ids(dryRun ? 'proposed' : 'written', changes.map((c) => c.tx.id));
  log.ids('unclear', unclear.map((u) => u.tx.id));

  return { dryRun, start, end, mapping, changes, unclear, counts };
}
