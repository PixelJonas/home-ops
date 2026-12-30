---
name: onboard-app-to-gha-runners
description: Onboard a new GitHub repo to the shared self-hosted GitHub Actions runner infrastructure on Sakaar
---

# Onboard a Repo to the Shared GitHub Actions Runners

Repeatable procedure to give a new GitHub repo self-hosted Actions runners
on Sakaar, using the **shared** GitHub App + namespace + credential design
(consolidated 2026-07-25 — see `docs/journal/altus-to-sakaar-migration.md`
for the history of why this replaced one-App-per-repo).

## Architecture (read this before touching anything)

- **One shared GitHub App** (`palbuddy-sakaar-gha-runners`, installed
  broadly across Jonas's repos) authenticates every runner scale-set —
  do **not** create a new GitHub App for a new repo.
- **One shared namespace** (`arc-runners`) hosts every runner scale-set's
  pods — do **not** create a new namespace.
- **One shared credential Secret** (`gha-runners-github-secret`, in
  `arc-runners`). Its ExternalSecret,
  `components-infra/gha-runners-shared/externalsecret.yaml`, reads the
  OpenBao entry `apps/arc-runners/github-app`, fields `app_id`,
  `installation_id` and `private_key`, through the ClusterSecretStore
  `openbao`. Do **not** create a new OpenBao entry or a new ExternalSecret
  for a new repo.
- **One `RunnerScaleSet` Helm release per repo is still required** — this
  is an unavoidable GitHub constraint, not a gap in the design: a
  personal GitHub account (not an org) can only register self-hosted
  runners at the individual-repo level; there is no personal-account
  equivalent of an org-wide runner group. Each repo's scale-set still
  gets its own `githubConfigUrl`, its own `runnerScaleSetName`, and its
  own min/max scaling profile — only the namespace/App/credential are
  shared.
- The shared ARC controller (`actions-runner-controller`, namespace
  `actions-runner-system`) serves all scale-sets already; nothing to do
  there.

Reference implementation: `components-infra/gha-runner-scale-set-recordbuddy/`
(or any other `components-infra/gha-runner-scale-set-*` dir) — copy the
pattern from whichever is closer to the new repo's needs.

## Prerequisites

1. **Confirm the GitHub App covers the target repo.** Check
   `https://github.com/settings/installations` under Jonas's account →
   `palbuddy-sakaar-gha-runners` → repository access. If it's scoped to
   "Only select repositories," add the new repo there (manual step, needs
   Jonas — GitHub App installation scope isn't something to change via
   API/Terraform in this setup). If it's already set to "All
   repositories," nothing to do here.
2. **Sakaar access**: run `oc-sa sakaar <oc arguments>` to
   check later that things landed. It asks OpenBao for a cluster-admin
   token that ends after 12 hours; see infra-ops `stacks/openbao/README.md`,
   section "Cluster access for agents".
3. Decide the repo's runner scaling profile: `minRunners` (0 if the repo
   is low-traffic and cold-start latency is acceptable; 1+ to keep a warm
   runner), `maxRunners` (upper bound on concurrent jobs).

## Procedure

- [ ] **1. Create the component directory**
  `components-infra/gha-runner-scale-set-<repo>/base/` with three files:

  **`kustomization.yaml`**
  ```yaml
  apiVersion: kustomize.config.k8s.io/v1beta1
  kind: Kustomization

  commonAnnotations:
    argocd.argoproj.io/sync-options: SkipDryRunOnMissingResource=true

  resources:
    - privileged-clusterrolebinding.yaml

  helmCharts:
    - name: gha-runner-scale-set
      repo: oci://ghcr.io/actions/actions-runner-controller-charts
      version: 0.14.2   # match whatever version the other scale-sets are pinned to — check sibling components
      releaseName: arc-runner-set-<repo>
      namespace: arc-runners
      valuesFile: values.yaml
  ```

  **`values.yaml`**
  ```yaml
  githubConfigUrl: "https://github.com/PixelJonas/<repo>"
  githubConfigSecret: gha-runners-github-secret
  runnerScaleSetName: "arc-runner-set-<repo>"
  minRunners: 0
  maxRunners: 10
  controllerServiceAccount:
    namespace: actions-runner-system
    name: arc-gha-rs-controller
  containerMode: {}
  template:
    spec:
      containers:
        - name: runner
          # Use the same sha- tag as the sibling scale-sets (never :latest).
          image: ghcr.io/pixeljonas/sakaar-gha-runner:sha-<current>
          command: ["/home/runner/run.sh"]
          env:
            - name: RUNNER_ALLOW_RUNASROOT
              value: "1"
          securityContext:
            privileged: true
            runAsUser: 0
          resources:
            requests:
              ephemeral-storage: 4Gi
            limits:
              ephemeral-storage: 20Gi
          volumeMounts:
            - name: containers-storage
              mountPath: /var/lib/containers/storage
      volumes:
        # Required: podman's overlay driver needs a real-fs graphroot. Per-pod
        # emptyDir only — never a hostPath shared between runner pods.
        - name: containers-storage
          emptyDir: {}
  ```

  **`privileged-clusterrolebinding.yaml`**
  ```yaml
  kind: ClusterRoleBinding
  apiVersion: rbac.authorization.k8s.io/v1
  metadata:
    name: arc-runner-set-<repo>-privileged
  subjects:
    - kind: ServiceAccount
      name: arc-runner-set-<repo>-gha-rs-no-permission
      namespace: arc-runners
  roleRef:
    apiGroup: rbac.authorization.k8s.io
    kind: ClusterRole
    name: system:openshift:scc:privileged
  ```

  No `namespace.yaml`, no `externalsecret.yaml` — those are shared
  (`components-infra/gha-runners-shared/`) and already deployed.

- [ ] **2. Wire it into ArgoCD** — add an entry to
  `bootstrap/overlays/sakaar/values-infra.yaml`, alongside the other
  `gha-runner-scale-set-*` entries:

  ```yaml
    gha-runner-scale-set-<repo>:
      annotations:
        argocd.argoproj.io/sync-wave: "3"
      destination:
        namespace: arc-runners
      source:
        path: components-infra/gha-runner-scale-set-<repo>/base
  ```

  This is `sakaar`-only — the shared runner infra doesn't exist on
  `local.home` (Altus) and isn't meant to; GitHub Actions runners are
  explicitly a Sakaar-only category (ephemeral/CI workload, not household
  software — see the governing principle in the migration journal).

- [ ] **3. Validate the kustomize build before pushing**
  ```bash
  kustomize build --enable-helm components-infra/gha-runner-scale-set-<repo>/base
  kustomize build --enable-helm bootstrap/overlays/sakaar
  ```

- [ ] **4. Point the target repo's workflows at the new runner** — in
  `<repo>/.github/workflows/*.yaml`, set:
  ```yaml
  runs-on: arc-runner-set-<repo>
  ```
  This must match `runnerScaleSetName` from step 1 exactly.

- [ ] **5. Commit and push home-ops.** ArgoCD's `sakaar` overlay has
  `autoSyncPrune: true` — it picks this up automatically, no manual sync
  needed (though `oc patch application cluster-config-manager -n
  openshift-gitops --type merge -p '{"operation":{"sync":{}}}'` forces an
  immediate refresh if you don't want to wait for the poll interval).

- [ ] **6. Verify live**
  ```bash
  oc-sa sakaar get application gha-runner-scale-set-<repo> -n openshift-gitops \
    -o custom-columns=NAME:.metadata.name,SYNC:.status.sync.status,HEALTH:.status.health.status
  oc-sa sakaar get autoscalingrunnerset -n arc-runners
  ```
  Trigger one real workflow run in the target repo and confirm a runner
  pod actually appears in `arc-runners` and the job completes — don't
  just trust `Synced/Healthy` on the Application, that only confirms the
  scale-set object was created, not that a real job can run on it.

## Common mistakes (from the consolidation history)

- **Don't create a new namespace or a new ExternalSecret.** The whole
  point of this design is one namespace/secret shared across all
  scale-sets — a new per-repo namespace is exactly the anti-pattern that
  was fixed.
- **Don't assume the GitHub App is auto-installed on a new repo** unless
  it's explicitly set to "All repositories." Check first — a scale-set
  with no matching App installation will show `Synced` in ArgoCD but the
  runner will fail to register with GitHub, which only surfaces as a
  confusing auth error in the runner pod's logs, not an ArgoCD sync
  failure. To verify the installation's actual `repository_selection`
  authoritatively (not just trusting the GitHub UI), build a JWT signed
  with the App's private key and call `GET /app/installations` — see the
  migration journal's 2026-07-25 entry for the exact recipe (openssl-based
  JWT construction, no external JWT library needed).
- **A personal GitHub account cannot share one `RunnerScaleSet` across
  repos** — don't try to point a new repo's workflows at an existing
  scale-set name to "save a step." Each repo needs its own scale-set
  object (still cheap — same namespace, same credentials), just not its
  own namespace/App/secret.

## Migrating or retiring a scale-set: never delete its credential secret
## before the old AutoscalingRunnerSet finishes cleanup

If you're moving an *existing* scale-set to a new namespace/secret (or
decommissioning one), **do not remove its old `githubConfigSecret` /
ExternalSecret in the same change that removes the old namespace.** The
ARC controller's `AutoscalingRunnerSet` finalizer needs to call the GitHub
API (using that exact secret) to deregister the runner scale-set and any
outstanding `EphemeralRunner` objects as part of its own cleanup. If the
secret is already gone by the time the finalizer runs — which is exactly
what happens if ArgoCD prunes the old namespace's ExternalSecret/Secret
in the same sync pass as everything else — the controller logs `failed to
resolve app config: failed to get kubernetes secret: "<ns>/<secret>"` on
loop, the finalizer never clears, and the namespace gets stuck
`Terminating` forever. Once a namespace enters `Terminating`, Kubernetes
refuses to create *any* new object in it (including a temporary secret to
unblock the controller), so there is no clean recovery at that point.

Hit exactly this migrating the devland/tax-agent runners to the
shared namespace on 2026-07-25 — all three old namespaces got stuck this
way. Recovery (when the namespace is already `Terminating` and it's too
late to fix cleanly): the actual runner pods and jobs will already have
completed by this point — verify with `oc get pods -n <old-ns>` (should
be empty) before doing anything — then manually strip finalizers from
whatever's left, in this order: any leftover `EphemeralRunner` objects
first, then the `ServiceAccount`/`Role`/`RoleBinding` carrying the
`actions.github.com/cleanup-protection` finalizer, then (if still present)
the `AutoscalingRunnerSet` itself:
```bash
oc patch ephemeralrunner <name> -n <old-ns> --type merge -p '{"metadata":{"finalizers":[]}}'
oc patch serviceaccount <name> -n <old-ns> --type merge -p '{"metadata":{"finalizers":[]}}'
oc patch role.rbac.authorization.k8s.io <name> -n <old-ns> --type merge -p '{"metadata":{"finalizers":[]}}'
oc patch rolebinding.rbac.authorization.k8s.io <name> -n <old-ns> --type merge -p '{"metadata":{"finalizers":[]}}'
oc patch autoscalingrunnerset <name> -n <old-ns> --type merge -p '{"metadata":{"finalizers":[]}}'
```
This unblocks the namespace deletion but skips the GitHub-side API
deregistration — the old runner scale-set may leave a harmless orphaned
"offline" group entry visible in the repo's Settings → Actions → Runners
page, safe to remove manually or ignore.

**The actual fix, to avoid this next time**: ArgoCD prune doesn't
guarantee the old `AutoscalingRunnerSet` gets deleted *before* its
`ExternalSecret`/`Secret` — they're siblings in the same kustomization
output, deleted in whatever order the API server happens to process them.
Don't rely on ordering. Instead, before removing the old namespace from
git at all: manually delete the old `AutoscalingRunnerSet` object first
(`oc delete autoscalingrunnerset <name> -n <old-ns>`), while its secret
still exists, and wait for it to actually disappear (confirms the
finalizer ran successfully and deregistered cleanly via the GitHub API).
Only then remove the old namespace/secret/component from git and let
ArgoCD prune the now-empty shell.
