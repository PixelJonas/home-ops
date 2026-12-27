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
