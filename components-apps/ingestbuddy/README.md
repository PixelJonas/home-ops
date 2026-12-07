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
the edit has synced, check that the queues are idle (`jobs:reocr`
StartedJobRegistry empty), then run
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
  Doppler key `TAXBUDDY_INGESTBUDDY_WEBHOOK_SECRET`) signs the deliveries
  (Standard Webhooks HMAC, ingestbuddy ADR-0009). taxbuddy's
  `INGESTBUDDY_INTAKE_SECRET` reads the same Doppler key.
- **Release images and rollouts** use manually reviewed, grouped home-ops PRs:
  each one updates the `api` and `worker` tag+digest pins in
  `ingestbuddy-app.yaml` and the api image in `migration-job.yaml` together.
  The legacy `release.yml` job `bump-home-ops` remains only until E7 retires
  it; its auto-merge is not the release-image rollout mechanism. Before the
  manual merge, check that `jobs:reocr`'s StartedJobRegistry is empty and
  Valkey is healthy, because a rollout kills in-flight re-OCR.
- **`migration-job.yaml`** runs alembic inline against the installed
  `ingest_core.migrations` package. ingestbuddy now ships
  `ingestbuddy migrate` (`python -m ingest_core.migrate`), which does the
  same; the Job hasn't been switched to it.

## Backup (Doppler `homelab`/`home` via ESO)

`backup/database/` is `templates/psql-backup` + `templates/volsync/rest`
only — **no Backblaze/B2** (infra-ops#61); the CNPG Postgres holds the
documents (original bytes live in `ingest.bundles.original_file` bytea, no
object storage). New Doppler key `INGESTBUDDY_DATABASE_REST_REPO_LOCAL`;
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
| `INGESTBUDDY_POSTGRES_PASSWORD` | CNPG `ingestbuddy-db` password; templated into `ingestbuddy-db-connection`'s `uri` |
| `INGESTBUDDY_GHCR_PULL_TOKEN` | GHCR pull secret for `ghcr.io/pixeljonas/ingestbuddy-api` and `ghcr.io/pixeljonas/ingestbuddy-worker` |
| `INGESTBUDDY_PAPERLESS_WEBHOOK_SECRET` | Verifies incoming Paperless webhook calls: `ingestbuddy-credentials`/`PAPERLESS_WEBHOOK_SECRET`, consumed by the `api` controller as `PLUGINS_PAPERLESS_WEBHOOK_SECRET` (checked against the `x-paperless-webhook-secret` header, ingestbuddy#9); the same Doppler key is injected into the Paperless intake workflow by `components-apps/paperless`'s `paperless-workflows-apply` Job |
| `INGESTBUDDY_DOCLING_SERVE_API_KEY` | docling-serve auth. **Same value as `TAXBUDDY_DOCLING_SERVE_API_KEY`** — docling-serve's own `DOCLING_SERVE_API_KEY` env is a single shared value the server checks against (upstream docling-serve has no multi-key support), so this must stay byte-for-byte identical to whatever `docling-serve-credentials`/`DOCLING_SERVE_API_KEY` actually holds. |
| `INGESTBUDDY_LITELLM_KEY` | ingestbuddy's own LiteLLM virtual key |
| `INGESTBUDDY_API_TOKEN` | Bearer token of pipeline_api's `api` scope (`ingestbuddy-credentials`/`API_TOKEN`, api only; ingestbuddy ADR-0008): `POST /v1/documents`, `GET /v1/search` and every plugin route. At least 32 characters and distinct from `REOCR_SHARED_SECRET`/`OCR_QUEUE_ADMIN_SECRET`, or the api refuses to boot. No in-cluster caller; unset, those routes answer 503. |
| `INGESTBUDDY_DATABASE_REST_REPO_LOCAL` | restic REST repo for the Postgres backup |
| `INGESTBUDDY_VALKEY_REST_REPO_LOCAL` | restic REST repo for the Valkey queue PVC backup |
| `INGESTBUDDY_PAPERLESS_PUBLIC_URL` | External Paperless route, used only to build human-clickable doc links (`TaxbuddySink.doc_url`) — copy of `TAXBUDDY_PAPERLESS_URL`'s value |
| `TAXBUDDY_INGESTBUDDY_WEBHOOK_SECRET` | Signs deliveries to taxbuddy; see "Wiring notes" above |
| `PAPERLESS_API_TOKEN` | Shared, app-neutral (infra-ops#61) — same value as `TAXBUDDY_PAPERLESS_TOKEN`; taxbuddy migrates to this key at cutover (#9) and `TAXBUDDY_PAPERLESS_TOKEN` retires |
| `QDRANT_API_KEY` | Shared — the one QDrant instance's one API key (`components-apps/qdrant`) |
