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

Procedures: `docs/runbooks/volsync-restore.md` (restore, parking an RS, `restic check`, ownership, helper pods), `docs/runbooks/storage-rebuild-playbook.md` (mass restore). DB dumps: `cnpg.md`.

## Repositories

- **No new B2 backup without Jonas's approval.** New ReplicationSources use the local restic-rest-server (`*_REST_REPO_LOCAL`). Existing B2 repos are one bucket per app/component.
- `restic-rest-server-ingress` admits only pods labelled `app.kubernetes.io/created-by: volsync` from its namespace list; other clients need their own rule and label, or restic hangs at `create exclusive lock`.
- The rest-server has no whole-repo DELETE: mount its RWX PVC in a debug pod and `rm -rf` the repo dir.

## Starknet restic endpoint (`components-infra/starknet-restic`)

**Read `docs/runbooks/starknet-restic.md` before any forget, prune, lock clearing, check rerun or restore there** (the alerts' "how to clear" is there). Invariants:

- Separate `--append-only --private-repos` server, one user per owner; only the VM's virt-launcher pod reaches it. Pruner, check and debug Jobs read the PVC without network.
- The nightly pruner only forgets, never prunes; it refuses snapshots outside the upload window or with doubled nights/days and fails the Job instead.
- **Pruning is manual and the point of no return**: freeze, `check --read-data`, the provenance gate (`starknet-restic-prune-gate.sh`), `prune --dry-run`, gate again, prune. On any error, `STOP` or `duplicates:` line: don't prune, take the repository to the CEO. Never run the `repair` commands restic suggests.
- Before a restore, the trusted record `/data/.starknet-pruner/<user>.log` must show exactly one line for the night and day; then `check --read-data`, then `restic restore --verify`.

## Restore

- Never leave `trigger.manual` off an RD (`trigger: {}` re-restores continuously into the live PVC).
- Restore into a fresh PVC at the exact nested path the backup was taken from.
- Afterwards check config-volume ownership against the app's `securityContext`; usually `oc delete pod` lets `fsGroupChangePolicy: OnRootMismatch` fix it.

## Manual triggers and mover failures

- **Frozen `lastSyncTime`: check `spec.trigger.manual` first** (it disables the schedule; ArgoCD won't revert it). After every manual trigger, once `status.lastManualSync` equals your token, remove it: `oc patch replicationsource <name> -n <ns> --type json -p '[{"op":"remove","path":"/spec/trigger/manual"}]'`. Audit: `oc get replicationsource -A -o json | jq -r '.items[] | select(.spec.trigger.manual) | .metadata.namespace+"/"+.metadata.name'` must be empty.
- **Mover success ≠ usable backup**: a failed dump CronJob leaves the old file, backed up "successfully" again. App-namespace Job failures don't alert: check the CronJob's last success.
- **Mover crash-loops on `repository is already locked`**: `oc patch replicationsource <name> -n <ns> --type merge -p '{"spec":{"restic":{"unlock":"'"$(date +%s)"'"}}}'`; fallback `restic unlock --remove-all` in the mover pod. Verify by `Synchronizing=False, WaitingForSchedule` and a fresh `lastSyncTime`, not by the Job vanishing.
- An RWX source needs `cacheAccessModes: [ReadWriteOnce]` (`lvms-vg1`). The `volsync.backube/privileged-movers` namespace annotation forces root and overrides `moverSecurityContext`. Root → uid move: delete the root-owned cache PVC and Job.

## Alerting

- `volsync_*` metrics exist only in user-workload Prometheus: the rule lives in `volsync-system` with `openshift.io/prometheus-rule-evaluation-scope: leaf-prometheus` (in `openshift-monitoring` it never fires).
- Only the NAS Grafana reaches ntfy (infra-ops `stacks/synology/monitoring/.../rules.yaml`, folder `Fleet Health`): keep its VolSync copies in sync with the cluster rules. sakaar's Alertmanager has no receivers.
- `backup-state-metrics`: never join `absent(selector)` with `absent(... == 1)` via `or` (UWM namespace enforcement breaks it); check rule `health` after deploying. `.gitignore` ignores any `config.yaml`.
