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

- **Not the shared server.** The Starknet VM backs up its file storage and config homes (infra-ops `starknet_backup`) to its own rest-server in `starknet-restic`: `--append-only --private-repos`, one htpasswd user per owner (`paperclip`, `run`, `run-vertex`, each limited to `/<user>/`), plain HTTP on the pod network. Its NetworkPolicy admits only the VM's virt-launcher pod; the pruner, the weekly check and debug Jobs read the PVC and have no network.
- **Nightly retention forgets, never prunes.** CronJob `starknet-restic-pruner` (08:00 UTC, after the 03:20 to 07:30 UTC backup window, gone by 12:00) mounts the RWX PVC directly; it has no network at all (default-deny egress). It only runs `forget`, which removes snapshot files and nothing else (`restic recover` can rebuild a snapshot from the data); freeing the data is the manual prune below. Any failure fails the Job (`StarknetBackupPrunerFailed`, `StarknetBackupStale`); the log names the repository and reason.
  - It refuses (no forget in that repository, Job failed) any snapshot whose time lies outside `[upload − 4 h, upload + 1 h]` or in the future, the upload time being the snapshot file's mtime on the PVC, which no client sets. 4 h is the VM unit's `TimeoutStartSec`. It also refuses a snapshot whose offset isn't the one the CronJob's `TZ` (`Europe/Berlin`) has at that instant (`Z` when that is UTC, as restic writes it). `TZ` is the only place the zone is set and must match the VM's `INFRA_TIMEZONE` (infra-ops).
  - Retention (7 daily, 4 weekly, 6 monthly) never runs against the live list: `forget --dry-run` plans it, the plan must cover exactly the snapshots just checked (else the Job fails, nothing forgotten), and only the planned IDs are forgotten. A snapshot uploaded mid-run can only be kept, never cause a deletion.
  - **Doubled nights:** two accepted snapshots with the same night (UTC date of their time) or the same day (the date in their own offset, which is how restic buckets daily, weekly and monthly retention) fail the Job and stop forget in that repository: someone with the owner's login may have taken a retention slot with an honestly timed snapshot. The log (`night <date> holds N snapshots: <id> ...`) and the record (a `doubled night=<date> ids=<id>,...` line) name every snapshot in that night or day. Neither says which one is the VM's, and nor does the record's `doubled=yes`, which only marks the snapshot recorded later. Clearing: find the VM's own from its backup journal (the `starknet-backup: <owner> snapshot <id>` line, full id) and forget the others, or the older one if the journal names both (a snapshot the journal also logs `left for the pruner` is never the VM's own), from the debug Job below. The block lifts once each night and day has one snapshot. A boot catch-up backup (the VM's timer is `Persistent=true`) that runs between 22:00 UTC and the next 03:20 UTC run can legitimately make a doubled night or day with that regular backup; it is cleared the same way. The VM's egress rule is what keeps the login off other hosts.
  - Clearing a refusal: check the snapshot (`restic cat snapshot <id>`), then remove it from the debug Job (`restic -r /data/<user> forget <id>`). Any tool that rewrites snapshots or resets mtimes (`restic tag`/`rewrite`, a copy without `-a`) trips it too.
  - Clearing a planted or future-dated lock (forget waits 30 min for it, then fails; append-only lets any owner login create and delete locks): from the debug Job, `restic -r /data/<user> list locks` and `restic cat lock <id>` (time, host, PID, exclusive), then `restic -r /data/<user> unlock --remove-all`. Plain `unlock` never removes a lock dated in the future. Do it outside the VM's backup window (03:20 to 07:30 UTC) and with no pruner or check Job running.
  - Freshness: the newest accepted upload must be under 26 h old. A repository not created yet only waits; once recorded, a missing one fails.
  - A failure to write the record fails the run, and nothing is forgotten in that repository.
- **The debug Job** is a copy of the pruner's (same image, scripts, Secret, PVC, env) that only sleeps: `oc create job starknet-restic-debug --from=cronjob/starknet-restic-pruner -n starknet-restic --dry-run=client -o json | jq '.spec.activeDeadlineSeconds = 43200 | .spec.template.spec.containers[0].command = ["sleep", "43200"]' | oc apply -f -`, then `oc exec -it -n starknet-restic job/starknet-restic-debug -- sh` (`RESTIC_PASSWORD_FILE=/secrets/<KEY>`, the user in upper case with `_` for `-`). Delete it when done.
- **The weekly check**, CronJob `starknet-restic-check` (Thursday 13:00 UTC, gone by 18:00, so it never meets the pruner or the backup window), reads the PVC like the pruner. The shared restic-verifier doesn't check these repositories.
  - All their data is read every week (`check --read-data`): only a full read finds stored data that doesn't match its hash. Each also gets a read-only `restic prune --dry-run`: one backup a night writes no blob twice, so a `duplicates:` line fails the run as an extra signal. A clean dry-run doesn't mean the data is sound; the full read is what checks that.
  - Freshness reads each snapshot's time with its offset: the newest must be under 48 h old, and one dated over 1 h ahead fails the repository instead of counting as fresh.
  - Any of these, or the 4 h deadline, fails the run (`StarknetBackupCheckFailed`; `StarknetBackupCheckStale` after 8 days without a success; `StarknetBackupCheckNeverSucceeded` a day after a first scheduled run that never succeeded). Once a rerun succeeds, delete the failed Job. The log names the repository. Don't prune that repository; take it to the CEO.
  - A manual prune that overlaps Thursday 13:00 to 18:00 UTC fails that run on the lock, after it waits 10 min for it. Rerun it afterwards: `oc create job starknet-restic-check-manual --from=cronjob/starknet-restic-check -n starknet-restic`, deleting the failed Job.
- **Pruning is a manual procedure** and the point of no return: until it runs, a forgotten snapshot's data is still in the repository. A person runs it about monthly, or when the storage cap (starknet#198) calls for it, outside the weekly check's window. Per repository, from the debug Job, with selfHeal off on `cluster-config-manager` and then `starknet-restic` (infra-ops `kubernetes-argocd.md`, "Disabling selfHeal"):
  1. Freeze the repositories: `oc patch cronjob starknet-restic-pruner -n starknet-restic --type merge -p '{"spec":{"suspend":true}}'`, make sure no pruner or check Job is running, then scale `deployment/starknet-restic-server` to 0, so nothing can be uploaded. Create the debug Job.
  2. `restic -r /data/<user> check --read-data`. **On any error, stop** and take the repository to the CEO. Don't run the `repair` commands restic suggests.
  3. **Provenance gate**, the committed `starknet-restic-prune-gate.sh`. Every snapshot the prune would keep must be one the VM made, or one an earlier gate passed.
     - Evidence, on the VM, for the repository's owner (`paperclip` is `starknet`, `run` is `starknet-run`, `run-vertex` is `starknet-run-vertex`), as JSON, one entry per line: `sudo journalctl -u starknet-backup@<owner>.service -o json -g '^starknet-backup: ' > <user>.evidence`. The gate counts only entries whose `_SYSTEMD_UNIT` is exactly `starknet-backup@<owner>.service` and dates each by its `__REALTIME_TIMESTAMP`. journald sets both fields, not the writer; trusting `_SYSTEMD_UNIT` relies on processes of the owner's user not being able to trace one another on the VM (`kernel.yama.ptrace_scope` at 1 or more). Before exporting, check that `sysctl -n kernel.yama.ptrace_scope` prints 1 or more and that it is set at boot (`/etc/sysctl.d/10-ptrace.conf`); if not, stop and take it to the CEO. Once infra-ops keeps the backup ledger under `/var/lib/starknet-backup/`, that file is the evidence instead, since it survives a journal rotation. Its format is fixed: one `YYYY-MM-DDTHH:MM:SSZ <64-hex id> <exit code>` line per backup, in UTC. Root writes it, never the owner the backup runs as. The gate refuses, with exit 2 and the line numbers, any line it can't read: another format (`-o short-unix`, `-o cat`, bare IDs), a ledger date that doesn't exist (`2026-02-30`), an entry of the unit that names an ID but has no valid timestamp or isn't in the wrapper's form, or an entry of the unit whose message has a line break. A message journald wrote as bytes (not UTF-8) is read byte by byte.
     - Copy it in: `oc exec -i -n starknet-restic job/starknet-restic-debug -- sh -c 'cat > /work/<user>.evidence' < <user>.evidence`.
     - Run `sh /scripts/starknet-restic-prune-gate.sh <user> /work/<user>.evidence`. It lists every snapshot the pruner's policy keeps, by time, with its full id, upload time and source. A snapshot is VM-made when the VM's wrapper logged it with `restic exit 0`, or `restic exit 3` (a partial backup), and didn't log it `left for the pruner`; in the ledger, a line with exit code 0 or 3 and none with another code.
     - **Exit 1, `STOP`: don't prune; take the repository to the CEO.** It stops when:
       - the retention plan is unreadable, keeps nothing, or its kept and removed IDs together aren't exactly the repository's snapshots;
       - a kept snapshot was logged `left for the pruner` (even if an earlier gate vetted it), or is neither VM-made nor vetted. It is never accepted on its record line or upload time, older ones from before the journal's first entry included;
       - the evidence has no VM-made line for that owner from the last 48 h: export it again after the VM's latest backup;
       - one of the 7 (`KEEP_DAILY`) newest days with VM-made lines, dated in the CronJob's `TZ`, has none of its VM-made snapshots left in the repository. The daily policy keeps one snapshot per day, not every VM-made one: a boot catch-up can put two in a day, of which clearing the doubled day forgets one, and a late catch-up can fall on the day the nightly forget drops. Each of those days still keeps one. One rarer case stops wrongly and fails safe: a day is the date of the wrapper's log line, so a second run that starts before midnight in `TZ` and logs after it (a manual start) is counted on the later day, and forgetting the older snapshot of the doubled day it makes stops the gate for up to 7 days. Take it to the CEO if a prune can't wait.
     - Exit 2 is a usage or read error: fix it and rerun.
     - On a pass, the gate appends the VM-made kept IDs to `/data/.starknet-pruner/<user>.vetted`, so later prunes accept them after the journal is gone (a rebuilt VM). Empty lines in that file are ignored; any other line must start with a 64-hex ID.
  4. `restic -r /data/<user> prune --dry-run -v`. **If it prints a `duplicates:` line, stop**: don't prune, take the repository to the CEO.
  5. Rerun the gate (step 3) right before the prune; on anything but a pass, stop. Then `restic -r /data/<user> prune`, then `restic -r /data/<user> check`.
  6. Delete the debug Job (`oc delete job starknet-restic-debug -n starknet-restic`), scale the server back to 1, resume the CronJob (`{"spec":{"suspend":false}}`), and re-enable selfHeal on both Applications.
- **The trusted record** for restores (the VM's journal is gone after a rebuild): `/data/.starknet-pruner/<user>.log` on the PVC, one line per accepted snapshot with its upload time, `night=` (UTC date of its time) and `day=` (its date in its own offset), plus a `doubled` line naming every id of a night or day that held more than one. Pick the snapshot of the night of the dump you restore. **Its night and its day must each have exactly one line** (`grep -c ' night=<date> '`, `grep -c ' day=<date> '`); with more, stop, whatever the `doubled=` flags say: one of them may be planted, so take it to the CEO before restoring from it or an earlier night. Before any restore, run `restic check --read-data` on the repository from the debug Job; on any error, stop and take it to the CEO. Restore with `restic restore --verify`, which reads the restored files back against the repository; on any verify error, don't use the files and take it to the CEO.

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
