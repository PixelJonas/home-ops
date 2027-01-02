# actual-categoriser

`actual-categoriser` gives uncategorised Actual Budget transactions a category
and writes the products of matched Amazon orders into their notes. It runs on
altus as the CronJob `actual-categoriser` in namespace `actual-categoriser`,
daily at 05:00 Europe/Berlin. Manifests and source:
`components-apps/actual-categoriser/` (program in `app/`, see its README).
The CronJob `actual-categoriser-model` lets the local model on Midgard
categorise what the rules can't settle, every 15 minutes during the day
(see "Model run on Midgard").

It runs in write mode. The daily run at 05:00 Europe/Berlin reads Actual and
the Fastmail folder "Amazon" and:

- sets the category on uncategorised transactions for the released keys in
  `allowedTargets` (`app/categories.json`), also on new transactions;
- adds the products to the notes of matched Amazon transactions, whatever
  the category;
- never changes a transaction that already has a category;
- leaves unclear transactions uncategorised and lists them in the report.

Jonas released all twelve spending keys: `groceries`, `dining`,
`household`, `electronics`, `clothing`, `health`, `transport`, `leisure`,
`kids`, `housing`, `insurance`, `subscriptions`. In jonas/home-ops#2115 he
released seven coarse keys for money that is not spending: `income`,
`loans`, `savings`, `cash`, `taxes`, `travel`, `other` ("A few coarse
categories may be added for what is not spending (income, loans, savings,
other)"). A new category, or a change to one of these promises, needs a new
release from Jonas.

Incoming money gets `income`, except Amazon refunds, which stay unclear
with the reason `incoming`. The seven coarse targets carry `"create": true`:
the first write run creates their Actual categories that are missing
(Einnahmen in the income group; Kredite, Sparen and Bargeld in "Finanzen",
created when missing; Steuern & Abgaben, Reisen and Sonstiges in
"Ausgaben") and logs `created-category key=<key>` for each, plus
`created-group key=<key>` for a new group. A dry run creates nothing and
shows them as `would create` in the report.

Agents never read the report, because it holds booking and mail content.

## Read the report

The latest run overwrites `/report/actual-categoriser-report.md` on the PVC
`actual-categoriser-report`. Print it with a throwaway pod that mounts the PVC
(not while a run is active, the volume is ReadWriteOnce):

```sh
oc -n actual-categoriser run report-reader --rm -i --restart=Never \
  --image=registry.access.redhat.com/ubi9/ubi-minimal:latest \
  --overrides='{"spec":{"volumes":[{"name":"report","persistentVolumeClaim":{"claimName":"actual-categoriser-report"}}],"containers":[{"name":"report-reader","image":"registry.access.redhat.com/ubi9/ubi-minimal:latest","command":["cat","/report/actual-categoriser-report.md"],"volumeMounts":[{"name":"report","mountPath":"/report"}]}]}}' \
  > actual-categoriser-report.md
```

The report starts with a summary: one row per category with the number of
proposals and whether it is released. Then come one section per category
with its proposals, the Amazon orders matched without a category, the
unclear transactions with a count per reason, and the categories not
released (layout in `app/README.md`). Fix category names or rules in
`app/categories.json`.

## Run it now

```sh
oc -n actual-categoriser create job --from=cronjob/actual-categoriser actual-categoriser-manual
oc -n actual-categoriser logs -f job/actual-categoriser-manual -c categoriser
```

Logs show counts and transaction IDs only. Delete the job afterwards:
`oc -n actual-categoriser delete job actual-categoriser-manual`.

The `summary` line counts the unclear transactions per reason
(`reason_<reason>`, adding up to `unclear`), every Amazon transaction per
reason (`amazon_<reason>`, adding up to `amazon`, those that got a category
counted as `items` or `whole_order`), the mails that parsed as no
confirmation (`mails_unparsed`) and the transactions given a category that
are older than `lookbackDays` (`would_set_outside_lookback`). Reasons are
listed in `app/README.md`, "What it does" point 7.

## Count causes over a longer period

`node main.mjs --since <YYYY-MM-DD>` reads the transactions from that date
instead of the last `lookbackDays` (90). Run it as a dry run, so it changes
nothing in Actual, and with the report in `/tmp`, so it leaves the report
on the PVC alone: a Job with the CronJob's pod spec, `CATEGORISER_WRITE`
removed, `CATEGORISER_REPORT_PATH=/tmp/report.md` and the command
`node main.mjs --since 2026-01-01`. Read only its log; the `summary` line
gives the counts above for that period. Delete the Job afterwards.
`--since` with a value that is not `YYYY-MM-DD` stops before Actual is read.

A dry run over a longer period is a one-off Job in git, like the two in
PR #2117, and a later PR removes it once its log was read.

## Backfill 2026

The one-off Job `actual-categoriser-backfill-2026` ran `node main.mjs --since
2026-01-01` in write mode, once. It set categories on the uncategorised
transactions of 2026 and added products to notes, like the daily run, and
never changed a transaction that had a category. Its report, which lists what
stayed uncategorised, is at `/report/actual-categoriser-report-backfill-2026.md`:
read it like the report, with that file name in the reader's command. Every
change went into `/report/written-ids.jsonl`, so "Way back" covers it. The Job
was removed after its log was read.

## Evaluate the rules

The suspended CronJob `actual-categoriser-evaluate` runs
`node main.mjs --evaluate`: it scores the rules against the categories set
by hand in the last 365 days and writes nothing (see `app/README.md`). Start
it while no daily run is active, the report volume is ReadWriteOnce:

```sh
oc -n actual-categoriser create job --from=cronjob/actual-categoriser-evaluate actual-categoriser-evaluate-manual
oc -n actual-categoriser logs -f job/actual-categoriser-evaluate-manual -c categoriser
oc -n actual-categoriser delete job actual-categoriser-evaluate-manual
```

The log holds counts only, so agents may read it. The last lines give
`threshold=met` or `threshold=not_met` per target. The evaluation releases
nothing. It compares with categories set by hand, and the budget has none
yet.

## Evaluate the model on Midgard

The suspended CronJob `actual-categoriser-evaluate-model` runs
`node main.mjs --evaluate --model`: it asks the local model on Midgard about
the transactions of the last 365 days that the rules categorise, at most
the newest 50 per rules category, incoming money left out, and counts how
often the model agrees with the rules. It writes nothing and sets no
category (see `app/README.md`). The model sees payee, bank payee and notes
with IBANs removed, never an amount. It needs:

- the Secret `actual-categoriser-litellm`, from OpenBao
  `apps/actual-categoriser/litellm` (`litellm_api_key`) through the
  ExternalSecret `external-actual-categoriser-litellm`. Without it the pod
  waits with `CreateContainerConfigError`; the daily run does not read it;
- Midgard switched on and no game running. The run asks
  `http://10.42.0.5:18080/healthz` first and, unless Midgard answers `idle`
  or `ready`, logs `midgard-unavailable state=<state> reason=<reason>` and
  ends with an error before it reads Actual or mail. `reason=unreachable` or
  `timeout` means switched off; `state=busy_gaming` means a game holds the
  GPU; `state=loading` means try again in a minute.

Start it while no daily run is active, the report volume is ReadWriteOnce:

```sh
oc -n actual-categoriser create job --from=cronjob/actual-categoriser-evaluate-model actual-categoriser-evaluate-model-manual
oc -n actual-categoriser logs -f job/actual-categoriser-evaluate-model-manual -c categoriser
oc -n actual-categoriser delete job actual-categoriser-evaluate-model-manual
```

It sends one request per selected transaction, at most 50 per rules
category; the job stops after 4 hours. It asks Midgard's health endpoint
before every request. When Midgard goes away during the run it sends no
further request, logs `midgard-lost state=<state> reason=<reason>
asked=<n>` and still logs the counts so far.

The log holds counts only, so agents may read it: an
`evaluate-model-summary` line, then one `evaluate-model-target` line per
rules category with `agree`, `other`, `none`, `model_error`, `not_asked`
and `chose_<key>=n` for each category the model chose instead. Many
`model_error_model_mismatch` in the summary mean LiteLLM names another
model in its answers than the one requested. There is no threshold, and
the counts release nothing: the rules can be wrong too. Jonas releases the
model per category; see "Releasing model categories".

## Model run on Midgard

The CronJob `actual-categoriser-model` runs `node main.mjs --model --since
2026-01-01` in write mode every 15 minutes from 06:00 to 23:45
Europe/Berlin (`cronjob-model.yaml`, details in `app/README.md`). `--since`
selects the waiting transactions from that date instead of the last
`lookbackDays`, so the model report covers all of 2026. Each transaction is
asked once per released set; the suggestion ledger keeps it from being asked
again until `modelAllowedTargets` changes. Nothing wakes Midgard:
switching it on by hand is enough, the next run within 15 minutes finds it.

- Midgard unavailable: the pod logs
  `midgard-unavailable state=<state> reason=<reason>` and ends successfully
  within seconds, without `npm ci`, Actual or Fastmail. Most runs look like
  this; the causes read as in "Evaluate the model on Midgard".
- Midgard available: it installs the packages, asks Midgard again and then
  asks the model for each waiting transaction since 2026-01-01:
  uncategorised, not incoming money, not settled by the rules and not
  answered before under the current `modelAllowedTargets`. The log ends
  with `model-summary ... waiting=<n>`, the number still waiting (model
  errors; they are asked again at the next run).
- It sets a category only for keys in both `allowedTargets` and
  `modelAllowedTargets` (`app/categories.json`), and never on a transaction
  that has one, also when it was set by hand during the run
  (`kept_by_hand`). `modelAllowedTargets` holds 18 keys, every target but
  `income` (see "Releasing model categories"); the model never sets
  `income`.
- Suggestions, `none` included, go to
  `/report/actual-categoriser-report-model.md` (read it like the report,
  with that file name in the reader's command; agents never read it) and
  their IDs to `/report/model-suggested-ids.jsonl`, each line with the
  released set it was answered under, so they are not asked again while
  that set holds. The model report keeps every run's suggestions; Jonas may
  delete it after reading.
- Without the Secret `actual-categoriser-litellm` the pod still starts (the
  key is optional there): runs with Midgard unavailable end successfully,
  a run with Midgard available fails with `LITELLM_API_KEY is not set`.

Run it now, for example right after switching Midgard on:

```sh
oc -n actual-categoriser create job --from=cronjob/actual-categoriser-model actual-categoriser-model-manual
oc -n actual-categoriser logs -f job/actual-categoriser-model-manual
oc -n actual-categoriser delete job actual-categoriser-model-manual
```

Stop it: `oc -n actual-categoriser patch cronjob actual-categoriser-model
-p '{"spec":{"suspend":true}}'` holds it until the next ArgoCD sync; to stop
it for good, revert the PR that added `cronjob-model.yaml`. Categories the
model set are the ledger lines with `"source":"model"`.

## Releasing model categories

Jonas releases the model per category; `modelAllowedTargets` in
`app/categories.json` holds the released keys. He released 18 on
2027-01-02 (jonas/home-ops#2115, Wong's comment 27878): `groceries`,
`dining`, `household`, `electronics`, `clothing`, `health`, `transport`,
`leisure`, `kids`, `housing`, `insurance`, `subscriptions`, `loans`,
`savings`, `cash`, `taxes`, `travel` and `other`. `income` stays out. The
release covers new transactions as well.

To change the list:

1. Jonas names the target keys to add or remove.
2. A PR changes exactly those keys in `modelAllowedTargets`. A key must also
   be in `allowedTargets`. From the merge on, the model run sets these
   categories on the transactions it is asked about.

Each line of the suggestion ledger (`/report/model-suggested-ids.jsonl`)
records the released set it was answered under (`"released"`, the keys of
`modelAllowedTargets`, sorted and comma-joined; a line without it counts as
the empty set). The model run treats a transaction as answered only under
the current set. So a change to `modelAllowedTargets` makes the model ask
again about everything it answered under the earlier set, once. A run still
going with the old config writes the old set, which the new config ignores.
Nothing deletes the file, and no Job is needed. Jonas doesn't edit the file
by hand.

## Release categories

Jonas releases categories. He reads a report and names the categories he
releases. A PR adds exactly those target keys (the `Target` column of the
report's summary) to `allowedTargets` in `app/categories.json`. The program
sets a category only for keys in that list. Removing a key in a later PR
stops new categories for it.

## Written transactions

Each run appends the IDs of the transactions it changed to
`/report/written-ids.jsonl` on the same PVC (IDs and changed fields only, see
`app/README.md`). Keep that file: it is how categories the program set are
told apart from categories set by hand, and it is the list a rollback works
from.

## Way back

Revert the PR that released the twelve categories and set
`CATEGORISER_WRITE`. Runs after the revert change nothing in Actual. Categories
and notes already set stay in Actual and need their own rollback, from the
transactions listed in `/report/written-ids.jsonl`. Keep that file.

To take back the seven coarse targets, revert the PR that added them. A
category the program created stays in Actual after the revert: Jonas
deletes it by hand in Actual (of Einnahmen, Kredite, Sparen, Bargeld,
Steuern & Abgaben, Reisen and Sonstiges only those the job log names with
`created-category`), and the group "Finanzen" when the log has
`created-group`. Deleting a category in Actual asks where its transactions
go.

## Keep the client on the server's version

`@actual-app/api` in `app/package.json` and `app/package-lock.json` must equal
the tag of the `actualbudget/actual-server` image in
`components-apps/actual-budget/actual-budget-app.yaml`. A different version
stops with `out-of-sync-migrations`. Renovate bumps both in one PR (group
`actual-budget`); check that the PR holds both. By hand: change the version
in `app/package.json`, run `npm install --package-lock-only` in `app/`, commit
both files.

## Failures

- `ACTUAL_PASSWORD is not set` or the pod waits for the Secret: check
  `oc -n actual-categoriser get externalsecret`. The entries are
  `shared/actual-budget/login` (`password`),
  `apps/actual-categoriser/actual` (`sync_id`) and
  `apps/actual-categoriser/fastmail` (`api_token`). The namespace must be
  listed for the shared purpose `actual-budget` in infra-ops
  `stacks/openbao/clusters.tf`.
- `midgard-unavailable` or the model requests fail with `network`: check
  `networkpolicy-model.yaml` (LiteLLM on 4000, Midgard on 18080) and the
  Midgard entry in `egressfirewall.yaml`.
- Init container `install` fails: npm could not reach `registry.npmjs.org`.
  See `egressfirewall.yaml` and the init container's log.
- `actual-categoriser failed: TypeError` after a wait: a connection to Fastmail
  was blocked. The JMAP session on `api.fastmail.com` names the host for all
  further calls (`apiUrl`); it must be in `egressfirewall.yaml`.
