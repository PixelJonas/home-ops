import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';

// The full report holds booking content, so it goes to a file only (mode
// 0600), never to stdout or stderr.

function cell(value) {
  return String(value ?? '')
    .replace(/\s+/gu, ' ')
    .replace(/\|/gu, '\\|')
    .trim();
}

function euros(cents) {
  return (cents / 100).toFixed(2);
}

export function renderReport(result, generatedAt = new Date()) {
  const out = [];
  out.push('# actual-categoriser report', '');
  out.push(`- Generated: ${generatedAt.toISOString()}`);
  out.push(`- Mode: ${result.dryRun ? 'dry run, nothing was written to Actual' : 'write'}`);
  out.push(`- Booking dates: ${result.start} to ${result.end}`);
  for (const [k, v] of Object.entries(result.counts)) out.push(`- ${k}: ${v}`);

  out.push('', '## Categories', '', '| Target | Actual category | Status |', '| --- | --- | --- |');
  for (const m of result.mapping) out.push(`| ${cell(m.key)} | ${cell(m.actualName)} | ${m.status} |`);

  out.push('', result.dryRun ? '## Proposed changes' : '## Written changes', '');
  out.push('| ID | Date | Amount | Booking text | Category | Notes after | Reason |');
  out.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const c of result.changes) {
    out.push(
      `| ${c.tx.id} | ${c.tx.date} | ${euros(c.tx.amount)} | ${cell(c.text)} | ${cell(c.category?.actualName ?? '(none)')} | ${cell(c.notes ?? '(unchanged)')} | ${cell(c.match ? `${c.match.via} ${c.match.orderNumber ?? ''}; ${c.reason}` : c.reason)} |`,
    );
  }

  out.push('', '## Unclear, left uncategorised', '');
  out.push('| ID | Date | Amount | Booking text | Reason |', '| --- | --- | --- | --- | --- |');
  for (const u of result.unclear) {
    out.push(`| ${u.tx.id} | ${u.tx.date} | ${euros(u.tx.amount)} | ${cell(u.text)} | ${cell(u.reason)} |`);
  }
  out.push('');
  return out.join('\n');
}

// The mode given to open applies only to a new file, so an existing report
// is truncated and set to 0600 before the new text goes in.
export async function writeReport(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'w', 0o600);
  try {
    await file.chmod(0o600);
    await file.writeFile(text);
  } finally {
    await file.close();
  }
}
