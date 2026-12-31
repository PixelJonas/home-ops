#!/usr/bin/env node
// actual-categoriser: categorises uncategorised Actual Budget transactions
// and adds Amazon products from the Fastmail folder "Amazon" to their notes.
//
//   node main.mjs [--write | --evaluate] [--config <file>] [--report <file>]
//
// Dry run unless --write is given or CATEGORISER_WRITE is "true" or "1".
// --evaluate measures the rules against categorised transactions, writes
// nothing and logs counts only (see evaluate.mjs).
// Environment: ACTUAL_PASSWORD, ACTUAL_SYNC_ID, ACTUAL_ENCRYPTION_PASSWORD
// (optional), FASTMAIL_API_TOKEN, CATEGORISER_REPORT_PATH (overrides the
// config), ACTUAL_DATA_DIR (local budget cache, default under the temp dir).
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openActual } from './actual.mjs';
import { loadConfig } from './config.mjs';
import { SafeError } from './errors.mjs';
import { evaluate } from './evaluate.mjs';
import { createJmapClient } from './jmap.mjs';
import { ledgerPathFor } from './ledger.mjs';
import { createLogger } from './log.mjs';
import { renderReport, writeReport } from './report.mjs';
import { run } from './run.mjs';

export function isWriteMode(flag, env) {
  return flag === true || env.CATEGORISER_WRITE === 'true' || env.CATEGORISER_WRITE === '1';
}

// The Actual API and other libraries log through console; their messages may
// hold budget content, so they are dropped. Only log.mjs writes to stdout.
function silenceConsole() {
  for (const level of ['log', 'info', 'warn', 'error', 'debug', 'trace']) console[level] = () => {};
}

async function main() {
  const log = createLogger();
  const { values } = parseArgs({
    options: {
      write: { type: 'boolean', default: false },
      evaluate: { type: 'boolean', default: false },
      config: { type: 'string', default: fileURLToPath(new URL('./categories.json', import.meta.url)) },
      report: { type: 'string' },
    },
  });
  const env = process.env;
  const dryRun = !isWriteMode(values.write, env);
  if (values.evaluate && !dryRun) throw new SafeError('--evaluate cannot run in write mode');
  const config = await loadConfig(values.config);
  const reportPath = values.report ?? env.CATEGORISER_REPORT_PATH ?? config.reportPath;
  if (!reportPath) throw new SafeError('no report path configured');

  const mail = createJmapClient({ token: env.FASTMAIL_API_TOKEN });
  silenceConsole();
  const actual = await openActual({
    serverURL: config.serverURL,
    password: env.ACTUAL_PASSWORD,
    syncId: env.ACTUAL_SYNC_ID,
    encryptionPassword: env.ACTUAL_ENCRYPTION_PASSWORD,
    dataDir: env.ACTUAL_DATA_DIR ?? join(tmpdir(), 'actual-categoriser'),
    write: !dryRun,
  });
  try {
    if (values.evaluate) {
      await evaluate({ actual, mail, config, ledgerPath: ledgerPathFor(reportPath), log });
      return;
    }
    const result = await run({ actual, mail, config, dryRun, ledgerPath: ledgerPathFor(reportPath), log });
    await writeReport(reportPath, renderReport(result));
    log.event('report-written');
  } finally {
    await actual.close();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    // Our own messages hold no content; anything else is logged by name only.
    const detail = err instanceof SafeError ? err.message : err?.name ?? 'Error';
    process.stdout.write(`actual-categoriser failed: ${detail}\n`);
    process.exit(1);
  });
}
