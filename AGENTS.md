# AGENTS.md (also loaded as CLAUDE.md)

GitOps state for the home OpenShift clusters (altus = `local.home`, sakaar), reconciled by ArgoCD app-of-apps. Secrets reach the clusters through External Secrets Operator (`ClusterSecretStore` → `ExternalSecret` → `Secret`): from OpenBao for sakaar's own apps (store `openbao`), from Doppler for altus and everything both clusters share (`doppler-cluster`). `docs/adding-apps.md` says which and how; never commit a secret value.

**Gitea `jonas/home-ops` is the main repo** (`origin`): branch, PR and merge there. GitHub `PixelJonas/home-ops` (`github`) is a public copy that Gitea overwrites on every push, and what ArgoCD reads; never commit or open a PR there. Everything merged becomes public. Gitea down or mirror stuck: `docs/runbooks/gitea-down.md`.

## Layout and flow

`bootstrap/initial/` installs ArgoCD → `bootstrap/base/` ApplicationSets deploy everything under `components-infra/` and `components-apps/` (cluster values in `bootstrap/overlays/<cluster>/`). Each component is Kustomize: `base/` + overlay; Helm via `helmCharts:`. Sync waves: 1 operators/RBAC, 2 storage/networking, 3+ apps. New apps: `docs/adding-apps.md`.

**Auto-sync with prune is the standard** for every leaf Application. Objects that own data (PVCs, DataVolumes, CNPG Clusters, their Namespace) carry `argocd.argoproj.io/sync-options: Prune=false,Delete=false`; `scripts/check_stateful_guards.py` enforces it.

## Validate

`mise run verify` and nothing heavier: it checks only what the branch changed against `origin/main` (lint, gitleaks, render of the affected build targets). One directory: `./scripts/validate_manifests.sh -d components-apps/<app> -j 2`. CI renders everything; never run the full `validate_manifests.sh`/`--all` locally. `validate_manifests.sh` and `verify.sh` are identical in private-ops: port a change to both.

Tool pins live in `mise.toml` + `mise.lock` (CI installs `--locked`): after a pin change run `mise lock <tool>`, commit both, keep `lockfile_version = 1`.

Tests are earned: a bug that came back (shown failing first) or a guard on something destructive or secret. No wording, mirrored-value or file-existence tests; put one-off proof in the PR body.

## Backup and restore

Runbooks in `docs/runbooks/` (`volsync-restore.md`, `database-restore.md`, `storage-rebuild-playbook.md`, per-app ones). Never leave a VolSync `ReplicationSource`/`ReplicationDestination` with `trigger: {}` (continuous sync), never pipe a dump through `oc exec ... | psql`. No new B2 backup without Jonas's approval.

## Gotchas

- Path-scoped notes in `.claude/rules/` (ArgoCD wrappers, storage, LVMS, VolSync, CNPG, KubeVirt, Gitea runners); other agents read the matching file before changing that area. Live ArgoCD operations, SCCs, etcd load: infra-ops `.claude/rules/kubernetes-argocd.md`.
- **LiteLLM** runs with `STORE_MODEL_IN_DB=true`: `litellm-config.yaml`'s `model_list` is never loaded. Manage models via the Model Management API (`/model/new|update|delete`) or the Admin UI; keep the file to `general_settings`/`litellm_settings`.
- **ingestbuddy** production facts (config, pinned defaults, taxbuddy callback, rollouts): `components-apps/ingestbuddy/README.md`. Grep `ingestbuddy-app.yaml` before renaming an ingestbuddy env key.
- **Renovate** runs self-hosted (Gitea `renovate-config`); never re-enable the Mend app. Don't bump tags Renovate tracks.
- YAML style per `.yamllint`: no `---`, truthy `yes`/`no` allowed. Occasional CLIs (e.g. `pv-migrate`) are `github:` pins in `mise.toml`, never vendored.
