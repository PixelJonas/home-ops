import { mkdir, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

// The ledger lists every transaction a write run changed, so a later
// evaluation can tell categories the program set from categories set by hand.
// One JSON line per change: transaction ID, which fields changed and the run
// time. No payee, text, amount or category name goes in.

export const LEDGER_FILE = 'written-ids.jsonl';

export function ledgerPathFor(reportPath) {
  return join(dirname(reportPath), LEDGER_FILE);
}

// Opens the ledger for appending. The mode given to open applies only to a
// new file, so an existing ledger is set to 0600 as well.
export async function openLedger(path) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'a', 0o600);
  try {
    await file.chmod(0o600);
  } catch (err) {
    await file.close();
    throw err;
  }
  return {
    async append(id, changed, runAt) {
      await file.write(`${JSON.stringify({ id, changed, run_at: runAt.toISOString() })}\n`);
    },
    close: () => file.close(),
  };
}
