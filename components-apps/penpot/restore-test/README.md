# Penpot restore drill (kanban t_5adfedec, PR C)

Isolated replay of one Penpot **recovery set** (database dump + assets, same
writer-free window) into the scratch namespace `penpot-restore`, followed by
an authenticated application read. Implements pilot plan sections 4.2 (steps
6–8) and 5.4. Generic procedures: [volsync-restore.md](../../../docs/runbooks/volsync-restore.md)
and [database-restore.md](../../../docs/runbooks/database-restore.md); this
file only adds the Penpot specifics and the exact names.

**Temporary.** PR D reverts this directory, the `restore-test` line in
`../kustomization.yaml` and `penpot-restore` in
`components-infra/restic-rest-server/networkpolicy.yaml`. Deleting the
namespace deletes the duplicated pilot data with it.

The live namespace `penpot` is never a restore target. Nothing here changes a
live object.

## What this directory renders

Rendered by the mid-tier Application `penpot` (no `values-apps.yaml` entry);
sync waves 300–350, above every live penpot object (max 200).

| Wave | Object | State as committed |
|---|---|---|
| 300 | `Namespace/penpot-restore` | |
| 310 | `ExternalSecret/external-penpot-secrets` → `penpot-secrets` (`PENPOT_SECRET_KEY`) | same Doppler keys as live |
| 310 | `ExternalSecret/penpot-db-app-secret` (`PENPOT_POSTGRES_PASSWORD`) | |
| 310 | `ExternalSecret/external-penpot-valkey` → `penpot-valkey-secret` (`PENPOT_REDIS_PASSWORD`, URI → `penpot-restore-valkey`) | |
| 310 | `ExternalSecret/database-external-restic-config` → `restic-config-database` (`PENPOT_DATABASE_REST_REPO_LOCAL`, `RESTIC_PASSWORD`) | local rest-server, no B2 |
| 310 | `ExternalSecret/assets-external-restic-config` → `restic-config-assets` (`PENPOT_ASSETS_REST_REPO_LOCAL`, `RESTIC_PASSWORD`) | local rest-server, no B2 |
| 320 | `Cluster/penpot-restore-db` (db/owner `penpot`, 50Gi `lvms-vg1`) | fresh, empty |
| 320 | `ServiceAccount`, `Deployment`, `Service` `penpot-restore-valkey` | stateless |
| 330 | `PVC/database-restore-dump` (20Gi `synology-iscsi-storage`) | empty |
| 330 | `ServiceAccount/penpot-dump-verify`, `ServiceAccount/penpot-assets-verify` | no token, no SCC grant |
| 330 | `ConfigMap/penpot-dump-verify-t5adfedec`, `ConfigMap/penpot-assets-verify-t5adfedec` | scripts + **sentinel** expected values |
| 340 | `Application/penpot-restore-app` (chart 1.16.0, images 2.19.5) | **all Deployments at 0** |
| 350 | `PVC/penpot-restore-assets` (20Gi `lvms-vg1`) | Pending (WaitForFirstConsumer) |
| 350 | `ReplicationDestination/database-restore-once-t5adfedec` → `database-restore-dump` | **paused**, sentinel token + `restoreAsOf` |
| 350 | `ReplicationDestination/assets-restore-once-t5adfedec` → `penpot-restore-assets` | **paused**, sentinel token + `restoreAsOf` |
| 350 | `Job/penpot-dump-verify-t5adfedec` | **suspended** |
| 350 | `Job/penpot-assets-verify-t5adfedec` | **suspended** |

`penpot-restore-app` renders `penpot-restore-app-{backend,frontend,exporter,admin-console}`
(replicas 0), their Services, `ServiceAccount/penpot` and the chart's Helm
test pod (not run by Argo CD). No MCP Deployment (no `enable-mcp`), no
assets PVC (it uses `existingClaim: penpot-restore-assets`), no Route,
Ingress, HTTPRoute, SMTP or NetworkPolicy exposure, no fixed UID/GID/fsGroup,
no `anyuid`. Flags: `disable-registration disable-login-with-password
disable-smtp disable-mcp disable-onboarding disable-backend-worker
enable-access-tokens`; `publicUri: https://penpot-restore.invalid`.

Safe as merged: no mover, no verify pod and no Penpot pod runs. Expected Argo
CD state of `penpot` until the drill: **Progressing** (the assets PVC waits
for its first consumer) with two **Suspended** Jobs. Neither is Degraded, and
`penpot` is in the last wave of its parent, so nothing waits on it.

## Recovery-set record (fill before step R2)

Keep it under `artifacts/backup-restore/` with the evidence. Placeholders
used below:

| Placeholder | Value | Source |
|---|---|---|
| `<SET_ID>` | `t5adfedec-<YYYYMMDDTHHMMSSZ>` | capture start (UTC) |
| `<DB_SNAPSHOT_ID>`, `<DB_SNAPSHOT_TIME>` | restic short ID, RFC3339 | `database-backup-t5adfedec` run |
| `<ASSETS_SNAPSHOT_ID>`, `<ASSETS_SNAPSHOT_TIME>` | restic short ID, RFC3339 | `assets-backup-t5adfedec` run |
| `<DB_RESTORE_AS_OF>` | `<DB_SNAPSHOT_TIME>` or later, before the next snapshot of that repo | |
| `<ASSETS_RESTORE_AS_OF>` | `<ASSETS_SNAPSHOT_TIME>` or later, before the next snapshot | |
| `<DUMP_SIZE_BYTES>`, `<DUMP_SHA256>` | `stat -c %s`, `sha256sum` of `backup.sql` | `database-psql-backup-manual-t5adfedec` |
| `<ASSET_MANIFEST_FILE>` | captured manifest (TSV) | `penpot-asset-manifest-t5adfedec` stdout |
| `<ASSET_ENTRY_COUNT>`, `<ASSET_MANIFEST_SHA256>` | `wc -l`, `sha256sum` of that file | |
| `<MANIFEST_SCRIPT_SHA256>` | `sha256sum scratch/asset-manifest.sh` at capture | must equal the verify Job's `SCRIPT_SHA256 manifest=` |
| `<LIVE_CLONE_MOVER_JOBS>` | generated names of the two live clone-mover Jobs | expected `volsync-src-database-backup-t5adfedec`, `volsync-src-assets-backup-t5adfedec`; record the actual names |
| `<DB_TOKEN>`, `<ASSETS_TOKEN>` | `restore-t5adfedec-db-<YYYYMMDDTHHMMSSZ>`, `restore-t5adfedec-assets-<YYYYMMDDTHHMMSSZ>` | unique per attempt |
| `<SCRATCH_DB_MOVER_JOB>`, `<SCRATCH_ASSETS_MOVER_JOB>` | generated scratch mover Job names | expected `volsync-dst-database-restore-once-t5adfedec`, `volsync-dst-assets-restore-once-t5adfedec`; record the actual names |
| `<DUMP_VERIFY_POD>`, `<ASSETS_VERIFY_POD>` | verify pod names | |
| `<PRIMARY>`, `<PRIMARY_UID>`, `<PRIMARY_PV>` | scratch CNPG primary pod, its UID and PV | before any `DROP` |
| `<SYNC_POLICY_PENPOT>`, `<SYNC_POLICY_RESTORE_APP>` | saved `spec.syncPolicy` JSON | step R1 |

**Asset manifest format.** Both sides use the same file,
[`scratch/asset-manifest.sh`](scratch/asset-manifest.sh) (format v1). The
approved live capture used the identical `find` invocation embedded in that
file, producing 76 regular-file entries and no directory entries. For a fresh
capture, run exactly that file:
same pinned UBI image as the verify Jobs, `command: ["/bin/bash", "-c"]`,
`args: [<file content>, "asset-manifest.sh", "/assets"]` (inject with
`SCRIPT="$(cat scratch/asset-manifest.sh)" yq '.spec.template.spec.containers[0].args = [strenv(SCRIPT), "asset-manifest.sh", "/assets"]'`),
`TMPDIR` on an emptyDir, and `penpot-app-data-assets` mounted read-only
(`persistentVolumeClaim.readOnly: true`, so the kubelet applies no fsGroup).
Its stdout is `<ASSET_MANIFEST_FILE>` (the script writes stderr only when it
exits 65). The ConfigMap holds at most 1 MiB: stop if the manifest exceeds
900 KiB.

## Procedure

All commands target `-n penpot-restore` unless stated. Never print a Secret;
check ExternalSecret `Ready` conditions only.

```bash
NS=penpot-restore
```

### R0. Preconditions

- Capture (plan 4.2 steps 1–5) finished, live service returned, recovery-set
  record complete.
- PR C merged; `penpot` synced to the merge SHA. All five scratch
  ExternalSecrets `Ready`; `penpot-restore-db` healthy; `penpot-restore-valkey`
  ready; `database-restore-dump` Bound.
- Both RDs `paused: true` with the sentinels; both Jobs `suspend: true` with
  no pods; `oc get deploy -n $NS` shows 0/0 everywhere.
- Capacity gates of plan 2.3 green. At most two data streams at once: run the
  RDs one after the other.

### R1. Stop GitOps from reverting the drill's live patches

`cluster-config-manager` has `selfHeal: false`, so it doesn't re-enable these.
Record, then disable, the mid-tier first, then the leaf:

```bash
oc get application penpot -n openshift-gitops -o jsonpath='{.spec.syncPolicy}' > <evidence>/penpot-syncpolicy-before.json
oc get application penpot-restore-app -n openshift-gitops -o jsonpath='{.spec.syncPolicy}' > <evidence>/penpot-restore-app-syncpolicy-before.json
oc patch application penpot -n openshift-gitops --type json -p '[{"op":"remove","path":"/spec/syncPolicy/automated"}]'
oc patch application penpot-restore-app -n openshift-gitops --type json -p '[{"op":"remove","path":"/spec/syncPolicy/automated"}]'
```

This pauses self-heal of the live `penpot` objects for the drill window only;
no live object is changed. Restore both in R9.

### R2. Restore both PVCs, one at a time

Database first. One merge patch sets the pinned time, a fresh token and
unpauses:

```bash
oc patch replicationdestination database-restore-once-t5adfedec -n $NS --type merge -p \
  '{"spec":{"paused":false,"trigger":{"manual":"<DB_TOKEN>"},"restic":{"restoreAsOf":"<DB_RESTORE_AS_OF>"}}}'
oc get replicationdestination database-restore-once-t5adfedec -n $NS -o json | jq '{
  manual: .spec.trigger.manual, lastManualSync: .status.lastManualSync,
  result: .status.latestMoverStatus.result,
  conditions: [.status.conditions[]? | {type, status, reason}]}'
oc get jobs -n $NS -l app.kubernetes.io/created-by=volsync -o name   # record <SCRATCH_DB_MOVER_JOB>
```

Done means `lastManualSync == <DB_TOKEN>` and `result: Successful`. Confirm
the mover restored `<DB_SNAPSHOT_ID>` (`oc logs job/<SCRATCH_DB_MOVER_JOB> -n $NS | grep 'restoring <Snapshot'`).
A different snapshot stops the drill. Then pause **before** anything mounts
the PVC:

```bash
oc patch replicationdestination database-restore-once-t5adfedec -n $NS --type merge -p '{"spec":{"paused":true}}'
```

Repeat for `assets-restore-once-t5adfedec` with `<ASSETS_TOKEN>`,
`<ASSETS_RESTORE_AS_OF>`, `<ASSETS_SNAPSHOT_ID>`, `<SCRATCH_ASSETS_MOVER_JOB>`.
Never remove `trigger.manual`, never `trigger: {}`.

### R3. Verify the dump (Job/penpot-dump-verify-t5adfedec)

```bash
oc set data configmap/penpot-dump-verify-t5adfedec -n $NS \
  --from-literal=RECOVERY_SET_ID='<SET_ID>' \
  --from-literal=EXPECTED_SIZE_BYTES='<DUMP_SIZE_BYTES>' \
  --from-literal=EXPECTED_SHA256='<DUMP_SHA256>' \
  --from-literal=HOLD_SECONDS=3600
oc patch job penpot-dump-verify-t5adfedec -n $NS --type merge -p '{"spec":{"suspend":false}}'
oc get pods -n $NS -l job-name=penpot-dump-verify-t5adfedec -o name             # <DUMP_VERIFY_POD>
oc get pod <DUMP_VERIFY_POD> -n $NS -o jsonpath='{.metadata.annotations.openshift\.io/scc}{"\n"}'  # must be restricted-v2
oc logs <DUMP_VERIFY_POD> -n $NS > <evidence>/dump-verify.log
```

Required: `RESULT PASS` (size, sha256, cluster-dump footer). `RESULT REFUSED`
(exit 64) means the ConfigMap still holds a sentinel; `RESULT FAIL` stops the
drill. After PASS the pod stays up as the read-only dump helper for R5.

### R4. Verify the assets (Job/penpot-assets-verify-t5adfedec)

Before any Penpot pod mounts `penpot-restore-assets`:

```bash
oc set data configmap/penpot-assets-verify-t5adfedec -n $NS \
  --from-literal=RECOVERY_SET_ID='<SET_ID>' \
  --from-literal=EXPECTED_ENTRY_COUNT='<ASSET_ENTRY_COUNT>' \
  --from-literal=EXPECTED_MANIFEST_SHA256='<ASSET_MANIFEST_SHA256>' \
  --from-file=manifest.tsv=<ASSET_MANIFEST_FILE>
oc patch job penpot-assets-verify-t5adfedec -n $NS --type merge -p '{"spec":{"suspend":false}}'
oc get pods -n $NS -l job-name=penpot-assets-verify-t5adfedec -o name           # <ASSETS_VERIFY_POD>
oc get pod <ASSETS_VERIFY_POD> -n $NS -o jsonpath='{.metadata.annotations.openshift\.io/scc}{"\n"}'  # restricted-v2
oc logs <ASSETS_VERIFY_POD> -n $NS > <evidence>/assets-verify.log
```

Required: `RESULT PASS`, i.e. identical path/type/size/sha256 sets, a bijective
`OWNER_MAP` (the scratch namespace has its own UID range, so the live `uid:gid`
maps to the scratch one; recorded as evidence), `UNREADABLE 0`, and no mode
transition other than identity or the explicitly logged VolSync normalization
`0644 -> 0664`. Raw manifest hashes can differ under that normalization; the
expected capture hash itself is always checked before comparison. The Job uses
`fsGroupChangePolicy: OnRootMismatch` to avoid additional kubelet mode changes.
The recorded `SCRIPT_SHA256 manifest=` must equal `<MANIFEST_SCRIPT_SHA256>`.
SELinux MCS labels are per namespace and not compared. Save logs promptly: the
completed-pod cleaner deletes Succeeded pods daily at 11:00 UTC.

### R5. Replay PostgreSQL into penpot-restore-db

[database-restore.md](../../../docs/runbooks/database-restore.md) sections 2–5,
with these names:

1. `PRIMARY="$(oc get cluster.postgresql.cnpg.io penpot-restore-db -n $NS -o jsonpath='{.status.currentPrimary}')"`;
   record `<PRIMARY_UID>` and `<PRIMARY_PV>`; record server version and
   compare with the live `penpot-db` (version drift is a WARN to record).
2. Scratch app still at 0. Terminate connections, `DROP DATABASE IF EXISTS penpot;`,
   `CREATE DATABASE penpot OWNER penpot ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C' TEMPLATE template0;`
   Only on this fresh scratch primary.
3. Copy from `<DUMP_VERIFY_POD>` (`/dump/backup.sql`) to `$PRIMARY:/tmp/restore.sql`,
   compare size and sha256 on both ends with `<DUMP_SIZE_BYTES>`/`<DUMP_SHA256>`.
   Then release the helper: `oc exec <DUMP_VERIFY_POD> -n $NS -- touch /work/release`.
4. Replay with `psql -f /tmp/restore.sql` (never `oc exec ... | psql`), review
   the log against the allowlist declared before the replay (existing
   bootstrap role/database diagnostics only), remove `/tmp/restore.sql`.
5. Compare schema/table sets, exact counts and extensions with the capture
   record before the app starts. No SQL or row values in evidence.

### R6. Start the scratch app (no exposure)

```bash
oc scale deployment/penpot-restore-app-backend -n $NS --replicas=1
oc rollout status deployment/penpot-restore-app-backend -n $NS
oc scale deployment/penpot-restore-app-frontend deployment/penpot-restore-app-exporter -n $NS --replicas=1
```

`penpot-restore-app-admin-console` stays at 0. Check every pod's
`openshift.io/scc` is `restricted-v2`. No Route, no cloudflared rule.

### R7. Authenticated application read

Through `oc port-forward -n $NS svc/penpot-restore-app 18080:8080` only. Read
`PENPOT_JONAS_RESTORE_TOKEN` from Doppler into a 0600 header file (never
argv, a URL, a log or chat) and send it as `Authorization: Token ...` with
`curl -H @<file>`. Check `get-profile`, read the expected restored file and
fetch its known asset/export; compare IDs and hashes with the capture record.
Then take a fresh scratch `pg_dumpall --file` inside `$PRIMARY` and validate it
structurally (the `templates/psql-backup` checker) before cleanup. Record size,
sha256 and the result only. Delete the header file.

### R8. Quiesce

```bash
oc scale deployment/penpot-restore-app-backend deployment/penpot-restore-app-frontend deployment/penpot-restore-app-exporter -n $NS --replicas=0
oc get replicationdestination -n $NS -o custom-columns=NAME:.metadata.name,PAUSED:.spec.paused   # both true
```

### R9. Return GitOps

Leaf first, then the mid-tier, from the saved JSON (`oc patch ... --type merge
-p '{"spec":{"syncPolicy":<saved>}}'`). Self-heal then puts the scratch app
back to 0 and the RDs, ConfigMaps and Jobs back to their committed sentinel
state (RDs stay paused). Confirm `penpot` and `penpot-app` Synced, and the
live ReplicationSources' `nextSyncTime` unchanged.

### R10. Cleanup (PR D, only after green evidence)

PR D reverts this PR. The scratch RD, mover, verify and chart objects go with
`Namespace/penpot-restore`. Live one-off objects (two capture Jobs, two clone
ReplicationSources, `<LIVE_CLONE_MOVER_JOBS>`) are deleted by exact name after
a count/name check and a server-side dry run (plan 4.2 step 10). Any mismatch
stops cleanup.
