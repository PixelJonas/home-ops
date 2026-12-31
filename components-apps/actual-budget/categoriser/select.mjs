// Picks the transactions the program may touch: those without a category.
// Transfers, split parents, starting balances and deleted rows are skipped;
// a transaction with a category is never changed, notes included.
//
// Actual returns split children inside their parent's `subtransactions`;
// they are flattened here and judged on their own.
export function selectUncategorised(transactions) {
  const eligible = [];
  const skipped = { categorised: 0, transfer: 0, split_parent: 0, starting_balance: 0, deleted: 0 };
  const visit = (tx) => {
    if (tx.tombstone) skipped.deleted += 1;
    else if (tx.is_parent || (tx.subtransactions?.length ?? 0) > 0) skipped.split_parent += 1;
    else if (tx.transfer_id) skipped.transfer += 1;
    else if (tx.starting_balance_flag) skipped.starting_balance += 1;
    else if (tx.category) skipped.categorised += 1;
    else eligible.push(tx);
    for (const child of tx.subtransactions ?? []) visit(child);
  };
  for (const tx of transactions) visit(tx);
  return { eligible, skipped };
}
