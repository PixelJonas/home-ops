---
paths:
  - "bootstrap/**"
  - "components-*/**/*-app.yaml"
  - "components-*/**/*-chart.yaml"
---

# ArgoCD wrappers and Applications

Live ArgoCD operations (force a sync, pick up a new commit, sync a Helm-chart leaf, disable selfHeal) are in `~/projects/infra-ops/.claude/rules/kubernetes-argocd.md`.

- **Root wrappers don't prune** (`cluster-config-manager`/`cluster-private-manager` have `prune: false`): removing an app from `values-apps.yaml` orphans its child Application.
  - One-off prune (after hard-refresh): `oc patch application <wrapper> -n openshift-gitops --type merge -p '{"operation":{"sync":{"revision":"<full-sha>","prune":true}}}'`.
  - The cascade delete can take minutes for a namespace with many PVCs/CronJobs. Intervene only if `Namespace.status.phase` never reaches `Terminating`; leaf Applications vanishing before their Deployments/PVCs is normal ordering.
- **Wrapper key must differ from the leaf's `metadata.name`**: a `values-infra.yaml`/`values-apps.yaml` key equal to an embedded leaf Application's name makes both syncs fight over one object. The parent stays `OutOfSync` and the leaf flaps create/delete (workload unaffected). Rename the wrapper key (e.g. `nfs-subdir-provisioner` → `nfs-subdir`).
- **An app re-added to `values-apps.yaml` can be Synced/Healthy in <60 s**: don't count on scaling it to 0 before it writes data. The real safety is the drop/recreate-DB step before a restore (`cnpg.md`).
- **Helm charts that detect OpenShift via `.Capabilities.APIVersions` can mis-render during an apiserver outage**: gitea emitted `runAsUser: 1000`, rejected by every SCC → Degraded. After an outage, diff old vs new ReplicaSet pod templates before suspecting the app. Pin such toggles (`openshift.enabled: true`, #685).
- **A Kustomize overlay inside its own base dir can't reference `../../`** (cycle detection): copy the base files into the overlay. Pattern and drift caveat: `docs/adding-apps.md`, "The overlay-copy pattern".
