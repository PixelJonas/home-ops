// Picks transactions by category. Transfers, split parents, starting balances
// and deleted rows are always skipped.
//
// Actual returns split children inside their parent's `subtransactions`;
// they are flattened here and judged on their own.
function classify(transactions, judge) {
  const picked = [];
  const skipped = { transfer: 0, split_parent: 0, starting_balance: 0, deleted: 0 };
  const skip = (kind) => {
    skipped[kind] = (skipped[kind] ?? 0) + 1;
  };
  const visit = (tx) => {
    if (tx.tombstone) skip('deleted');
    else if (tx.is_parent || (tx.subtransactions?.length ?? 0) > 0) skip('split_parent');
    else if (tx.transfer_id) skip('transfer');
    else if (tx.starting_balance_flag) skip('starting_balance');
    else {
      const kind = judge(tx);
      if (kind) skip(kind);
      else picked.push(tx);
    }
    for (const child of tx.subtransactions ?? []) visit(child);
  };
  for (const tx of transactions) visit(tx);
  return { picked, skipped };
}

// The transactions the program may touch: those without a category. A
// transaction with a category is never changed, notes included.
export function selectUncategorised(transactions) {
  const { picked, skipped } = classify(transactions, (tx) => (tx.category ? 'categorised' : null));
  return { eligible: picked, skipped: { categorised: 0, ...skipped } };
}

// The transactions the evaluation scores: those with a category that was not
// set by this program (`writtenIds` holds the IDs from the write ledger).
export function selectCategorised(transactions, writtenIds) {
  const { picked, skipped } = classify(transactions, (tx) => {
    if (!tx.category) return 'uncategorised';
    if (writtenIds.has(tx.id)) return 'ledger';
    return null;
  });
  return { evaluated: picked, skipped: { uncategorised: 0, ledger: 0, ...skipped } };
}
