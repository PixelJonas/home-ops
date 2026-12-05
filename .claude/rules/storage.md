---
paths:
  - "components-*/**/*pvc*.yaml"
  - "components-*/**/local-storage.yaml"
  - "components-infra/synology-csi/**"
  - "components-infra/nfs-subdir-provisioner/**"
  - "docs/runbooks/storage-rebuild-playbook.md"
---

# Storage (altus + sakaar)

LVMS deviceClasses and disks: `lvms.md`. Backups and restores: `volsync.md`.

- **Default stateful StorageClass is `lvms-vg1`** (local disk via TopoLVM; durability from VolSync + B2). Don't pick a synology-csi class "to be safe": migrating later is expensive.
- **Immutable fields**: `StorageClass.parameters`, `PVC.spec.storageClassName`, `StatefulSet.spec.volumeClaimTemplates`. ArgoCD retries them forever (`Forbidden`/`spec is immutable`).
  - StorageClass: delete it and let it recreate (existing PVs unaffected).
  - PVC/STS: `oc delete statefulset <name>` (doesn't cascade to PVCs), `oc delete pvc <name>`, re-sync. Put a backup/restore around it for real data.
- **VolumeSnapshots are not backups**: they live on the same pool (an LVMS rebuild destroys them), and a thin snapshot keeps its LV alive, wedging LVMCluster teardown. Before any pool change, audit `oc get volumesnapshot -A`, export snapshot-only data elsewhere, and check restic retention still holds a pre-incident point (2026-10-31: influxdb's only pre-wipe copy was a snapshot).

## synology-csi

- **NFS on a multi-homed node**: dynamic exports are ACL'd only to the Node `InternalIP`, not the interface that routes to the NAS. `--node-ip` can't take two IPv4s and MCO blocks overrides. Use `nfs-subdir-external-provisioner` for NFS; synology-csi stays fine for iSCSI/SMB.
- **`location`** must be a top-level DSM Volume (`/volume1`), not a Shared Folder path. Otherwise a misleading `Unable to find location`/`Couldn't find any host available to create Volume`.
- **`synology-smb-storage` is `reclaimPolicy: Retain`**: deleting a PVC leaves PV + share. Teardown: `synoshare --del TRUE <sharename>` on the NAS, then `oc delete pv <name>`.

## synology-iscsi-storage

`reclaimPolicy: Delete` really deletes the DSM LUN; `csi-provisioner` logs `volume deleted` suffice as proof.

- Create at most 1–2 fresh PVCs per sync: concurrent provisioning caused `mke2fs` failures / `MountDevice ... DeadlineExceeded` and one silently corrupt `Bound` LUN.
- Mount-and-write-test every new PVC with a throwaway pod before copying data or scaling the app up.
- **Corruption tell**: every pod mounting it fails `relabel failed ... readdirent ... input/output error`. Fix: scale the app to 0 via git, delete the PVC, let ArgoCD recreate it, test it, restore via `ReplicationDestination` (`copyMethod: Direct`, `destinationPVC: <name>`, `trigger.manual`).
- **Read-only tell** (NAS reboot/upgrade; 2026-11-07, unnoticed for 45 h): pods fail `relabel failed ... read-only file system`, or keep running unable to write.
  - ext4 aborted its journal. `/proc/mounts` still says `rw`, so read `/sys/fs/ext4/<dev>/errors_count` on the node.
  - The LUN is intact and a fresh attach heals it (`fsck -a` + journal replay). A deleted pod's replacement reuses the attached broken device.
  - Deployment: pause selfHeal ("Disabling selfHeal" in `~/projects/infra-ops/.claude/rules/kubernetes-argocd.md`), scale to 0, wait until its VolumeAttachment is gone, scale to 1, re-enable selfHeal.
  - CNPG: annotate the Cluster `cnpg.io/hibernation=on`, wait for the VolumeAttachment to go, set `off`, drop the annotation.
  - The error flood overwrites dmesg: date the outage from container restart ages or Prometheus.
  - Prevention and bulk fix: the infra-ops skill `synology-update` (quiesce before any NAS reboot; its `RECOVERY.md` runs discover → quiesce → resume over all affected workloads).

## local-xandar

- **`local-xandar`** (added 2026-09-30 for influxdb3): `kubernetes.io/no-provisioner` + static `local` PVs on xandar's NVMe, the OpenShift stand-in for Rancher's local-path provisioner. That provisioner is NOT installed; don't try to add it.
- Pre-create host dirs under `/var/mnt/<app>/` with `chcon -R -t container_file_t` (restricted pods get an arbitrary UID + namespace fsGroup).
- With `reclaimPolicy: Retain`, a deleted PVC leaves the PV `Released`, holding the old claim UID in `claimRef`. Remove `claimRef.uid`/`claimRef.resourceVersion` (JSON patch, not merge) before a same-named new PVC can bind.
- VolSync against a local PV needs `copyMethod: Direct` and the cache PVC on the same node. claimRef-pinned pattern: `components-apps/influxdb3/local-storage.yaml`.
