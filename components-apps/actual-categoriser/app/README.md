# actual-categoriser

Gives uncategorised Actual Budget transactions a category and writes the
products of matched Amazon orders into their notes. It runs as a dry run
unless write mode is switched on. It runs daily on altus as the CronJob in
`../cronjob.yaml`; operating it is described in
`docs/runbooks/actual-categoriser.md`.

## What it does

1. Reads the transactions of the last `lookbackDays` from every open,
   on-budget account through `@actual-app/api` (pinned in `package.json` and
   `package-lock.json`).
2. Keeps only transactions without a category. Transfers, split parents,
   starting balances and transactions with a category are never changed,
   notes included.
3. Non-Amazon transactions: the `bookingRules` in `categories.json` are
   matched against payee, the bank's raw payee and the notes. Exactly one
   matching target gives the category; none or several leave the transaction
   uncategorised and list it.
4. Amazon transactions (`amazonPattern`): the program reads the Fastmail
   mailbox named `mail.mailbox` ("Amazon") over JMAP, read only, and parses
   order and shipping confirmations. An order number like `302-1234567-1234567`
   in the booking text matches that order. Without one, the charged amount
   must equal one shipment or order dated `daysBefore` to `daysAfter` days
   around the booking. No or several candidates: unclear, left uncategorised
   and listed.
5. A matched order's products go into the notes, appended after the existing
   text and only when not already there. The category comes from the
   `itemRules`; mixed orders take the category with the largest share of the
   amount, and no fitting item leaves the category empty. A charge with an
   order number whose amount equals neither a shipment nor the order total is
   part of the order with unknown items: its notes get all the order's
   products, but it gets a category only when every item of the order maps to
   the same one. Otherwise the report lists it as "order matched, items of
   this charge unknown".
6. Writes the full report (category mapping, every proposed change, the
   unclear list) as Markdown to the report path, mode 0600. Logs on stdout
   hold counts and transaction IDs only.
7. In write mode only: appends one line per changed transaction to
   `written-ids.jsonl` in the report's directory (`/report/written-ids.jsonl`
   on altus), mode 0600, right after the transaction's update. Each line holds
   the transaction ID, the changed fields (`["category"]`, `["notes"]` or
   both) and the run time, e.g.
   `{"id":"…","changed":["category","notes"],"run_at":"2026-12-01T05:00:00.000Z"}`.
   No payee, text, amount or category name. The file is never truncated; a
   dry run neither creates nor changes it. It lets a later evaluation tell
   categories the program set from categories set by hand.

The program never creates a category. A target whose `actualName` does not
exist in Actual is marked `missing` in the report and its transactions stay
uncategorised. No mail or booking content goes anywhere other than Actual,
Fastmail and the report file.

In the rules, `\b` counts letters such as ä, ö, ü, ß and é as word
characters (plain JavaScript counts only ASCII), so `\bcaf[eé]\b` matches
"Café".

## Targets

`categories.json` names at most 12 targets (the program refuses more):
groceries, dining, household, electronics, clothing, health, transport,
leisure and kids. Each `actualName` must equal an existing Actual category;
check the first dry-run report's category table and adjust the names there.

## Running

```sh
npm ci
ACTUAL_PASSWORD=... ACTUAL_SYNC_ID=... FASTMAIL_API_TOKEN=... \
  node main.mjs --report ./report.md            # dry run
node main.mjs --write                           # or CATEGORISER_WRITE=true
```

| Variable | Purpose |
| --- | --- |
| `ACTUAL_PASSWORD` | Actual server password |
| `ACTUAL_SYNC_ID` | Sync ID of the budget file |
| `ACTUAL_ENCRYPTION_PASSWORD` | Optional, only for an end-to-end encrypted budget |
| `FASTMAIL_API_TOKEN` | Fastmail API token, read-only Mail scope |
| `CATEGORISER_WRITE` | `true` or `1` switches write mode on |
| `CATEGORISER_REPORT_PATH` | Report file, overrides `report.path` |
| `ACTUAL_DATA_DIR` | Local budget cache, defaults to a temp directory |

The Actual server URL is `actual.serverURL` in `categories.json`.

## Tests

```sh
node --test tests/*.test.mjs
```

The tests use synthetic fixtures only and need no installed dependencies.
The mail parser follows the usual layout of a confirmation (item line with
a price, labelled total line); real Amazon mail may need its patterns tuned
after the first dry run.
