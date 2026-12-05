---
paths:
  - "components-infra/lvm-operator/**"
  - "components-infra/lvms-fstrim/**"
---

# LVMS

VolumeSnapshots and pool changes: `storage.md`. Pool rebuild and mass restore: `docs/runbooks/storage-rebuild-playbook.md`.

- **A deviceClass without `nodeSelector` runs vg-manager on every node**, and LVMCluster goes `Failed` if any node can't build the VG (disk-less workers).
- **The webhook blocks adding a `nodeSelector` to an existing deviceClass** (`NodeSelector can not be changed`). Procedure used (the alternative is to delete all `lvms-vg1` PVCs and restore):
  1. Commit the selector first (`kubernetes.io/hostname In [<node>]`, not a custom label).
  2. In ONE shell command with an `EXIT` trap: label the LVMCluster `lvms.bypass-webhook=true`, set the OLM `validatingwebhookconfiguration vlvmcluster.kb.io-*` `webhooks[0].objectSelector` to `DoesNotExist` on that label, `oc patch` the LVMCluster, restore `objectSelector: {}`, drop the label.
  3. Remove the leftover finalizers (`cleanup.vgmanager.node.topolvm.io/<node>` on LVMVolumeGroup `vg1`; `delete-protection.lvm.openshift.io` on `lvmvolumegroupnodestatus/<node>`) with a JSON-patch `test` op guarding the exact entry.
- **New disk-bearing nodes get a *new* deviceClass** with its own nodeSelector (allowed).
- **`deviceSelector.paths` must be `/dev/disk/by-id/...`**: kernel names (`sda`/`sdb`) swap between boots.
  - Changing paths live is safe only if every link resolves to a current PV: an existing PV matching no path is `vgreduce`d.
  - Before merging, check `readlink -f` of each link against `pvs` on the node.
