# actual-categoriser

`actual-categoriser` gives uncategorised Actual Budget transactions a category
and writes the products of matched Amazon orders into their notes. It runs on
altus as the CronJob `actual-categoriser` in namespace `actual-categoriser`,
daily at 05:00 Europe/Berlin. Manifests and source:
`components-apps/actual-categoriser/` (program in `app/`, see its README).

It runs as a dry run: it reads Actual and the Fastmail folder "Amazon" and
writes only a report. Agents never read the report, because it holds booking
and mail content.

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
yet, so it stays for later.

## Release categories

Jonas releases categories. He reads a dry-run report and names the
categories he releases. A PR adds exactly those target keys (the `Target`
column of the report's summary) to `allowedTargets` in
`app/categories.json`. Write mode sets a category only for keys in that
list, which is empty by default. Removing a key in a later PR stops new
categories for it.

## Switch on write mode (later)

Only after Jonas has read a dry-run report and released categories.
With an empty `allowedTargets` list, write mode writes notes only.
In a PR, add to the `categoriser` container's `env` in
`components-apps/actual-categoriser/cronjob.yaml`:

```yaml
- name: CATEGORISER_WRITE
  value: "true"
```

Remove the dry-run wording from the CronJob comment and this runbook in the
same PR. To go back to a dry run, revert that PR.

Write runs append the IDs of the transactions they changed to
`/report/written-ids.jsonl` on the same PVC (IDs and changed fields only, see
`app/README.md`). Keep that file: it is how categories the program set are
told apart from categories set by hand.

## Keep the client on the server's version

`@actual-app/api` in `app/package.json` and `app/package-lock.json` must equal
the tag of the `actualbudget/actual-server` image in
`components-apps/actual-budget/actual-budget-app.yaml`. A different version
stops with `out-of-sync-migrations`. Bump both in one PR: change the version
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
- Init container `install` fails: npm could not reach `registry.npmjs.org`.
  See `egressfirewall.yaml` and the init container's log.
- `actual-categoriser failed: TypeError` after a wait: a connection to Fastmail
  was blocked. The JMAP session on `api.fastmail.com` names the host for all
  further calls (`apiUrl`); it must be in `egressfirewall.yaml`.
