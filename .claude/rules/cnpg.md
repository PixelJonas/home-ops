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

Dump capture, transfer and replay: `docs/runbooks/database-restore.md`. iSCSI read-only recovery for a CNPG Cluster (hibernation): `storage.md`.

- **Before restoring a `pg_dumpall` dump, always `pg_terminate_backend(...)` + `DROP DATABASE <name>`**: CNPG bootstrap plus fast app migrations can pre-create the schema, so `CREATE DATABASE` no-ops and the load hits FK/"multiple primary keys" errors.
- **Replay into a target with the source's encoding/locale** (UTF8/C, `TEMPLATE template0`): a SQL_ASCII scratch DB rejected a valid UTF-8 dump (2026-10-30).
- **Copy the dump into the pod and compare sha256 on both ends, then `psql -f`.** Streaming a dump through `kubectl exec` stdout (`oc exec ... | psql`, `pg_dumpall` to stdout) truncates silently. That is why `templates/psql-backup` dumps over the Service with `--file` + structural validation since #1043.
- **DB-dump CronJobs write `backup.sql.tmp` and `mv` it over `backup.sql` only if non-empty** (#686, private-ops #49). Otherwise a failed dump truncates the last good one and VolSync backs up 0 bytes.
- **Live storage-class migration via replica + failover** (zero downtime; `spec.instances: 0` is rejected, and fencing doesn't release the PVC):
  1. Set `spec.storage.storageClass: <new>` in git (applies only to new instances).
  2. Raise `spec.instances` 1→2.
  3. Wait for `status.readyInstances: 2` and `pg_stat_replication` `state: streaming`, no lag.
  4. `oc delete pod <cluster>-1` (old primary): CNPG promotes the replica. For sensitive clusters use the `kubectl cnpg` plugin's `promote` instead of a raw pod delete.
  5. Once `status.currentPrimary` is the new instance and healthy, verify data (`\dt`, row counts) and scale back to 1. CNPG removes the old instance and its PVC.
