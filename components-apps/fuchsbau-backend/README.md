# fuchsbau-backend

Jobs for the Fuchsbau wall screen. The first job writes the Tagesprophet:
HA posts to `https://fuchsbau-backend.apps.altus.janz.digital/prophet/editions`
twice a day. Source and image: `git.janz.digital/jonas/fuchsbau-backend`.
Design: fuchsbau `docs/superpowers/specs/2026-12-04-tagesprophet-newsroom-design.md`.

- Altus only: it calls the in-cluster LiteLLM, and HA is at home.
- Database owner password: generated in the cluster and replaced every 90
  days (`generator-fuchsbau-backend-db-password.yaml`).
- Secrets from OpenBao: `FUCHSBAU_BACKEND_API_TOKEN`,
  `FUCHSBAU_BACKEND_LITELLM_BASE_URL`, `FUCHSBAU_BACKEND_LITELLM_API_KEY` (from `infra-ops/stacks/litellm`).
- CI restarts `deployment/fuchsbau-backend` with the `fuchsbau-backend-ci`
  token after each push to `main`. To roll back, point `:latest` at an older
  `sha-` tag and restart.
- No backup: the database only keeps the archive that stops the paper from
  repeating topics.

## Album send

The CronJob `fuchsbau-backend-album-send` sends new Immich photos to the
Google albums once a day at 19:00 Europe/Berlin (fuchsbau-backend#88): one
`--apply` run per album name paired in `ALBUM_SEND_GOOGLE_ALBUMS`, in the
order of the pairs (`kinder` first). The names come from that Secret, not
from this public repo. Every album runs when an earlier one failed; the job
fails when any failed, and when the field has no pair. No retries and no catch-up
of a missed run, so nothing is sent twice in a day. It is committed with
`suspend: true`.

- Own Secret `fuchsbau-backend-album-send`, from OpenBao
  `apps/fuchsbau-backend/album-send`, fields `ALBUM_SEND_GOOGLE_AUTH` (the
  Google account's gpmc auth data) and `ALBUM_SEND_GOOGLE_ALBUMS`
  (`name=album key` pairs). Only the CronJob mounts it; the deployment and
  its hourly sync never get it.
- From the app's Secrets: `DATABASE_URL`, `IMMICH_BASE_URL`,
  `GOOGLE_PHOTOS_ALBUMS`, `ALBUM_SYNC_IMMICH_KEYS`,
  `ALBUM_SYNC_IMMICH_ALBUMS`. No API token, no LiteLLM key.
- Each key in `ALBUM_SYNC_IMMICH_KEYS` needs `asset.read` and `user.read`.
  Only the first key needs `asset.download`: the send downloads every
  original with it, whoever owns the file. So the first key's user must own
  or be a member of each paired Immich album. The send never writes to
  Immich.

Switch on: create the OpenBao values, start one run by hand with
`--apply --limit 3` (a Job from the CronJob with that command), check its
report and the Google album, then set `suspend: false` here.
