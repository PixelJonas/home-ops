import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SafeError } from './errors.mjs';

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

// The IDs of every transaction a write run changed. No ledger yet (no write
// run so far) gives an empty set. An unreadable line stops the evaluation:
// a lost ID would count the program's own write as set by hand.
export async function readLedgerIds(path) {
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return new Set();
    throw new SafeError('cannot read the ledger');
  }
  const ids = new Set();
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      throw new SafeError('the ledger has a line that is not valid JSON');
    }
    if (typeof record?.id !== 'string') throw new SafeError('the ledger has a line without an id');
    ids.add(record.id);
  }
  return ids;
}
