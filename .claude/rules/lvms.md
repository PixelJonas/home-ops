---
paths:
  - "components-infra/lvm-operator/**"
  - "components-infra/lvms-fstrim/**"
---

# LVMS

Pool rebuild and mass restore: `docs/runbooks/storage-rebuild-playbook.md`.

- A deviceClass without `nodeSelector` runs vg-manager on every node; LVMCluster fails if any node can't build the VG. New disk-bearing nodes get a new deviceClass.
- The webhook blocks adding a `nodeSelector` to an existing deviceClass. Workaround in ONE shell command with an `EXIT` trap: label the LVMCluster `lvms.bypass-webhook=true`, set the OLM webhook's `objectSelector` to `DoesNotExist` on it, patch, restore `objectSelector: {}`, drop the label; then remove leftover finalizers with a JSON-patch `test` op.
- **`deviceSelector.paths` must be `/dev/disk/by-id/...`**. Changing paths live is safe only if every link resolves to a current PV (an unmatched PV is `vgreduce`d): check `readlink -f` against `pvs` first.
