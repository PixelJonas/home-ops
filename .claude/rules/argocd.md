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
- **Stateful objects carry `argocd.argoproj.io/sync-options: Prune=false,Delete=false`** (D8, 2026-12-06): PVCs (raw, `templates/psql-backup`, helm `persistence.<key>.annotations`), DataVolumes, CNPG `Cluster`s and the Namespace that holds them. `Prune=false` stops a rename, refactor or move between apps from pruning the data; `Delete=false` stops an app deletion (every wrapper has the cascade finalizer). Deleting a Namespace deletes everything in it regardless of the children's annotations, hence the Namespace guard. Merge into existing sync-options, never `Replace=true`/`Force=true` on them. `helm.sh/resource-policy: keep` (and app-template `retain: true`) count as `Delete=false` only.
  - Opt-outs with a reason: `.github/stateful-guard-optout.txt`. Check: `scripts/check_stateful_guards.py`, run per render target by `validate_manifests.sh`; findings fail it (strict since the D8 flip), stale opt-outs too after a full run. The marker `.github/stateful-guards-report-only` suppresses findings only: ordinary findings exit 0 and remain nonfatal, while every nonzero yq conversion/checker/summary status (including 1) is fatal. A new chart with a `persistence` block needs a mapping there.
  - Retiring a guarded PVC/namespace: remove it from git, then delete it by hand after a final backup; the app stays OutOfSync ("requires pruning") until then, and selfHeal keeps starting a no-op sync for it (`PruneSkipped`, ~1 s, no history entry), backing off 2 s × 3ⁿ up to every 5 min (controller default `--self-heal-backoff-cap-seconds 300`; scratch-app probe 2026-12-09). Delete it soon after the merge; if it has to wait, `oc annotate` it `argocd.argoproj.io/compare-options=IgnoreExtraneous`: the app turns Synced and the retries stop, while the resource tree still shows `requiresPruning`.
- **A Kustomize overlay inside its own base dir can't reference `../../`** (cycle detection): copy the base files into the overlay. Pattern and drift caveat: `docs/adding-apps.md`, "The overlay-copy pattern".
