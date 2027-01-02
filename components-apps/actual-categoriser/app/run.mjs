import { isAmazon } from './amazon.mjs';
import { ORDER_MAIN, PARTIAL_UNKNOWN, WHOLE_ORDER, bookingText, categoriseBooking, categoriseItems, categoriseWholeOrder } from './categorise.mjs';
import { parseConfirmation } from './mailparse.mjs';
import { matchTransaction } from './matcher.mjs';
import { openLedger } from './ledger.mjs';
import { mergeNotes } from './notes.mjs';
import { selectUncategorised } from './select.mjs';

export function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

export function daysAgo(now, days) {
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - days);
  return d;
}

// Maps each target to the Actual category of the same name
// (case-insensitive): an income target to an income category, every other
// target to a category that is not income.
export function resolveTargets(targets, actualCategories) {
  const byName = new Map();
  for (const c of actualCategories) {
    const name = `${c.is_income ? 'income' : 'spending'}:${c.name.trim().toLowerCase()}`;
    byName.set(name, [...(byName.get(name) ?? []), c]);
  }
  return targets.map((t) => {
    const found = byName.get(`${t.income ? 'income' : 'spending'}:${t.actualName.trim().toLowerCase()}`) ?? [];
    const m = { key: t.key, actualName: t.actualName, income: t.income === true };
    if (found.length === 1) return { ...m, categoryId: found[0].id, status: 'found' };
    return { ...m, categoryId: null, status: found.length ? 'ambiguous' : 'missing' };
  });
}

// The program creates only the categories of targets with `create`. For each
// such target whose category is missing, write mode creates the category in
// its `group`, creating the group as well when no group of that name
// (case-insensitive, not income) exists, and an income target's category in
// the first income group. A dry run creates nothing and marks the category
// `would create`. Each creation is logged by target key, never by name.
export async function createMissingCategories({ actual, targets, mapping, dryRun, log }) {
  const byKey = new Map(targets.map((t) => [t.key, t]));
  const todo = mapping.filter((m) => m.status === 'missing' && byKey.get(m.key).create);
  if (todo.length === 0) return mapping;
  if (dryRun) return mapping.map((m) => (todo.includes(m) ? { ...m, status: 'would create' } : m));

  const groups = [...(await actual.getCategoryGroups())];
  const created = new Map();
  for (const m of todo) {
    const target = byKey.get(m.key);
    let group;
    if (target.income) {
      group = groups.find((g) => g.is_income);
      // A budget always has an income group; without one the target stays missing.
      if (!group) continue;
    } else {
      const name = target.group.trim().toLowerCase();
      group = groups.find((g) => !g.is_income && g.name.trim().toLowerCase() === name);
      if (!group) {
        group = { id: await actual.createCategoryGroup({ name: target.group }), name: target.group, is_income: false };
        groups.push(group);
        log.event('created-group', { key: m.key });
      }
    }
    const categoryId = await actual.createCategory({ name: target.actualName, group_id: group.id, is_income: target.income });
    log.event('created-category', { key: m.key });
    created.set(m.key, { ...m, categoryId, status: 'created' });
  }
  return mapping.map((m) => created.get(m.key) ?? m);
}

// The transactions of every open, on-budget account from `start` to `end`.
export async function readTransactions(actual, start, end) {
  const accounts = (await actual.getAccounts()).filter((a) => !a.offbudget && !a.closed);
  const transactions = [];
  for (const account of accounts) transactions.push(...(await actual.getTransactions(account.id, start, end)));
  return { accounts, transactions };
}

// The rule path for each transaction: booking rules, or for Amazon the mail
// match and the item rules. Returns the predicted target key (or null), the
// reason, the notes after merging the order's products (null when unchanged)
// and the mail match. Reads mail only when an Amazon transaction is among
// `txs`, from `mailLookbackDays` before `since`.
export async function predictAll({ txs, actual, mail, config, since }) {
  const payeeName = new Map((await actual.getPayees()).map((p) => [p.id, p.name]));
  const texts = new Map(txs.map((tx) => [tx.id, bookingText(tx, payeeName.get(tx.payee))]));
  // Incoming money takes the booking path: income, or `incoming` for an
  // Amazon refund. Only outgoing Amazon bookings are matched against mail.
  const amazonTx = new Set(txs.filter((tx) => tx.amount <= 0 && isAmazon(texts.get(tx.id), config.amazonPattern)));

  let records = [];
  let mailCount = 0;
  if (amazonTx.size > 0) {
    const emails = await mail.fetchEmails({ mailbox: config.mailbox, since: daysAgo(since, config.mailLookbackDays) });
    mailCount = emails.length;
    records = emails.map(parseConfirmation).filter(Boolean);
  }

  const predictions = txs.map((tx) => {
    const text = texts.get(tx.id);
    if (!amazonTx.has(tx)) return { tx, text, ...categoriseBooking(text, config.targets, tx.amount, config.amazonPattern), notes: null, match: null };
    const match = matchTransaction(tx, text, records, config);
    if (match.status !== 'matched') return { tx, text, key: null, reason: match.reason, notes: null, match };
    const categorise = match.chargeItemsKnown ? categoriseItems : categoriseWholeOrder;
    const merged = mergeNotes(tx.notes, match.items.map((it) => it.name));
    return { tx, text, ...categorise(match.items, config.targets), notes: merged !== (tx.notes ?? '') ? merged : null, match };
  });
  return { predictions, amazon: amazonTx.size, mails: mailCount, confirmations: records.length };
}

// The reason of a prediction as a log field name: `several-rules` becomes
// `several_rules`, the sentences of a partial order get short names.
const REASON_NAMES = new Map([
  [PARTIAL_UNKNOWN, 'partial_unknown'],
  [WHOLE_ORDER, 'whole_order'],
  [ORDER_MAIN, 'order_main'],
]);
export function reasonName(reason) {
  return REASON_NAMES.get(reason) ?? reason.replace(/-/g, '_');
}

function countBy(list, keyOf, prefix) {
  const counts = {};
  for (const item of list) {
    const key = `${prefix}${reasonName(keyOf(item))}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

// One pass over Actual. `actual` and `mail` are adapters (see actual.mjs and
// jmap.mjs); tests pass fakes. In a dry run nothing is written to Actual and
// the ledger at `ledgerPath` is not touched. In write mode every changed
// transaction is appended to the ledger right after its update.
//
// A category is set only for a target in `config.allowedTargets`; any other
// target stays a suggestion in the report. Notes are written either way.
//
// `since` ('YYYY-MM-DD', optional) reads transactions from that date instead
// of `lookbackDays` before `now`; mail is read from `mailLookbackDays` before
// the start either way.
export async function run({ actual, mail, config, dryRun, ledgerPath, log, now = new Date(), since }) {
  log.event('start', { mode: dryRun ? 'dry-run' : 'write' });

  const resolved = resolveTargets(config.targets, await actual.getCategories());
  const mapping = await createMissingCategories({ actual, targets: config.targets, mapping: resolved, dryRun, log });
  const categoryOf = new Map(mapping.map((m) => [m.key, m]));

  const lookbackStart = isoDate(daysAgo(now, config.lookbackDays));
  const startDate = since ? new Date(`${since}T00:00:00Z`) : daysAgo(now, config.lookbackDays);
  const start = isoDate(startDate);
  const end = isoDate(now);
  const { accounts, transactions } = await readTransactions(actual, start, end);
  const { eligible, skipped } = selectUncategorised(transactions);
  const found = await predictAll({ txs: eligible, actual, mail, config, since: startDate });

  const changes = [];
  const unclear = [];
  // The final reason of every Amazon transaction, whatever happened to it.
  const amazonReasons = [];
  for (const { tx, text, key, notes, match, reason: predicted } of found.predictions) {
    let reason = predicted;
    let suggestion = null;
    if (key) {
      const target = categoryOf.get(key);
      // A category a write run would create counts as there in a dry run.
      if (target.categoryId || target.status === 'would create') suggestion = target;
      else reason = `target-${target.status}`;
    }
    if (match) amazonReasons.push(reason);
    if (!suggestion && !notes) {
      unclear.push({ tx, text, reason, match });
      continue;
    }
    const set = suggestion !== null && config.allowedTargets.has(suggestion.key);
    changes.push({ tx, text, suggestion, set, notes, reason, match });
  }

  const writtenIds = [];
  if (!dryRun) {
    if (!ledgerPath) throw new Error('write mode needs a ledger path');
    const ledger = await openLedger(ledgerPath);
    try {
      for (const change of changes) {
        const fields = {};
        if (change.set) fields.category = change.suggestion.categoryId;
        if (change.notes !== null) fields.notes = change.notes;
        if (Object.keys(fields).length === 0) continue;
        await actual.updateTransaction(change.tx.id, fields);
        await ledger.append(change.tx.id, Object.keys(fields), now);
        writtenIds.push(change.tx.id);
      }
    } finally {
      await ledger.close();
    }
  }

  const counts = {
    accounts: accounts.length,
    transactions: eligible.length + Object.values(skipped).reduce((a, b) => a + b, 0),
    uncategorised: eligible.length,
    amazon: found.amazon,
    mails: found.mails,
    confirmations: found.confirmations,
    proposed: changes.length,
    proposed_category: changes.filter((c) => c.set).length,
    suggested_only: changes.filter((c) => c.suggestion && !c.set).length,
    proposed_notes: changes.filter((c) => c.notes !== null).length,
    unclear: unclear.length,
    mails_unparsed: found.mails - found.confirmations,
    would_set_outside_lookback: changes.filter((c) => c.set && c.tx.date < lookbackStart).length,
    written: writtenIds.length,
    targets_missing: mapping.filter((m) => m.status === 'missing' || m.status === 'ambiguous').length,
    targets_allowed: config.allowedTargets.size,
    ...Object.fromEntries(Object.entries(skipped).map(([k, v]) => [`skipped_${k}`, v])),
    ...countBy(unclear, (u) => u.reason, 'reason_'),
    ...countBy(amazonReasons, (r) => r, 'amazon_'),
  };
  log.event('summary', counts);
  log.ids(dryRun ? 'proposed' : 'written', dryRun ? changes.map((c) => c.tx.id) : writtenIds);
  log.ids('unclear', unclear.map((u) => u.tx.id));

  return { dryRun, start, end, mapping, released: [...config.allowedTargets], changes, unclear, counts };
}
