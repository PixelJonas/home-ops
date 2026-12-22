---
paths:
  - "components-*/**/*pvc*.yaml"
  - "components-*/**/local-storage.yaml"
  - "components-infra/synology-csi/**"
  - "components-infra/nfs-subdir-provisioner/**"
  - "docs/runbooks/storage-rebuild-playbook.md"
---

# Storage (altus + sakaar)

- **Default stateful StorageClass is `lvms-vg1`**; don't pick a synology-csi class "to be safe".
- **Immutable**: `StorageClass.parameters`, `PVC.spec.storageClassName`, STS `volumeClaimTemplates` (ArgoCD retries forever). StorageClass: delete and let it recreate. PVC/STS: delete the STS (no cascade) and PVC, re-sync, with backup/restore around real data.
- **VolumeSnapshots are not backups** (same pool; they also wedge LVMCluster teardown). Before any pool change, audit `oc get volumesnapshot -A` and confirm restic holds a pre-change point.
- synology-csi: use `nfs-subdir-external-provisioner` for NFS (dynamic exports are ACL'd to the node InternalIP only). `location` must be `/volume1`. `synology-smb-storage` is `Retain`: teardown `synoshare --del TRUE <share>`, then `oc delete pv`.

## synology-iscsi-storage

`reclaimPolicy: Delete` really deletes the DSM LUN.

- At most 1–2 fresh PVCs per sync (concurrent provisioning corrupted a `Bound` LUN); write-test each new PVC with a throwaway pod before using it.
- **Corruption tell**: `relabel failed ... input/output error`. Scale to 0 via git, delete the PVC, let it recreate, test, restore via RD (`copyMethod: Direct`).
- **Read-only tell** (after a NAS reboot): `relabel failed ... read-only file system`, or writes silently fail; `/proc/mounts` still says `rw`, read `/sys/fs/ext4/<dev>/errors_count`. A fresh attach heals it: Deployment: disable selfHeal, scale 0, wait for the VolumeAttachment to go, scale 1, re-enable. CNPG: `cnpg.io/hibernation=on`, wait, `off`. Bulk fix and prevention: infra-ops skill `synology-update`.

## local-xandar

- Static `local` PVs on xandar's NVMe (no provisioner; don't add local-path). Pre-create `/var/mnt/<app>/` with `chcon -R -t container_file_t`.
- A `Released` PV needs `claimRef.uid`/`resourceVersion` removed (JSON patch) before a same-named PVC binds. VolSync needs `copyMethod: Direct` and the cache on the same node (`components-apps/influxdb3/local-storage.yaml`).
