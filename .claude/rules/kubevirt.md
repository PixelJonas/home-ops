---
paths:
  - "components-infra/openshift-virtualization/**"
  - "components-infra/knx-ets/**"
  - "components-infra/hogwarts/**"
  - "components-infra/knowhere/**"
---

# KubeVirt / OpenShift Virtualization (altus)

VM disk restores: `docs/runbooks/volsync-restore.md`, "VM disks".

- **USB host passthrough = native HCO `spec.permittedHostDevices.usbHostDevices` only.** NEVER featureGates or `hco.kubevirt.io/jsonpatch`: that tainted the cluster and forced a reinstall. A VM stuck `Insufficient <resource>` after the change: delete its virt-launcher pod.
- **Windows VMs pin to the lowest TSC frequency among nodes** (Hyper-V reenlightenment). For hardware-pinned VMs set `spec.template.spec.domain.features.hyperv.reenlightenment.enabled: false`.
- **runStrategy**: `Halted` in git + `ignoreDifferences` on `/spec/runStrategy`; power via `oc patch vm <name> --type merge -p '{"spec":{"runStrategy":"Always"}}'`. A sync changing other template fields still halts a running VM: start it again.
- **Restore from a disk tar**: root disk Filesystem-mode; persistent-state PVC labelled `persistent-state-for: <vm>`; keep `firmware.uuid` byte-identical (vTPM/BitLocker); `tar -xpf --numeric-owner --sparse`, check `disk.img` 107:107 and the `swtpm/<uuid>` state before first boot; `anyuid` for the helper only while needed.
- In-guest config of the knx-ets VM lives in infra-ops `stacks/knx-ets/`.
