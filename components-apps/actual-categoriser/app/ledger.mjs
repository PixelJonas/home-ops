import { mkdir, open, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { SafeError } from './errors.mjs';

// The ledger lists every transaction a write run changed, so a later
// evaluation can tell categories the program set from categories set by hand.
// One JSON line per change: transaction ID, which fields changed and the run
// time. No payee, text, amount or category name goes in.

export const LEDGER_FILE = 'written-ids.jsonl';
// The model run's suggestion ledger: the IDs the model answered without
// setting a category (a suggestion or `none`), so they are not asked again.
// ID and run time only.
export const SUGGESTION_LEDGER_FILE = 'model-suggested-ids.jsonl';

export function ledgerPathFor(reportPath) {
  return join(dirname(reportPath), LEDGER_FILE);
}

export function suggestionLedgerPathFor(reportPath) {
  return join(dirname(reportPath), SUGGESTION_LEDGER_FILE);
}

// Opens a file for appending. The mode given to open applies only to a new
// file, so an existing file is set to 0600 as well.
export async function openAppendOnly(path) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'a', 0o600);
  try {
    await file.chmod(0o600);
  } catch (err) {
    await file.close();
    throw err;
  }
  return file;
}

// Opens the ledger for appending. `source` is set only for a category the
// model set (`model`); lines without it come from the rules.
export async function openLedger(path) {
  const file = await openAppendOnly(path);
  return {
    async append(id, changed, runAt, source) {
      const record = { id, changed, run_at: runAt.toISOString(), ...(source ? { source } : {}) };
      await file.write(`${JSON.stringify(record)}\n`);
    },
    close: () => file.close(),
  };
}

// Opens the suggestion ledger for appending: one line per answered ID.
export async function openSuggestionLedger(path) {
  const file = await openAppendOnly(path);
  return {
    async append(id, runAt) {
      await file.write(`${JSON.stringify({ id, run_at: runAt.toISOString() })}\n`);
    },
    close: () => file.close(),
  };
}

// The IDs in a ledger: every transaction a write run changed, or every ID
// the model answered (suggestion ledger). No file yet gives an empty set. An
// unreadable line stops the run: a lost ID would count the program's own
// write as set by hand, or ask the model again.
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
