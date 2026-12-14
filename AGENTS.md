# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Repo Is

A GitOps-managed home lab Kubernetes/OpenShift cluster. All cluster state is declared here and reconciled by ArgoCD using the app-of-apps pattern. Secrets are sourced from Doppler via External Secrets Operator and never committed to git.

## Validation

All lint/validation tools are pinned in `mise.toml` — run `mise install` first, then call tools directly or via `mise exec -- <tool>`. `mise.lock` records each tool's version, URL and checksum for linux-x64 and macos-arm64, and CI installs `--locked`, so a pin change without a matching lock fails CI. After changing a pin, run `mise lock <tool>` and commit both files. Keep `lockfile_version = 1` (no `mise lock --upgrade`) until every machine runs mise ≥ 2026.11: an older mise ignores a newer format and rewrites the file.

**Local check: `mise run verify`, nothing heavier.** It checks only what your branch changed against `origin/main` (merge base plus uncommitted and untracked files): yamllint, shellcheck, actionlint/zizmor, hadolint on changed files, gitleaks over the branch, and a render of only the build targets that pull in a changed path (a changed base or template selects its dependents), at most 2 in parallel (`VERIFY_JOBS`), with the hogwarts drill or promtool tests only when their inputs changed. A change to a validator input (`validate_manifests.sh`, `.kube-linter.yaml`, a renderer pin) or a path it can't map renders every top-level target; `VERIFY_FULL=1` forces that. It prints what it ran and skipped. CI renders everything on the PR and `--all` nightly, so don't run the full `validate_manifests.sh` or `--all` locally unless you are debugging the script itself.

```bash
mise run verify                                          # the local check
./scripts/validate_manifests.sh -d components-apps/immich -j 2   # one directory
# CI only: full top-level render (no -d), --all (every directory)
```

`validate_manifests.sh` runs yamllint once over the target tree (`--skip-yamllint` skips it), then per build target: `kustomize build --enable-helm`, kubeconform `-strict` schema validation (upstream Kubernetes schemas plus the datreeio CRDs catalog; CRDs missing from both are ignored), kube-linter (config: `.kube-linter.yaml`), and the stateful-guards check (`scripts/check_stateful_guards.py`: `Prune=false,Delete=false` on objects that own data, see `.claude/rules/argocd.md`; findings are errors; the marker `.github/stateful-guards-report-only` suppresses findings only, so ordinary findings exit 0 and remain nonfatal while every nonzero yq conversion/checker/summary status (including 1) is fatal). Build targets are the top-level kustomizations: a directory that another kustomization under the target pulls in via `resources`/`components`/`bases` is rendered and checked as part of its parent instead (about half as many builds). Dirs with a `.skip_validation` marker are never built and don't count as parents. `--all` builds every directory. Builds run in parallel (`-j N`, default CPU count); targets that render the same `helmCharts` dir run in one worker, since concurrent chart pulls into one `charts/` collide. kubeconform caches schemas in `~/.cache/kubeconform` (`KUBECONFORM_CACHE`; entries older than 7 days are re-fetched), and CI keeps that cache per ISO week. `validate_manifests.sh` and `verify.sh` are identical in private-ops: port a change to both repos.

CI (`.github/workflows/validate-manifests.yaml`, push to `main` + PRs) runs parallel jobs: yamllint, actionlint, zizmor, gitleaks, shellcheck, hadolint, validate-manifests (top-level builds, `--skip-yamllint`), hogwarts-drill, prometheus-rules, and a renovate-config validator (only when `.github/renovate.json5`, `.github/renovate/**` or the workflow file itself changes). A nightly schedule (03:17 UTC) and `workflow_dispatch` run everything in full: validate-manifests with `--all`, the renovate validator unconditionally. Equivalent local hooks live in `.pre-commit-config.yaml` (`pre-commit install`).

**Tests: what earns a permanent one.** Add one for a bug fix with a cheap reproduction (shown failing first), new behaviour at an agreed seam, a mistake seen twice (as a lint or invariant), or a critical guard (leak gates, restore-drill guard rails, destructive-operation and data-safety checks). No permanent test for literal wording, values mirrored from YAML, file existence or duplicates of an existing check; put the one-off proof (command + output) in the PR body. Weakening an assertion, adding a skip or deleting a test needs a reason in the PR, and pruning goes in its own PR.

## Repository Structure

```
bootstrap/
  initial/          # One-time ArgoCD installation manifests
  base/             # App-of-apps ApplicationSets pointing to components-*
  overlays/local.home/  # Cluster-specific values (values-infra.yaml, values-apps.yaml)
components-infra/   # Infrastructure: cert-manager, CSI, monitoring, secrets, RBAC, etc.
components-apps/    # User applications: immich, paperless, n8n, vaultwarden, etc.
scripts/            # validate_manifests.sh and utilities
templates/          # Reusable manifests (e.g., replication destination)
```

## Architecture

**Deployment flow:** `bootstrap/initial/` → ArgoCD is installed → ArgoCD reads `bootstrap/base/` → two ApplicationSets discover and deploy everything under `components-infra/` and `components-apps/`.

**Sync waves** control ordering: wave 1 = core infra (operators, RBAC), wave 2 = storage/networking, wave 3+ = applications. Waves are set via the annotation `argocd.argoproj.io/sync-wave`.

**Each component** follows the same Kustomize pattern: a `base/` with the raw manifests and an `overlays/` (or `kustomization.yaml` at the root) that the ApplicationSet targets. Helm charts are pulled in via `HelmRepository` + `HelmRelease` resources or `kustomization.yaml` `helmCharts:` entries.

**Secrets** flow: Doppler project → External Secrets Operator `ClusterSecretStore` (`doppler-secret-store`) → `ExternalSecret` CRs per component → native Kubernetes `Secret` objects. Never store secret values in this repo.

**Auto-sync with prune is the standard** for every leaf Application, apps and infra alike (`syncPolicy.automated: {selfHeal: true, prune: true}`), consistently on both `local.home` and `sakaar`. Objects that own persistent data (PVCs, DataVolumes, CNPG Clusters, their Namespace) opt out per object with `argocd.argoproj.io/sync-options: Prune=false,Delete=false`.

## Key Technologies

| Tool | Role |
|------|------|
| ArgoCD | GitOps engine, app-of-apps |
| Kustomize | Manifest templating |
| Helm | Upstream chart packaging |
| External Secrets Operator | Pull secrets from Doppler |
| cert-manager | TLS via Let's Encrypt |
| Synology CSI / NFS provisioner | Persistent storage |
| Renovate | Automated dependency PRs |

## Adding New Apps

See **[docs/adding-apps.md](docs/adding-apps.md)** for the full guide covering:
- File/directory structure and kustomization layout
- bjw-s app-template v4.6.2 boilerplate (controllers, service, ingress, persistence)
- OpenShift-specific requirements (ingress class, sync-wave table)
- Pod security: when to add `anyuid` vs `privileged` SCC rolebinding
- Alpine DNS fix for musl-based images
- volsync backup pattern (restic REST server + Backblaze B2) and required Doppler keys

## Backup and restore

Procedures live in `docs/runbooks/`: [volsync-restore.md](docs/runbooks/volsync-restore.md) (one PVC from restic), [database-restore.md](docs/runbooks/database-restore.md) (logical dumps), [storage-rebuild-playbook.md](docs/runbooks/storage-rebuild-playbook.md) (pool rebuild / mass restore), plus app runbooks. Never leave a VolSync `ReplicationSource` or `ReplicationDestination` with `trigger: {}` (that means continuous sync), and never pipe a dump through `oc exec ... | psql`.

## Cluster gotchas

Path-scoped notes live in `.claude/rules/` (ArgoCD wrappers, storage, LVMS, VolSync, CNPG, KubeVirt, Gitea runners). Claude Code loads one when you read a file under its `paths:`; other agents read the matching file before changing that area. Live ArgoCD operations, SCCs and etcd load: infra-ops `.claude/rules/kubernetes-argocd.md`.

## Conventions

- **Kustomize-first:** prefer `kustomization.yaml` overlays over raw YAML duplication.
- **Sync waves:** new infra components should set an appropriate `sync-wave` annotation; apps default to wave 3 or higher.
- **YAML style:** enforced by `.yamllint` — no `document-start` (`---`), line length warnings ignored, truthy values (`yes`/`no`) are allowed.
- **Renovate:** dependency updates are automated; commit messages follow `chore(deps): update …` convention. Do not manually bump image tags that Renovate tracks. Renovate runs self-hosted from the Gitea repo `renovate-config` (infra-ops `docs/agents/renovate-single-instance-2026-09-24.md`) as the GitHub App `janz-renovate`; never re-enable the Mend Renovate app (two instances fight over branches). Config is the shared preset `.github/renovate/base.json5`, which private-ops extends too. Updates wait 3 days (majors 7) before a branch exists; new branches appear on Saturdays. Minor/patch updates are PR-automerged (GitHub auto-merge as soon as the required checks pass); majors wait for review. `main` branch protection deliberately does not require branches to be up to date ("strict" off since 2026-11-03): with it on, every Renovate PR sits `BEHIND` on a busy `main` and auto-merge never fires. Don't re-enable it.
- **Secret scanning:** `.gitleaks.toml` defines patterns; never commit keys, tokens, or kubeconfigs (see `.gitignore`).
- **Occasional CLI tools** (e.g. `pv-migrate` for PV migrations) are declared in `mise.toml` via the `github:` backend with a pinned version (Renovate bumps it), rather than vendored as binaries — run via `mise exec -- <tool>` or `mise install` to fetch them. Lint/validation tools (kustomize, helm, kubeconform, kube-linter, yamllint, shellcheck, gitleaks, hadolint, actionlint, zizmor) are also pinned there via the `aqua:`/`pipx:` backends.

## ingestbuddy

Production facts the ingestbuddy repo no longer carries (it's going public). Details and secrets: `components-apps/ingestbuddy/README.md`.

- **Deployment:** Altus (`local.home`) only, from `components-apps/ingestbuddy/`: ArgoCD Application `ingestbuddy-app` (app-template; controllers `api`, `worker`, `valkey`) and the CNPG Cluster `ingestbuddy-db` as its Postgres.
- **Config:** prod's `ingestbuddy.yaml` is `config/ingestbuddy.yaml`, the `ingestbuddy-config` ConfigMap, mounted at `/config` in api and worker (`INGESTBUDDY_CONFIG=/config/ingestbuddy.yaml`). A model or role change for prod is an edit there. The ConfigMap has no hash suffix, so an edit doesn't roll the pods: restart api and worker after it syncs (README, "Config file"). Its `llm` endpoint expands `LITELLM_BASE_URL`/`LITELLM_API_KEY` from env.
- **Pinned defaults:** `ingestbuddy-app.yaml` pins the behaviour from before ingestbuddy's public defaults flipped, identically on api and worker: `PLUGINS_PAPERLESS_WRITEBACK_MODE=apply`, `PLUGINS_PAPERLESS_TITLE_POLICY=always`, the tags `ingestbuddy:eingang`/`ingestbuddy:verarbeitet`/`ingestbuddy:duplicate`, `OCR_LANG=de`, `PROMPT_LOCALE=de`, plus `PLUGINS_PAPERLESS_WRITEBACK_FIELDS` and the qdrant `PHYSICAL_COLLECTION`/`DENSE_SIZE`. A default change in ingestbuddy never reaches prod; a renamed or dropped key does, so grep this file before renaming one. ingestbuddy's golden boot test (`plugins/paperless/tests/test_golden_boot.py`) mirrors these env names.
- **Model chains** (`config/ingestbuddy.yaml`): `enrichment` is kimi-k3.1 → claude-sonnet-5; `tax_extraction` is claude-sonnet-5 only (`require_pii_ok`, no fallbacks); `embedding` is bge-m3 alone. The leftover `vehicle_extraction` role is declared by no plugin and logs one WARNING per boot.
- **taxbuddy:** the webhook instance `taxbuddy` (`PLUGINS_WEBHOOK_INSTANCES__TAXBUDDY__*`) is the one gated on tax metadata (`requires_namespace: tax`; `machinery_tags: reviewed`). Its url is taxbuddy's `POST /intake/ingestbuddy`, which also receives the re-OCR callbacks: ingestbuddy picks the instance whose url equals the request's `callback_url` exactly, so taxbuddy's `INGESTBUDDY_REOCR_CALLBACK_URL` (`components-apps/taxbuddy/taxbuddy-app.yaml`) must stay byte-identical. Keep the instance name `taxbuddy` (sink-dispatch history). The old taxbuddy plugin is gone: `PLUGINS_TAXBUDDY_ENABLED` fails the boot.
- **Paperless tags and workflows** for prod come from `components-apps/paperless`'s `paperless-workflows-apply` Job (`workflows/apply.py`); ingestbuddy's `ingestbuddy setup paperless-workflow` is a port of it, not run here.
- **Switching the qdrant physical collection** (ingestbuddy `docs/operations.md`, "Switching the physical collection"): run steps (1) to (3) as one-off Kubernetes Jobs with the worker image and env plus `PLUGINS_QDRANT_PHYSICAL_COLLECTION=<new>`; step (4) is that pin on both controllers in `ingestbuddy-app.yaml` and a rollout. A new embedding model is an edit to the ConfigMap's `llm` section.
- **Images and rollouts:** release-image upgrades use manually reviewed, grouped home-ops PRs that pin the api and worker tag+digest in `ingestbuddy-app.yaml` and the same api tag+digest in `migration-job.yaml`. The legacy `release.yml` job `bump-home-ops` and its `renovate-manual/ingestbuddy` branch remain only until E7 retires them; its auto-merge is not the release-image rollout mechanism. A rollout kills in-flight re-OCR: before the manual merge, check that `jobs:reocr`'s StartedJobRegistry is empty and Valkey is healthy. The manifests depend on ingestbuddy module paths: the worker probes run `python3 -m pipeline_worker.healthcheck`, and the migration Job imports `ingest_core.migrations`.
- **CI runners:** ingestbuddy's CI and release jobs run on sakaar's ARC runner scale set `components-infra/gha-runner-scale-set-ingestbuddy/` (`runnerScaleSetName: arc-runner-set-ingestbuddy`, namespace `arc-runners`) while the repo is private, and on `ubuntu-24.04` once it's public.

## Common Errors to Avoid

- The LiteLLM deployment (`components-apps/litellm/`) runs with `STORE_MODEL_IN_DB=true` (set in `litellm-app.yaml`) — the git-tracked `litellm-config.yaml`'s `model_list` is **not** loaded into the running proxy at all; confirmed live by editing it and finding `/v1/models` unchanged. Manage models via LiteLLM's Model Management API (`POST /model/new`, `/model/update`, `/model/delete`) or the Admin UI's Models page instead. Keep `litellm-config.yaml` limited to `general_settings`/`litellm_settings`.
