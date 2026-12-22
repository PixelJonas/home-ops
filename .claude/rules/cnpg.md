---
paths:
  - "components-*/**/postgresql-database.yaml"
  - "components-apps/cloudnative-pg/**"
  - "components-*/**/backup/database/**"
  - "templates/psql-backup/**"
  - "templates/mariadb-backup/**"
  - "docs/runbooks/database-restore.md"
---

# CNPG / Postgres and DB dumps

Dump capture, transfer and replay: `docs/runbooks/database-restore.md`.

- **Before restoring a `pg_dumpall` dump, `pg_terminate_backend(...)` + `DROP DATABASE`**: app migrations may have pre-created the schema.
- Replay into a target with the source's encoding/locale (UTF8/C, `TEMPLATE template0`).
- **Copy the dump into the pod and compare sha256 on both ends, then `psql -f`.** Never stream a dump through `oc exec` stdout: it truncates silently.
- DB-dump CronJobs write `backup.sql.tmp` and `mv` it only if non-empty, so a failed dump never truncates the last good one.
- Storage-class migration: new class in git, `instances` 1→2, wait for streaming replication, delete the old primary pod (or `kubectl cnpg promote`), verify data, back to 1.
