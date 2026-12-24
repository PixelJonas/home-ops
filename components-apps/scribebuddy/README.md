# scribebuddy

Scribe, a writing companion for fan fiction. Source, SPEC and settings:
`git.janz.digital/jonas/scribebuddy`.

- Altus only: one family, one SQLite file.
- Secrets from Doppler `homelab/home`: `SCRIBEBUDDY_USERS` (JSON, name to
  password), `SCRIBEBUDDY_SESSION_SECRET`, `SCRIBEBUDDY_AGENT_TOKEN`,
  `SCRIBEBUDDY_LITELLM_BASE_URL`, `SCRIBEBUDDY_LITELLM_API_KEY` (from
  `infra-ops/stacks/litellm`), `SCRIBEBUDDY_ELEVENLABS_API_KEY`,
  `SCRIBEBUDDY_DATA_REST_REPO_LOCAL`.
- CI restarts `deployment/scribebuddy` with the `scribebuddy-ci` token after
  each push to `main`. To roll back, point the tag at an older `sha-` tag.
- `/data` is backed up daily to the restic REST server.
