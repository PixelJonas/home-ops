# actual-categoriser

Gives uncategorised Actual Budget transactions a category and writes the
products of matched Amazon orders into their notes. It runs as a dry run
unless write mode is switched on. It runs daily on altus as the CronJob in
`../cronjob.yaml`; the evaluation runs as the suspended CronJob in
`../cronjob-evaluate.yaml`; the model run (see "Model run") every 15
minutes during the day as `../cronjob-model.yaml`; operating it is described
in `docs/runbooks/actual-categoriser.md`.

## What it does

1. Reads the transactions of the last `lookbackDays` from every open,
   on-budget account through `@actual-app/api` (pinned in `package.json` and
   `package-lock.json`). `--since <YYYY-MM-DD>` reads them from that date
   instead, for example to count why older transactions stay uncategorised.
   Mail is then read from `mail.lookbackDays` before that date. `--since`
   works for a normal run and the model run (see "Model run"), not with
   `--evaluate`, and a value that is not a calendar date as `YYYY-MM-DD`
   stops the program before it reads Actual.
2. Keeps only transactions without a category. Transfers, split parents,
   starting balances and transactions with a category are never changed,
   notes included.
3. Incoming money (a positive amount) gets the income target (`income`),
   unless the booking is Amazon (`amazonPattern`): an Amazon refund stays
   uncategorised with the reason `incoming`. No other target takes incoming
   money, and outgoing money never gets `income`.
4. Outgoing non-Amazon transactions: the `bookingRules` in
   `categories.json` are matched against payee, the bank's raw payee and the
   notes. Exactly one matching target gives the suggested category; none or
   several leave the transaction uncategorised and list it.
5. Outgoing Amazon transactions (`amazonPattern`): the program reads the Fastmail
   mailbox named `mail.mailbox` ("Amazon") over JMAP, read only, and parses
   order and shipping confirmations. An order number like `302-1234567-1234567`
   in the booking text matches that order. Without one, the charged amount
   must equal one shipment or order dated `daysBefore` to `daysAfter` days
   around the booking. No or several candidates: unclear, left uncategorised
   and listed.
6. A matched order's products go into the notes, appended after the existing
   text and only when not already there. The category comes from the
   `itemRules`; mixed orders take the category with the largest share of the
   amount, and no fitting item leaves the category empty. A charge with an
   order number whose amount equals neither a shipment nor the order total is
   part of the order with unknown items: its notes get all the order's
   products, and it gets the order's main category: the target with the
   largest share of the whole order, when that share is more than half of the
   order. The share is by item amount when every item has one, otherwise by
   item count; items that match no item rule count towards the total without
   a target. An order whose items all map to one target gives that target
   ("order matched, all items one category"), a main category gives "order
   matched, main category of the order". A tie or a largest share of half or
   less leaves the category empty, and the report lists the charge as "order
   matched, items of this charge unknown".
7. Writes the full report as Markdown to the report path, mode 0600 (see
   "Report" below). Logs on stdout hold counts and transaction IDs only.
   Besides the run counts, the `summary` line holds:
   - `reason_<reason>=n` per reason of the unclear transactions, Amazon or
     not; they add up to `unclear`. Reasons: `incoming`, `no_rule`,
     `several_rules`, `target_missing`, `target_ambiguous`,
     `several_order_numbers`, `order_not_in_mail`, `no_order_number`,
     `no_candidate`, `several_candidates`, `no_item_rule`, `item_tie` and
     `partial_unknown` ("order matched, items of this charge unknown");
   - `amazon_<reason>=n`, the same split for every Amazon transaction; they
     add up to `amazon`, the outgoing Amazon transactions. Amazon
     transactions that got a category or notes
     count too: `items` (category from the charge's items), `whole_order`
     (every item of the order maps to one category), `order_main` (the
     order's main category, for a charge whose own items are unknown), or
     the reason they got notes but no category;
   - `mails_unparsed=n`: mails in the folder that are no order or shipping
     confirmation with an order number;
   - `would_set_outside_lookback=n`: transactions that get a category in
     this run and are older than `lookbackDays` before today, which the
     daily run never reads.
   A reason appears only when it counts at least one transaction.
8. In write mode only: appends one line per changed transaction to
   `written-ids.jsonl` in the report's directory (`/report/written-ids.jsonl`
   on altus), mode 0600, right after the transaction's update. Each line holds
   the transaction ID, the changed fields (`["category"]`, `["notes"]` or
   both) and the run time, e.g.
   `{"id":"…","changed":["category","notes"],"run_at":"2026-12-01T05:00:00.000Z"}`.
   No payee, text, amount or category name. A category the model run set
   adds `"source":"model"`. The file is never truncated; a dry run neither
   creates nor changes it. It lets a later evaluation tell categories the
   program set from categories set by hand.

Before it sets anything, a write run creates the Actual category of each
target with `"create": true` whose category is missing (see "Targets").

## Report

The report is built for Jonas to judge each category quickly. In order:

1. Summary: one row per target with its Actual category, whether that
   category exists, whether it is released and the number of proposals,
   then the totals of the lists below.
2. One section per category with proposals, headed by the category name,
   the number of proposals and its state: "released, would set" (dry run),
   "released, set" (write mode) or "not released, suggestion only". Each row
   is one transaction with date, amount, booking text, the notes after the
   run and how it matched.
3. Amazon order matched, no category: the order is known, but its items give
   no category, for example "order matched, items of this charge unknown".
   The notes still get the products.
4. Unclear, left uncategorised: a count per reason, then the transactions.
5. Categories not released, with their number of suggestions.
6. The run counts.

## Releasing a category

Jonas releases categories, nothing else does. He reads a dry-run report and
names the categories he releases. For the seven targets of money that is not
spending (`income`, `loans`, `savings`, `cash`, `taxes`, `travel`, `other`)
the release is his sentence in jonas/home-ops#2115: "A few coarse categories
may be added for what is not spending (income, loans, savings, other)". A PR then adds their target keys to
`allowedTargets` in `categories.json`; only keys in that list get a category
in write mode. Removing a key in a later PR stops new categories for it.

With an empty `allowedTargets`, write mode sets no category: it writes notes
only and the report lists every category as not released. A key that is not
a target stops the program. The evaluation below releases nothing.

The model run has its own list, `modelAllowedTargets`: it sets a category
only for a key in both lists. Jonas released 18 keys there, every target but
`income` (jonas/home-ops#2115, Wong's comment 27878; see "Model run").

The program creates a category only for a target with `"create": true`
(see "Targets"). Any other target whose `actualName` does not exist in
Actual is marked `missing` in the report and its transactions stay
uncategorised. No mail or booking content goes anywhere other than Actual,
Fastmail and the report file.

In the rules, `\b` counts letters such as ä, ö, ü, ß and é as word
characters (plain JavaScript counts only ASCII), so `\bcaf[eé]\b` matches
"Café".

## Targets

`categories.json` names at most 20 targets (the program refuses more).
It holds 19. Twelve are spending, in the Actual group "Ausgaben": groceries
(Lebensmittel), dining (Restaurants), household (Haushalt), electronics
(Elektronik), clothing (Kleidung), health (Gesundheit), transport
(Mobilität), leisure (Freizeit), kids (Kinder), housing (Wohnen), insurance
(Versicherungen) and subscriptions (Abos & Telefon). Each of their
`actualName`s must equal an existing Actual category; check the first
dry-run report's summary (column "In Actual") and adjust the names there.

Seven are for money that is not spending, and carry `"create": true`:

| Key | Actual category | Actual group | Booking rules |
| --- | --- | --- | --- |
| income | Einnahmen | the first income group | none, every incoming non-Amazon booking |
| loans | Kredite | Finanzen | loan instalments: darlehen, tilgung, ratenkredit |
| savings | Sparen | Finanzen | savings plans, overnight and fixed-term deposits, brokers, building societies |
| cash | Bargeld | Finanzen | cash withdrawals: bargeld, geldautomat, GAA |
| taxes | Steuern & Abgaben | Ausgaben | tax office and public treasuries |
| travel | Reisen | Ausgaben | airlines, tour operators, holiday homes, hotels, Airbnb, Booking.com |
| other | Sonstiges | Ausgaben | none: for the model and for categories set by hand |

A target with `"income": true` maps only to an Actual income category and
takes no rules and no group; at most one target has it. Every other target
maps only to a category that is not income. A target with `"create": true`
names its group in `"group"` (not for income). When its category is
missing, a write run creates it: in the group of that name, creating the
group as well when it is missing, and the income target's category in the
first income group. Each creation is logged as
`created-category key=<key>` (and `created-group key=<key>` for a new group),
by key only, never by name. A dry run creates nothing and marks the category
`would create` in the report; its proposals show as they would be set.

Booking rules use general German banking terms and well-known companies,
never payee names from the budget, the report or the logs. No rule of one
target matches a booking another target's rule matches. So `taxes` names
the Bundeskasse but no city or district treasury, which also collects
water, parking and pool fees. Its Finanzamt and Bundeskasse rules skip a
booking that names Kfz-Steuer or Grundsteuer: Kfz-Steuer stays `transport`
and Grundsteuer stays `housing`. `savings`
names building societies by company and has no generic "Bauspar" rule,
because insurers run building societies too.

Short payees such as `\bdm\b` are written as whole words, so "dm" matches
the drugstore but not "Admiral".

## Evaluation

`node main.mjs --evaluate` measures the rules against the categories already
in Actual. It writes nothing: no change to Actual, no report, no ledger
entry. It cannot be combined with write mode. It releases no category, and
it needs categories set by hand to compare with: without them every target
has zero hits. Incoming money is predicted `income` as in a normal run, so
an incoming transaction in an income category other than the `income`
target's counts as out of scope assigned.

1. Selects transactions **with** a category from the last 365 days of every
   open, on-budget account. Transfers, split parents, starting balances,
   deleted rows and every ID in `written-ids.jsonl` (categories the program
   set itself) are left out. An unreadable ledger line stops the run.
2. Maps each category to a target key through `actualName`. A category of no
   target is out of scope; the right answer there is no prediction.
3. Predicts with the same rule path as a normal run, Amazon mail match
   included.
4. Logs counts only, through the logger:
   - `evaluate-summary`: selection counts, `out_of_scope`,
     `out_of_scope_abstain`, `out_of_scope_assigned` and
     `out_of_scope_threshold`.
   - `evaluate-confusion`: `pred_<key>_true_<key>=n` for every predicted
     target, with `out_of_scope` as the true key outside the targets.
   - last, one `evaluate-target` line per target: `hit` (predicted and true
     T), `wrong` (predicted T, true something else, out of scope included),
     `abstain` (true T, no prediction), `predictions` (`hit + wrong`) and
     `threshold=met` or `threshold=not_met`.

The threshold is a reference for reading the counts and changes nothing: a
target meets it with at least 30 predictions and a precision
`hit / (hit + wrong)` of at least 95 %, and only while at most 2 % of the
out-of-scope transactions got a target (`out_of_scope_threshold=met`). A
target whose Actual category is missing has no true transactions, so every
prediction of it counts as wrong.

On altus the suspended CronJob `actual-categoriser-evaluate` runs it; see
`docs/runbooks/actual-categoriser.md`.

## Model evaluation

`node main.mjs --evaluate --model` measures how often the local model on
Midgard agrees with the rules. Jonas set no categories by hand, so the
rules are the only thing to compare with, and the rules can be wrong too.
The result is an indication and releases nothing. It writes nothing to
Actual, the ledgers or the report. `--model` without `--evaluate` is the
model run below.

1. Asks Midgard's health endpoint first (`midgard.mjs`), by the rules of
   ingestbuddy's ADR-0005 (`docs/adr/0005-midgard-aware-ocr-queue.md` in
   jonas/ingestbuddy, "Decision" point 1 and "Healthz shape"): `GET
   /healthz`, 3 s timeout. Only the states `idle` and `ready` are available.
   `busy` or HTTP 503 is `busy_gaming` (a game holds the GPU), `loading` is
   not ready yet, and no answer or an answer not understood is
   `unavailable`. Unless Midgard is available the run logs
   `midgard-unavailable state=<state> reason=<reason>` and ends with an
   error, before it reads Actual or mail and before any model request.
2. Selects the transactions of the last 365 days that the rules give a
   category, Amazon mail match included, whether or not the transaction has
   a category in Actual. Transfers, split parents, starting balances,
   deleted rows and incoming money are left out. Per rules category it
   takes the newest 50, so that a run fits into the time Midgard is on.
3. Asks the model about each of them, one after the other, category by
   category in the order of the targets. Before each request it asks
   Midgard's health endpoint again. Once Midgard is unavailable it sends no
   further request, logs `midgard-lost state=<state> reason=<reason>
   asked=<n>` and goes on to log the counts collected so far.
4. Compares each answer with the rules' category: `agree` (the same key),
   `other` (another key), `none`, or `model_error` (any other answer, an
   HTTP error, a timeout, a network error, a body that is not the expected
   JSON or a response naming another model).

The log holds counts only:

- `evaluate-model-summary`: the selection counts (`transactions`,
  `skipped_<reason>`, `amazon`, `mails`, `confirmations`,
  `rules_categorised`), `selected`, `asked`, one `model_error_<kind>` count
  per kind (`http_error`, `timeout`, `network`, `unparsable`,
  `model_mismatch`, `invalid_answer`) and `midgard=available` or
  `midgard=lost`;
- one `evaluate-model-target` line per rules category: `selected`, `agree`,
  `other`, `none`, `model_error`, `not_asked` (left after Midgard went
  away) and `chose_<key>=n` for each category the model chose instead.

There is no threshold. Jonas released the model for 18 categories on the
measurement in #2082; `modelAllowedTargets` lists them (see "Model run").

The model client (`model.mjs`) talks to LiteLLM in the cluster
(OpenAI-compatible `/v1/chat/completions`, key from `LITELLM_API_KEY`). No
transaction content may reach a cloud model, so the client:

- accepts only `midgard-qwen3.6-27b` and `midgard-qwen3.6-35b-a3b` and stops
  on any other name, `ocr-escalation-local` included, before a request;
- sends `disable_fallbacks: true` with every request;
- treats a response whose `model` field is not the requested name as an
  error.

The prompt holds the payee, the bank's raw payee and the notes, and the
target keys with their Actual names, all 19, nothing else. No amount and no
account goes to the model, and every IBAN in payee, bank payee and notes is
removed first, written together or in groups of four. The model run and
the model evaluation use the same prompt. Prompts and
answers are never logged. The settings are `model` in `categories.json`:
`name` (default `midgard-qwen3.6-27b`), `litellmURL`, `healthURL` and
`timeoutSeconds` per request (default 60).

On altus the suspended CronJob `actual-categoriser-evaluate-model` runs it;
see `docs/runbooks/actual-categoriser.md`.

## Model run

`node main.mjs --model` lets the local model on Midgard categorise the
transactions the rules can't settle. On altus the CronJob
`actual-categoriser-model` runs it in write mode every 15 minutes from 06:00
to 23:45 Europe/Berlin, with `--since 2026-01-01`, so it asks about every
waiting transaction of 2026 onwards. The suggestion ledger keeps a
transaction from being asked twice under the same released set, so the wider
window costs one model request per transaction, once per change to
`modelAllowedTargets`. Midgard is switched on by hand; nothing here
wakes it.

1. Asks Midgard's health endpoint first, by the rules of "Model evaluation"
   point 1. Unavailable: it logs `midgard-unavailable state=<state>
   reason=<reason>` and ends successfully, having contacted nothing else:
   no Actual, no Fastmail, no model request. `node main.mjs
   --midgard-check` does only this check and exits 0 when Midgard is
   available and 75 when not; it needs no npm package, so the CronJob runs
   it before `npm ci` and skips the install while Midgard is unavailable.
2. Selects the waiting transactions: uncategorised in the last
   `lookbackDays`, or from the `--since` date when it is given (same
   selection as a normal run), not incoming money,
   not in the suggestion ledger under the current released set (point 3),
   and given no category by the rule path,
   Amazon mail match included. A rule that names a target counts as a
   category even when that target is not released or missing in Actual.
   Mail is read only when an Amazon transaction is among them.
3. Asks the model once per waiting transaction, one after the other, with
   the client and prompt of "Model evaluation". Each answer is acted on at
   once:
   - a target key listed in both `allowedTargets` and `modelAllowedTargets`
     (`categories.json`) whose Actual category exists: write mode syncs the
     budget, checks that the transaction still has no category, sets it and
     appends a ledger line with `"source":"model"` (the rule evaluation leaves
     every ledger ID out). A transaction that got a category by hand in the
     meantime keeps it (`kept_by_hand`);
   - any other answer, `none` and `income` included, is a suggestion: the
     model is asked about outgoing money only, which never gets `income`.
     Write mode appends `{"id":"…","run_at":"…","released":"…"}` to
     `model-suggested-ids.jsonl` next to the report (mode 0600, ID, run
     time and released set only). `released` is the keys of
     `modelAllowedTargets`, sorted and comma-joined. A transaction counts as
     answered only when one of its lines has a `released` equal to the
     current set; a line without `released` counts as the empty set. So a
     change to `modelAllowedTargets` makes the model ask again about
     everything it answered under the earlier set, and a run still going
     with the old config writes the old set, which the new config ignores;
   - a model error (kinds as in "Model evaluation") records nothing: the
     transaction keeps waiting and the next run asks again.
4. Appends the run's suggestions to the model report
   (`actual-categoriser-report-model.md` next to the report, mode 0600): a
   heading with the run time and model, one section per suggested category,
   then `none`. The file keeps every run's suggestions, because a suggested
   transaction is not asked again under the same released set; a run
   without suggestions leaves it unchanged.
5. Logs counts only, in one `model-summary` line that ends with
   `waiting=<n>`, the number of transactions still waiting after the run.

A dry run (`CATEGORISER_WRITE` unset) asks the model but writes nothing to
Actual or either ledger; it still appends to the model report.

`modelAllowedTargets` holds the 18 keys Jonas released for the model:
`groceries`, `dining`, `household`, `electronics`, `clothing`, `health`,
`transport`, `leisure`, `kids`, `housing`, `insurance`, `subscriptions`,
`loans`, `savings`, `cash`, `taxes`, `travel` and `other` (jonas/home-ops#2115,
Wong's comment 27878). `income` stays out: the model never sets it. Jonas
releases a key, nothing else does (steps in
`docs/runbooks/actual-categoriser.md`, "Releasing model categories"). A key
that is not a target stops the program. Notes are never changed by the model run.

## Running

```sh
npm ci
ACTUAL_PASSWORD=... ACTUAL_SYNC_ID=... FASTMAIL_API_TOKEN=... \
  node main.mjs --report ./report.md            # dry run
node main.mjs --write                           # or CATEGORISER_WRITE=true
node main.mjs --since 2026-01-01                # dry run from that date
node main.mjs --evaluate                        # counts only, writes nothing
LITELLM_API_KEY=... node main.mjs --evaluate --model  # the model against the rules
LITELLM_API_KEY=... node main.mjs --model --write     # model run
LITELLM_API_KEY=... node main.mjs --model --since 2026-01-01  # model run from that date
node main.mjs --midgard-check                   # health only: exit 0 or 75
```

| Variable | Purpose |
| --- | --- |
| `ACTUAL_PASSWORD` | Actual server password |
| `ACTUAL_SYNC_ID` | Sync ID of the budget file |
| `ACTUAL_ENCRYPTION_PASSWORD` | Optional, only for an end-to-end encrypted budget |
| `FASTMAIL_API_TOKEN` | Fastmail API token, read-only Mail scope |
| `LITELLM_API_KEY` | LiteLLM key for the two Midgard models, for `--model` |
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
