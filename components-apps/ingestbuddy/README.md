# ingestbuddy

Unified document-ingestion pipeline (repo: `PixelJonas/ingestbuddy`). ArgoCD
Application `ingestbuddy-app` (bjw-s app-template) with controllers `api`
(FastAPI intake, `ingestbuddy-api` image), `worker` (RQ consumer,
`ingestbuddy-worker` image), and `valkey`. Deliberately no `agent-runtime` or
`web-ui` controller (infra-ops#61) — those stay taxbuddy's until a later
cutover phase.

Deployment layout is a verbatim mirror of `components-apps/taxbuddy/`'s
two-level pattern: namespace (wave 0), RBAC/ExternalSecrets (wave 30), CNPG
`ingestbuddy-db` (wave 100), migration Job (wave 105), the app-template
Application (wave 111), registered in
`bootstrap/overlays/local.home/values-apps.yaml` (wave 300). Altus
(`local.home`) only — this stack (docling-serve, litellm, qdrant, taxbuddy)
has no Sakaar presence.

## Config file (ingestbuddy#63 D4)

`config/ingestbuddy.yaml` is this deployment's ingestbuddy config: LLM
endpoints, models and role chains, plus the commented defaults. It becomes
the `ingestbuddy-config` ConfigMap (wave 30), which is mounted at `/config` in
the api and worker. `INGESTBUDDY_CONFIG=/config/ingestbuddy.yaml` points at
it. Once D4 lands in ingestbuddy, the images carry only a generic example,
so this file is the one that counts. Env vars still override it (the `PLUGINS_*` and core keys in
`ingestbuddy-app.yaml`).

The pods read the file once, at boot, and an edit doesn't restart them. After
the edit has synced, run
`oc rollout restart deploy/ingestbuddy-app-api deploy/ingestbuddy-app-worker -n ingestbuddy`.

## NFS scan inbox (ingestbuddy#9)

Scans go to `\\statesman\configs\paperless\consume\inbox` (NAS path
`/volume1/configs/paperless/consume/inbox`). Layout of the share:

| NAS path (under `/volume1/configs/paperless/consume/`) | Consumer |
|---|---|
| `inbox/` | ingestbuddy `api` NFS poller (general scans) |
| `inbox/vehicle/` | ingestbuddy `api` NFS poller, vehicle domain |
| `legacy/` | Paperless consume dir (`/consume` via `subPath: legacy`); expected to stay empty, Paperless' folder watcher is disabled |

`ingestbuddy-inbox-pvc.yaml` is a static NFS PV (`pv-ingestbuddy-inbox`,
`nfs-custom`, Retain) pre-bound to PVC `nfs-ingestbuddy-inbox`, mounted at
`/inbox` on the `api` controller only (`NFS_INBOX_PATH=/inbox`,
`NFS_POLL_INTERVAL_SECONDS` default). The poller reads top-level files,
enqueues each as a bundle with `intake_source: nfs`, then deletes the file;
the worker uploads the result to Paperless, tagged `ingestbuddy:verarbeitet`.
The directories are `1000:1000`, mode `0777` (the api runs as uid 1000).

## Wiring notes

- **`PLUGINS_WEBHOOK_INSTANCES__TAXBUDDY__URL`** (worker env) points at
  taxbuddy's in-cluster `ingestion-api` `POST /intake/ingestbuddy`, which
  also receives the re-OCR callbacks. A failed delivery is recorded per
  bundle as a failed sink dispatch, not a worker crash.
- **`TAXBUDDY_WEBHOOK_SECRET`** (`external-ingestbuddy-credentials.yaml`,
  OpenBao entry `shared/ingestbuddy-taxbuddy/hooks#webhook_secret`) signs the deliveries
  (Standard Webhooks HMAC, ingestbuddy ADR-0009). taxbuddy's
  `INGESTBUDDY_INTAKE_SECRET` reads the same OpenBao entry.
- **Release images and rollouts** use manually reviewed, grouped home-ops PRs:
  each one updates the `api` and `worker` tag+digest pins in
  `ingestbuddy-app.yaml` and the api image in `migration-job.yaml` together.
  The legacy `release.yml` job `bump-home-ops` remains only until E7 retires
  it; its auto-merge is not the release-image rollout mechanism. A
  rollout waits for the worker's running job (up to 2 hours). Check before
  the manual merge that Valkey is healthy.
- **`migration-job.yaml`** runs alembic inline against the installed
  `ingest_core.migrations` package. ingestbuddy now ships
  `ingestbuddy migrate` (`python -m ingest_core.migrate`), which does the
  same; the Job hasn't been switched to it.

## Backup (OpenBao via ESO)

`backup/database/` is `templates/psql-backup` + `templates/volsync/rest`
only — **no Backblaze/B2** (infra-ops#61); the CNPG Postgres holds the
documents (original bytes live in `ingest.bundles.original_file` bytea, no
object storage). New OpenBao entry `shared/backup/local#INGESTBUDDY_DATABASE_REST_REPO_LOCAL`;
shared `RESTIC_PASSWORD` reused (same as every other app's REST backup).

`backup/valkey/` backs up the Valkey queue PVC `ingestbuddy-app` (RQ jobs,
including failed/DLQ history). infra-ops#61 originally treated Valkey as an
ephemeral queue; that was reversed on 2026-11-01 (backup strategy D6): the
failed/DLQ history is kept. `valkey-server --appendonly yes`, so a
crash-consistent `lvms-vg1` CSI snapshot is a loadable AOF. REST repo only
(`INGESTBUDDY_VALKEY_REST_REPO_LOCAL`), Tier B retention, 01:50 UTC. The
namespace enables VolSync privileged movers (the files are uid 999, mode
0600; no mover fsGroup), which also applies to `database-backup`.

## Network policy

`networkpolicy.yaml` only restricts ingress:

| Pod | Port | Who may connect |
|---|---|---|
| api | 8000 | this namespace; `taxbuddy` (agent-runtime re-OCR); `paperless` (intake webhook); the monitoring policy group (`/metrics`) |
| valkey | 6379 | ingestbuddy's own pods only |

Egress, the worker and the CNPG pods are not covered. A new caller of the API
from another namespace needs a `from` entry here, or its connection times
out.

## Secrets

| Key | Purpose |
|-----|---------|
| none, generated in the cluster | CNPG `ingestbuddy-db` password, replaced every 90 days (`generator-ingestbuddy-db-password.yaml`); in `ingestbuddy-db-app-secret` as `password` and `uri` |
| `INGESTBUDDY_GHCR_PULL_TOKEN` | GHCR pull secret for `ghcr.io/pixeljonas/ingestbuddy-api` and `ghcr.io/pixeljonas/ingestbuddy-worker` |
| `INGESTBUDDY_PAPERLESS_WEBHOOK_SECRET` | Verifies incoming Paperless webhook calls: `ingestbuddy-credentials`/`PAPERLESS_WEBHOOK_SECRET`, consumed by the `api` controller as `PLUGINS_PAPERLESS_WEBHOOK_SECRET` (checked against the `x-paperless-webhook-secret` header, ingestbuddy#9); the same OpenBao entry is injected into the Paperless intake workflow by `components-apps/paperless`'s `paperless-workflows-apply` Job |
| `INGESTBUDDY_DOCLING_SERVE_API_KEY` | docling-serve auth. **Same value as `TAXBUDDY_DOCLING_SERVE_API_KEY`** — docling-serve's own `DOCLING_SERVE_API_KEY` env is a single shared value the server checks against (upstream docling-serve has no multi-key support), so this must stay byte-for-byte identical to whatever `docling-serve-credentials`/`DOCLING_SERVE_API_KEY` actually holds. |
| `INGESTBUDDY_LITELLM_KEY` | ingestbuddy's own LiteLLM virtual key |
| `INGESTBUDDY_API_TOKEN` | Bearer token of pipeline_api's `api` scope (`ingestbuddy-credentials`/`API_TOKEN`, api only; ingestbuddy ADR-0008): `POST /v1/documents`, `GET /v1/search` and every plugin route. At least 32 characters and distinct from `REOCR_SHARED_SECRET`/`OCR_QUEUE_ADMIN_SECRET`, or the api refuses to boot. No in-cluster caller; unset, those routes answer 503. |
| `shared/ingestbuddy-queue/api#token` | Bearer token of pipeline_api's `external_queue` scope (`ingestbuddy-credentials`/`EXTERNAL_QUEUE_TOKEN`, api only): `PUT /v1/external-queues/actual-categoriser`. actual-categoriser reads the same entry. Unset, that route answers 503. |
| `INGESTBUDDY_DATABASE_REST_REPO_LOCAL` | restic REST repo for the Postgres backup |
| `INGESTBUDDY_VALKEY_REST_REPO_LOCAL` | restic REST repo for the Valkey queue PVC backup |
| `INGESTBUDDY_PAPERLESS_PUBLIC_URL` | External Paperless route, used only to build human-clickable doc links (`TaxbuddySink.doc_url`) — copy of `TAXBUDDY_PAPERLESS_URL`'s value |
| `TAXBUDDY_INGESTBUDDY_WEBHOOK_SECRET` | Signs deliveries to taxbuddy; see "Wiring notes" above |
| `PAPERLESS_API_TOKEN` | Shared, app-neutral (infra-ops#61) — same value as `TAXBUDDY_PAPERLESS_TOKEN`; taxbuddy migrates to this key at cutover (#9) and `TAXBUDDY_PAPERLESS_TOKEN` retires |
| `QDRANT_API_KEY` | Shared — the one QDrant instance's one API key (`components-apps/qdrant`) |

## Production facts (moved from home-ops AGENTS.md)

Production facts the ingestbuddy repo no longer carries (it's going public).

- **Deployment:** Altus (`local.home`) only, from `components-apps/ingestbuddy/`: ArgoCD Application `ingestbuddy-app` (app-template; controllers `api`, `worker`, `valkey`) and the CNPG Cluster `ingestbuddy-db` as its Postgres.
- **Config:** prod's `ingestbuddy.yaml` is `config/ingestbuddy.yaml`, the `ingestbuddy-config` ConfigMap, mounted at `/config` in api and worker (`INGESTBUDDY_CONFIG=/config/ingestbuddy.yaml`). A model or role change for prod is an edit there. The ConfigMap has no hash suffix, so an edit doesn't roll the pods: restart api and worker after it syncs (README, "Config file"). Its `llm` endpoint expands `LITELLM_BASE_URL`/`LITELLM_API_KEY` from env.
- **Pinned defaults:** `ingestbuddy-app.yaml` pins the behaviour from before ingestbuddy's public defaults flipped, identically on api and worker: `PLUGINS_PAPERLESS_WRITEBACK_MODE=apply`, `PLUGINS_PAPERLESS_TITLE_POLICY=always`, the tags `ingestbuddy:eingang`/`ingestbuddy:verarbeitet`/`ingestbuddy:duplicate`, `OCR_LANG=de`, `PROMPT_LOCALE=de`, plus `PLUGINS_PAPERLESS_WRITEBACK_FIELDS` and the qdrant `PHYSICAL_COLLECTION`/`DENSE_SIZE`. A default change in ingestbuddy never reaches prod; a renamed or dropped key does, so grep this file before renaming one. ingestbuddy's golden boot test (`plugins/paperless/tests/test_golden_boot.py`) mirrors these env names.
- **Model chains** (`config/ingestbuddy.yaml`): `enrichment` is kimi-k3.1 → claude-sonnet-5; `tax_extraction` is claude-sonnet-5 only (`require_pii_ok`, no fallbacks); `embedding` is bge-m3 alone. The leftover `vehicle_extraction` role is declared by no plugin and logs one WARNING per boot.
- **taxbuddy:** the webhook instance `taxbuddy` (`PLUGINS_WEBHOOK_INSTANCES__TAXBUDDY__*`) is the one gated on tax metadata (`requires_namespace: tax`; `machinery_tags: reviewed`). Its url is taxbuddy's `POST /intake/ingestbuddy`, which also receives the re-OCR callbacks: ingestbuddy picks the instance whose url equals the request's `callback_url` exactly, so taxbuddy's `INGESTBUDDY_REOCR_CALLBACK_URL` (`components-apps/taxbuddy/taxbuddy-app.yaml`) must stay byte-identical. Keep the instance name `taxbuddy` (sink-dispatch history). The old taxbuddy plugin is gone: `PLUGINS_TAXBUDDY_ENABLED` fails the boot.
- **Paperless tags and workflows** for prod come from `components-apps/paperless`'s `paperless-workflows-apply` Job (`workflows/apply.py`); ingestbuddy's `ingestbuddy setup paperless-workflow` is a port of it, not run here.
- **Switching the qdrant physical collection** (ingestbuddy `docs/operations.md`, "Switching the physical collection"): run steps (1) to (3) as one-off Kubernetes Jobs with the worker image and env plus `PLUGINS_QDRANT_PHYSICAL_COLLECTION=<new>`; step (4) is that pin on both controllers in `ingestbuddy-app.yaml` and a rollout. A new embedding model is an edit to the ConfigMap's `llm` section.
- **Images and rollouts:** release-image upgrades use manually reviewed, grouped home-ops PRs that pin the api and worker tag+digest in `ingestbuddy-app.yaml` and the same api tag+digest in `migration-job.yaml`. The legacy `release.yml` job `bump-home-ops` and its `renovate-manual/ingestbuddy` branch remain only until E7 retires them; its auto-merge is not the release-image rollout mechanism. A rollout waits for the worker's running job (up to 2 hours); check before the manual merge that Valkey is healthy. The manifests depend on ingestbuddy module paths: the worker probes run `python3 -m pipeline_worker.healthcheck`, and the migration Job imports `ingest_core.migrations`.
- **CI runners:** ingestbuddy's CI and release jobs run on sakaar's ARC runner scale set `components-infra/gha-runner-scale-set-ingestbuddy/` (`runnerScaleSetName: arc-runner-set-ingestbuddy`, namespace `arc-runners`) while the repo is private, and on `ubuntu-24.04` once it's public.
