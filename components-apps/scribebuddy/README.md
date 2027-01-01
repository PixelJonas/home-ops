# scribebuddy

Scribe, a writing companion for fan fiction. Source, SPEC and settings:
`git.janz.digital/jonas/scribebuddy`.

- Altus only: one family, one SQLite file.
- Secrets from OpenBao: `apps/scribebuddy/app#users` (JSON, name to
  password), `SCRIBEBUDDY_SESSION_SECRET`, `SCRIBEBUDDY_AGENT_TOKEN`,
  `SCRIBEBUDDY_LITELLM_BASE_URL`, `SCRIBEBUDDY_LITELLM_API_KEY` (from
  `infra-ops/stacks/litellm`), `SCRIBEBUDDY_ELEVENLABS_API_KEY`,
  `SCRIBEBUDDY_DATA_REST_REPO_LOCAL`.
- Push to the iPhone: `apps/scribebuddy/apns` (`p8`, `key_id`, `team_id`), copied
  from `agents/knowhere/apns`. A new Apple key goes into both. To switch push
  off, revoke the key at Apple and remove `scribebuddy-apns` here.
- CI restarts `deployment/scribebuddy` with the `scribebuddy-ci` token after
  each push to `main`. To roll back, point the tag at an older `sha-` tag.
- `/data` is backed up daily to the restic REST server.
