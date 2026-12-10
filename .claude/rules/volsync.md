---
paths:
  - "templates/volsync/**"
  - "templates/replicationdestination.yaml"
  - "components-*/**/backup/**"
  - "components-infra/volsync/**"
  - "components-infra/restic-rest-server/**"
  - "components-infra/restic-verifier/**"
  - "components-infra/starknet-restic/**"
  - "components-infra/backup-state-metrics/**"
  - "components-infra/openshift-monitoring/**/volsync-*.yaml"
  - "docs/runbooks/volsync-restore.md"
  - "docs/volsync-schedules.md"
---

# VolSync and restic backups

Procedures: `docs/runbooks/volsync-restore.md` (restore, parking an RS, `restic check`, ownership, helper pods) and `docs/runbooks/storage-rebuild-playbook.md` (mass restore). This file holds what the runbooks don't. DB dumps: `cnpg.md`.

## B2 and repositories

- Existing B2 restic backups use one bucket per app/component (`volsync-<app>-<component>`), not path prefixes.
- **No new B2 backup without Jonas's approval.** New ReplicationSources point at the local restic-rest-server (`*_REST_REPO_LOCAL`), which tailsafe copies offsite. Registry images go there too (own repo, short retention); caches get no backup.
- **`restic-rest-server-ingress` matches namespace and pod label together**: its namespace list only admits pods labelled `app.kubernetes.io/created-by: volsync`. Any other client needs its own rule and label, as `restic-verifier` has. Otherwise restic hangs at `create exclusive lock` with the socket in `SYN_SENT`, without writing a lock.
- The rest-server API has no whole-repo DELETE (405). To bulk-delete, mount its RWX PVC into a debug pod in the same namespace and `rm -rf` the repo dir.

## Starknet restic endpoint (`components-infra/starknet-restic`, starknet#189)

- **Not the shared server.** The Starknet VM backs up its file storage and config homes (infra-ops `starknet_backup`) to its own rest-server in `starknet-restic`: `--append-only --private-repos`, one htpasswd user per owner (`paperclip`, `run`, `run-vertex`, each limited to `/<user>/`), plain HTTP on the pod network. Its NetworkPolicy admits only the VM's virt-launcher pod and the restic-verifier.
- **Nightly retention forgets, never prunes.** CronJob `starknet-restic-pruner` (08:00 UTC, after the 03:20 to 07:30 UTC backup window) mounts the RWX PVC directly; it has no network at all (default-deny egress). It only runs `forget`, which removes snapshot files and nothing else (`restic recover` can rebuild a snapshot from the data); freeing the data is the manual prune below. Any failure fails the Job (`StarknetBackupPrunerFailed`, `StarknetBackupStale`); the log names the repository and reason.
  - It refuses (no forget in that repository, Job failed) any snapshot whose time lies outside `[upload − 4 h, upload + 1 h]` or in the future, the upload time being the snapshot file's mtime on the PVC, which no client sets. 4 h is the VM unit's `TimeoutStartSec`.
  - Retention (7 daily, 4 weekly, 6 monthly) never runs against the live list: `forget --dry-run` plans it, the plan must cover exactly the snapshots just checked (else the Job fails, nothing forgotten), and only the planned IDs are forgotten. A snapshot uploaded mid-run can only be kept, never cause a deletion.
  - **Doubled nights:** two accepted snapshots with the same night (UTC date of their time) fail the Job and stop forget in that repository: someone with the owner's login may have taken that night's daily slot with an honestly timed snapshot. Clearing: compare them (`restic cat snapshot <id>`, the record's upload times, the VM's backup journal) and forget the one that isn't the VM's nightly backup, or the older one if both are, from the debug Job described next. The block lifts once each night has one snapshot. The VM's egress rule is what keeps the login off other hosts.
  - Clearing a refusal: check the snapshot (`restic cat snapshot <id>`), then remove it from a debug Job in `starknet-restic` that mounts the PVC (`restic -r /data/<user> forget <id>`, password from Secret `starknet-restic-pruner`). Any tool that rewrites snapshots or resets mtimes (`restic tag`/`rewrite`, a copy without `-a`) trips it too.
  - Clearing a planted or future-dated lock (forget waits 30 min for it, then fails; append-only lets any owner login create and delete locks): from the same debug Job, `restic -r /data/<user> list locks` and `restic cat lock <id>` (time, host, PID, exclusive), then `restic -r /data/<user> unlock --remove-all`. Plain `unlock` never removes a lock dated in the future. Do it outside the VM's backup window (03:20 to 07:30 UTC) and with no pruner Job running.
  - Freshness: the newest accepted upload must be under 26 h old. A repository not created yet only waits; once recorded, a missing one fails.
- **Pruning is a manual procedure**, run by a person about monthly, or when the storage cap (starknet#198) calls for it. Per repository, from the debug Job above, with selfHeal off on `cluster-config-manager` and then `starknet-restic` (infra-ops `kubernetes-argocd.md`, "Disabling selfHeal"):
  1. Scale `deployment/starknet-restic-server` to 0, so nothing can be uploaded, and make sure no pruner Job is running.
  2. `restic -r /data/<user> check --read-data`.
  3. `restic -r /data/<user> prune --dry-run -v`. **If it prints a `duplicates:` line, stop**: don't prune, take the repository to the CEO.
  4. `restic -r /data/<user> prune`, then `restic -r /data/<user> check`.
  5. Scale the server back to 1 and re-enable selfHeal on both Applications.
- **The trusted record** for restores (the VM's journal is gone after a rebuild): `/data/.starknet-pruner/<user>.log` on the PVC, one line per accepted snapshot with its upload time and `night=` (UTC date of its time). A second snapshot in a night is recorded with `doubled=yes`. Pick the snapshot of the night of the dump you restore; **if that night has more than one line, stop**: it may hold a planted snapshot, so take it to the CEO before restoring from it or an earlier night. Before any restore, run `restic check --read-data` on the repository from the debug Job; on any error, stop and take it to the CEO.
- The weekly restic-verifier checks the three repositories over HTTP with each owner's append-only login (`STARKNET_FILES_<OWNER>_REST_REPO_LOCAL` in Doppler homelab/home, found like every repo) and its own password (`restic-verifier-starknet`).
  - It also runs a read-only `restic prune --dry-run` on each (`DUPLICATES_KEY_PATTERN`). One backup a night writes no blob twice, so a `duplicates:` line fails the run (`ResticCheckFailed`, the log names the repository). Don't prune that repository; take it to the CEO.
  - Those URLs (Secret `restic-verifier`) carry the owners' append-only logins, the passwords beside them (`restic-verifier-starknet`) open the repositories: whoever reads the `restic-verifier` namespace's Secrets can add snapshots and locks, though not delete, so guard it like the VM's backup login.

## Restore

Follow the runbook. On top of it:

- Its "never remove `trigger.manual` from an RD" rule comes from 2026-10-31: an RD with `trigger: {}` re-restored continuously into qdrant's live PVC.
- B2 doubles as the cross-cluster transfer medium. A restore from it needs a temporary ExternalSecret for the B2/restic credentials; delete it with the other temporary resources.
- **Restore into a fresh PVC at the exact nested path the backup was taken from**: a `tar -C /var/www/html/data .` backup restored at the PVC root lands one level too shallow.
- **Afterwards, check config-volume ownership against the app's `securityContext`** (`oc exec ... ls -la`). The mover can restore files as root, which breaks non-root apps, and SQLite WAL can hide it for days. Usually `oc delete pod` lets `fsGroupChangePolicy: OnRootMismatch` fix it.

## Manual triggers and schedules

- **Frozen `lastSyncTime`: check `spec.trigger.manual` first.** While set, the schedule is disabled, and ArgoCD won't revert it (live-only field).
  - After every manual trigger, once `status.lastManualSync` equals your token: `oc patch replicationsource <name> -n <ns> --type json -p '[{"op":"remove","path":"/spec/trigger/manual"}]'`, then confirm `status.nextSyncTime` is set.
  - Audit: `oc get replicationsource -A -o json | jq -r '.items[] | select(.spec.trigger.manual) | .metadata.namespace+"/"+.metadata.name'` must be empty.
  - Expect a brief MissedInterval alert until the catch-up sync completes.
- Parking an RS for maintenance (schedule `0 0 1 1 *`, never `trigger: {}`, no long `spec.paused`, re-arm in batches): runbook, "Parking a ReplicationSource".
- `restic check` locks the repo exclusively, and every sync applies the RS `retain` policy: runbook, "Checking a repository". A check killed on 2026-11-01 (influxdb3) left the stale lock that failed the next mover.

## Mover failures

- **Mover success ≠ usable backup**: a dump CronJob that fails or rejects leaves the previous file, and the RS backs it up "Successfully" again.
  - OpenShift's `KubeJobFailed` only covers `openshift-*`/`kube-*`/`default`, so app-namespace backup Jobs fail silently. Check the CronJob's last successful run, not the RS.
  - Plan: infra-ops `docs/agents/backup-recovery-strategy-2026-11-01.md`.
- **Mover Job crash-loops with `repository is already locked by PID ...`** (lock age ≫ one run; each retry still uploads a snapshot, then fails at forget/prune): a dead mover left a stale restic lock.
  - Fix: `oc patch replicationsource <name> -n <ns> --type merge -p '{"spec":{"restic":{"unlock":"'"$(date +%s)"'"}}}'` (plain `restic unlock`, which only clears provably stale locks).
  - Fallback: `restic unlock --remove-all` via `oc exec` into the running mover pod.
  - Verify with `oc get replicationsource <name> -n <ns> -o jsonpath='{.status.conditions}'` → `Synchronizing=False, WaitingForSchedule` and a fresh `lastSyncTime`. Job disappearance proves nothing (TTL cleanup).
- **Mover uid and cache**:
  - `cacheAccessModes` defaults to the source's, so an RWX source needs `cacheAccessModes: [ReadWriteOnce]` with an `lvms-vg1` cache (`unsupported access mode`).
  - The namespace annotation `volsync.backube/privileged-movers` forces every mover container to run as root and overrides `moverSecurityContext`, so a non-root mover fails with `breaks non-root policy`.
  - Moving a source from root to a uid leaves its old cache PVC root-owned (`unable to open cache ... permission denied`, exit 3). Delete the cache PVC and Job, and VolSync recreates both.
  - `latestMoverStatus.result` keeps the previous run's value during a retry loop, so check `lastSyncTime` and the `Synchronizing` condition too.

## Alerting

- **`volsync_*` metrics exist only in user-workload Prometheus**: the `PrometheusRule` lives in `volsync-system` with label `openshift.io/prometheus-rule-evaluation-scope: leaf-prometheus`. In `openshift-monitoring` it silently never fires.
- altus' Alertmanager notifies Slack (`components-infra/alertmanager`); sakaar's has no receivers.
- Only Grafana on the NAS reaches ntfy: its own copies of the VolSync and Watchdog rules plus sakaar forwards, folder `Fleet Health` in infra-ops `stacks/synology/monitoring/monitoring/provisioning/alerting/rules.yaml`. Keep its VolSync copies in sync with the cluster rules.
- `VolSyncBackupStale` (>26h) is the alert that catches a leftover manual trigger. It needs UWM retention >26h (set to 7d).
- **`backup-posture` alerts** (altus only, `components-infra/backup-state-metrics/`): a CustomResourceState kube-state-metrics in `volsync-system` exports RS/RD state as `volsync_rs_*`/`volsync_rd_*`, without ghost series.
  - UWM's namespace enforcement adds a `namespace` label to `absent(selector)` but not to `absent(... == 1)`, so never join them with `or`: the rule errors exactly when both are true.
  - `promtool` has no enforcement and can't catch this. Check rule `health` in Prometheus after deploying.
  - `.gitignore` ignores any `config.yaml`, so a kustomize `files:` entry with that name passes locally and fails in CI.
