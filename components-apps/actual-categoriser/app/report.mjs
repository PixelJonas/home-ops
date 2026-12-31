import { mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import { PARTIAL_UNKNOWN } from './categorise.mjs';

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

const PROPOSAL_HEAD = ['| ID | Date | Amount | Booking text | Notes after | Matched by |', '| --- | --- | --- | --- | --- | --- |'];

function matchedBy(c) {
  return cell(c.match ? `${c.match.via} ${c.match.orderNumber ?? ''}; ${c.reason}` : c.reason);
}

function proposalRow(c) {
  return `| ${c.tx.id} | ${c.tx.date} | ${euros(c.tx.amount)} | ${cell(c.text)} | ${cell(c.notes ?? '(unchanged)')} | ${matchedBy(c)} |`;
}

function countBy(list, keyOf) {
  const counts = new Map();
  for (const item of list) counts.set(keyOf(item), (counts.get(keyOf(item)) ?? 0) + 1);
  return counts;
}

// The report groups the proposed categories by target, so Jonas can judge a
// category at a glance and name the ones he releases (allowedTargets in
// categories.json). Order: summary, one section per category with
// proposals, the Amazon matches without a category, the unclear
// transactions, the categories not released, the run counts.
export function renderReport(result, generatedAt = new Date()) {
  const released = new Set(result.released);
  const suggested = result.changes.filter((c) => c.suggestion);
  const byTarget = countBy(suggested, (c) => c.suggestion.key);
  // Amazon orders that matched but gave no category, with or without new notes.
  const orderOnly = [...result.changes.filter((c) => !c.suggestion), ...result.unclear.filter((u) => u.match?.status === 'matched')];
  const unclear = result.unclear.filter((u) => u.match?.status !== 'matched');
  const releasedLabel = result.dryRun ? 'released, would set' : 'released, set';

  const out = [];
  out.push('# actual-categoriser report', '');
  out.push(`- Generated: ${generatedAt.toISOString()}`);
  out.push(`- Mode: ${result.dryRun ? 'dry run, nothing was written to Actual' : 'write'}`);
  out.push(`- Booking dates: ${result.start} to ${result.end}`);

  out.push('', '## Summary', '');
  out.push('| Category | Target | In Actual | Released | Proposals |', '| --- | --- | --- | --- | --- |');
  for (const m of result.mapping) {
    out.push(`| ${cell(m.actualName)} | ${cell(m.key)} | ${m.status} | ${released.has(m.key) ? 'yes' : 'no'} | ${byTarget.get(m.key) ?? 0} |`);
  }
  out.push('');
  out.push(`- Proposals with a category: ${suggested.length}`);
  out.push(`- Amazon order matched, no category: ${orderOnly.length}`);
  out.push(`- Unclear, left uncategorised: ${unclear.length}`);
  out.push(`- Categories not released: ${result.mapping.filter((m) => !released.has(m.key)).length}`);

  for (const m of result.mapping) {
    const group = suggested.filter((c) => c.suggestion.key === m.key);
    if (group.length === 0) continue;
    const state = released.has(m.key) ? releasedLabel : 'not released, suggestion only';
    const noun = group.length === 1 ? 'proposal' : 'proposals';
    out.push('', `## ${cell(m.actualName)} (${m.key}): ${group.length} ${noun}, ${state}`, '', ...PROPOSAL_HEAD);
    for (const c of group) out.push(proposalRow(c));
  }

  out.push('', `## Amazon order matched, no category: ${orderOnly.length}`, '');
  out.push(`"${PARTIAL_UNKNOWN}" means the order is known but not which of its items this charge paid for.`, '');
  out.push(...PROPOSAL_HEAD);
  for (const c of orderOnly) out.push(proposalRow(c));

  out.push('', `## Unclear, left uncategorised: ${unclear.length}`, '');
  out.push('| Reason | Count |', '| --- | --- |');
  for (const [reason, n] of countBy(unclear, (u) => u.reason)) out.push(`| ${cell(reason)} | ${n} |`);
  out.push('', '| ID | Date | Amount | Booking text | Reason |', '| --- | --- | --- | --- | --- |');
  for (const u of unclear) {
    out.push(`| ${u.tx.id} | ${u.tx.date} | ${euros(u.tx.amount)} | ${cell(u.text)} | ${cell(u.reason)} |`);
  }

  // The proposals of these categories are listed in their sections above.
  out.push('', '## Categories not released', '');
  out.push('Their proposals stay suggestions. Jonas releases a category by naming it; a PR then adds its target key to `allowedTargets` in `categories.json`.', '');
  out.push('| Category | Target | Suggestions |', '| --- | --- | --- |');
  for (const m of result.mapping) {
    if (!released.has(m.key)) out.push(`| ${cell(m.actualName)} | ${cell(m.key)} | ${byTarget.get(m.key) ?? 0} |`);
  }

  out.push('', '## Run counts', '');
  for (const [k, v] of Object.entries(result.counts)) out.push(`- ${k}: ${v}`);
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
