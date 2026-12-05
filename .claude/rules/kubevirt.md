---
paths:
  - "components-infra/openshift-virtualization/**"
  - "components-infra/knx-ets/**"
  - "components-infra/hogwarts/**"
  - "components-infra/knowhere/**"
---

# KubeVirt / OpenShift Virtualization (altus)

VM disk restores from restic: `docs/runbooks/volsync-restore.md`, "VM disks".

- **USB host passthrough = native HCO field only**: `spec.permittedHostDevices.usbHostDevices` on the HyperConverged CR (GA since CNV 4.17; HCO normalizes it under `spec.virtualization`). NEVER featureGates or `hco.kubevirt.io/jsonpatch`: that combo tainted the cluster (TaintedConfiguration) and forced the 2026 altus reinstall.
  - After the HCO change, `kubevirt.io/<resourceName>` appears in node allocatable once virt-handler's device plugin registers (~1 min).
  - A VM started in that window can wedge in `Insufficient <resource>` FailedScheduling even after allocatable shows 1. Delete the virt-launcher pod to force a fresh schedule.
- **Windows VMs + heterogeneous CPUs: the TSC-frequency pin.** The `windows.11.virtio` preference enables Hyper-V reenlightenment, which makes virt-controller add a `scheduling.node.kubevirt.io/tsc-frequency-<Hz>` nodeSelector pinned to the **lowest native TSC frequency among schedulable nodes** (xandar 3.0GHz on altus).
  - A node carries that label only for its own frequency unless libvirt reports `tsc-scalable=true` (both altus nodes report false), so a VM pinned to another node's frequency is unschedulable.
  - `developerConfiguration.minimumClusterTSCFrequency` is not exposed via HCO.
  - Fix for hardware-pinned VMs (dongle, LVMS): set `spec.template.spec.domain.features.hyperv.reenlightenment.enabled: false` on the VM (VM spec beats the preference). See #877.
- **runStrategy + GitOps**: declare `runStrategy: Halted` in git, add `ignoreDifferences` on `/spec/runStrategy` (values file `extraFields`), and power with `oc patch vm <name> --type merge -p '{"spec":{"runStrategy":"Always"}}'`.
  - `ignoreDifferences` does NOT protect the field during a sync that changes other template fields: that apply resets runStrategy to git's value and halts a running VM. Just start it again.
- **Restoring a VM from a disk tar**:
  - Pre-create the PVCs: root disk Filesystem-mode; the persistent-state PVC needs label `persistent-state-for: <vmname>` (KubeVirt adopts it by label, the exact name is free).
  - Keep `spec.template.spec.domain.firmware.uuid` byte-identical (vTPM/BitLocker).
  - Untar with `tar -xpf --numeric-owner --sparse`. Before first boot, verify `disk.img` owner 107:107 and `swtpm/<firmware-uuid>/tpm2/tpm2-00.permall`.
  - The helper pod needs `anyuid` (chown): grant it to the namespace's default SA, remove it afterwards.
  - Guest-agent `AgentConnected=True` proves BitLocker didn't trip.
- **In-guest config of the knx-ets VM** (Windows 11, ETS6) lives in infra-ops `stacks/knx-ets/`: midgard/windows pattern (WinGet Configure DSC + `mise run knx-ets:windows:*` over SSH). This repo holds only the cluster layer (manifest, USB passthrough, VolSync).
