#!/usr/bin/env node
// actual-categoriser: categorises uncategorised Actual Budget transactions
// and adds Amazon products from the Fastmail folder "Amazon" to their notes.
//
//   node main.mjs [--write] [--model] [--since <YYYY-MM-DD>] [--config <file>] [--report <file>]
//   node main.mjs --evaluate [--model]
//   node main.mjs --midgard-check
//
// Dry run unless --write is given or CATEGORISER_WRITE is "true" or "1".
// --since reads the transactions of a normal run or the model run from that
// date instead of lookbackDays before today.
// --model alone is the model run (modelrun.mjs): the local model on Midgard
// categorises the transactions the rules can't settle; it needs
// LITELLM_API_KEY and ends successfully, having contacted nothing but
// Midgard's health endpoint, while Midgard is unavailable.
// --evaluate measures the rules against categorised transactions, writes
// nothing and logs counts only (see evaluate.mjs). With --model it measures
// the local model on Midgard against the rules instead.
// --midgard-check asks Midgard's health endpoint only and exits 0 when it
// is available, MIDGARD_UNAVAILABLE_EXIT otherwise. It needs no npm
// package, so the model CronJob runs it before npm ci.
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
import { ledgerPathFor, suggestionLedgerPathFor } from './ledger.mjs';
import { createLogger } from './log.mjs';
import { checkMidgard } from './midgard.mjs';
import { createModelClient } from './model.mjs';
import { modelReportPathFor, modelRun } from './modelrun.mjs';
import { renderReport, writeReport } from './report.mjs';
import { run } from './run.mjs';

// EX_TEMPFAIL: not an error, try again later.
export const MIDGARD_UNAVAILABLE_EXIT = 75;

export function isWriteMode(flag, env) {
  return flag === true || env.CATEGORISER_WRITE === 'true' || env.CATEGORISER_WRITE === '1';
}

// --since: a real calendar date as YYYY-MM-DD, or undefined when not given.
// A normal run and the model run take it, an evaluation doesn't.
export function parseSince(value, { evaluate = false } = {}) {
  if (value === undefined) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new SafeError('--since needs a date as YYYY-MM-DD');
  }
  if (evaluate) throw new SafeError('--since works only for a normal run or the model run, not with --evaluate');
  return value;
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
      model: { type: 'boolean', default: false },
      'midgard-check': { type: 'boolean', default: false },
      config: { type: 'string', default: fileURLToPath(new URL('./categories.json', import.meta.url)) },
      report: { type: 'string' },
      since: { type: 'string' },
    },
  });
  const since = parseSince(values.since, values);
  const env = process.env;
  const dryRun = !isWriteMode(values.write, env);
  if (values.evaluate && !dryRun) throw new SafeError('--evaluate cannot run in write mode');
  const config = await loadConfig(values.config);
  const checkHealth = () => checkMidgard({ url: config.model.healthURL });
  if (values['midgard-check']) {
    const health = await checkHealth();
    if (health.usable) {
      log.event('midgard-available', { state: health.state });
    } else {
      log.event('midgard-unavailable', { state: health.state, reason: health.reason });
      process.exitCode = MIDGARD_UNAVAILABLE_EXIT;
    }
    return;
  }
  const reportPath = values.report ?? env.CATEGORISER_REPORT_PATH ?? config.reportPath;
  if (!reportPath) throw new SafeError('no report path configured');

  // Every mode reads mail for the rules' Amazon match. The model run and the
  // model evaluation read it only once Midgard is available.
  const mail = createJmapClient({ token: env.FASTMAIL_API_TOKEN });
  const open = () =>
    openActual({
      serverURL: config.serverURL,
      password: env.ACTUAL_PASSWORD,
      syncId: env.ACTUAL_SYNC_ID,
      encryptionPassword: env.ACTUAL_ENCRYPTION_PASSWORD,
      dataDir: env.ACTUAL_DATA_DIR ?? join(tmpdir(), 'actual-categoriser'),
      write: !dryRun,
    });
  const client = () =>
    createModelClient({
      model: config.model.name,
      apiKey: env.LITELLM_API_KEY,
      targets: config.targets,
      baseURL: config.model.litellmURL,
      timeoutSeconds: config.model.timeoutSeconds,
    });
  silenceConsole();
  if (values.evaluate) {
    const model = values.model ? { checkHealth, client: client() } : undefined;
    await evaluate({ openActual: open, mail, config, ledgerPath: ledgerPathFor(reportPath), log, model });
    return;
  }
  if (values.model) {
    await modelRun({
      checkHealth,
      client: client(),
      openActual: open,
      mail,
      config,
      dryRun,
      ledgerPath: ledgerPathFor(reportPath),
      suggestionLedgerPath: suggestionLedgerPathFor(reportPath),
      modelReportPath: modelReportPathFor(reportPath),
      log,
      since,
    });
    return;
  }
  const actual = await open();
  try {
    const result = await run({ actual, mail, config, dryRun, ledgerPath: ledgerPathFor(reportPath), log, since });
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
