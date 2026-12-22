---
paths:
  - "bootstrap/**"
  - "components-*/**/*-app.yaml"
  - "components-*/**/*-chart.yaml"
---

# ArgoCD wrappers and Applications

Live operations (force a sync, new commit, Helm-chart leaf, disable selfHeal): `~/projects/infra-ops/.claude/rules/kubernetes-argocd.md`.

- **Root wrappers don't prune**: removing an app from `values-apps.yaml` orphans its child. One-off prune after a hard refresh: `oc patch application <wrapper> -n openshift-gitops --type merge -p '{"operation":{"sync":{"revision":"<full-sha>","prune":true}}}'`.
- **A wrapper key must differ from the leaf's `metadata.name`**, or both syncs fight over one object.
- An app re-added to `values-apps.yaml` can be Healthy in < 60 s: don't count on scaling it to 0 before it writes; drop/recreate the DB before a restore (`cnpg.md`).
- Helm charts detecting OpenShift via `.Capabilities` can mis-render during an apiserver outage: pin the toggle (`openshift.enabled: true`).
- **Stateful objects carry `argocd.argoproj.io/sync-options: Prune=false,Delete=false`** (PVCs, DataVolumes, CNPG Clusters, their Namespace); merge into existing sync-options, never `Replace=true`/`Force=true` on them. Opt-outs with a reason: `.github/stateful-guard-optout.txt`; `scripts/check_stateful_guards.py` enforces it. A new chart with a `persistence` block needs a mapping there.
- Retiring a guarded PVC/namespace: remove it from git, final backup, delete it by hand soon (until then the app stays OutOfSync; `compare-options=IgnoreExtraneous` stops the retries).
- A Kustomize overlay inside its own base dir can't reference `../../`: copy the base files (`docs/adding-apps.md`, "The overlay-copy pattern").
