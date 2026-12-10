#!/bin/sh
# Weekly integrity check of the Starknet restic repositories (starknet#189),
# read straight from the PVC like the pruner. See cronjob-check.yaml for when.
#
# Per repository (one per owner, named after its rest-server user):
#   1. `restic check --read-data`: all the data, every week. These
#      repositories are small and pruned by hand, and only a full read finds
#      stored data that doesn't match its hash.
#   2. `restic prune --dry-run -v`, read-only: one backup a night writes no
#      blob twice, so a `duplicates:` line fails the run as an extra signal. A
#      clean dry-run doesn't mean the data is sound; step 1 checks that.
#   3. Freshness: the newest snapshot, its time read with its own offset, must
#      be at most MAX_SNAPSHOT_AGE_SECONDS old, and one dated more than
#      FUTURE_SKEW_SECONDS ahead fails the repository instead of counting as
#      fresh.
# Any failure means the manual prune waits until a person has looked
# (.claude/rules/volsync.md).
#
# A repository that doesn't exist yet is skipped until the pruner has a record
# for it; then a missing one fails. The time budget ends before the Job's
# activeDeadlineSeconds, so restic gets a SIGTERM and releases its lock.
#
# Inputs (environment): DATA_DIR, SECRETS_DIR (one password file per owner
# key), RECORD_DIR, OWNERS, BUDGET_SECONDS, MAX_SNAPSHOT_AGE_SECONDS,
# FUTURE_SKEW_SECONDS, TMPDIR.
set -u

now() { date -u +%s; }
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

# The newest snapshot time as epoch seconds, each time's offset applied; "bad"
# when one doesn't parse, nothing when there are no snapshots.
# shellcheck disable=SC2016 # jq program, not shell
JQ_LATEST='
[.[] | .time
     | (try (capture("^(?<s>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
             | (.s + "Z" | fromdateiso8601)
               - (if .z == "Z" then 0
                  else (if .z[0:1] == "-" then -1 else 1 end)
                       * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60)
                  end)) catch null)
       // "bad"]
| if length == 0 then empty elif any(. == "bad") then "bad" else max end'

deadline=$(($(now) + BUDGET_SECONDS))
failed=""

for key in $OWNERS; do
  user=$(printf '%s' "$key" | tr 'A-Z_' 'a-z-')
  repo="$DATA_DIR/$user"
  export RESTIC_REPOSITORY="$repo"
  export RESTIC_PASSWORD_FILE="$SECRETS_DIR/$key"

  if [ ! -e "$repo/config" ]; then
    if [ -e "$RECORD_DIR/$user.log" ]; then
      log "$user: FAILED, the repository is gone"
      failed="$failed $user"
    else
      log "$user: no repository yet, skipped"
    fi
    continue
  fi

  left=$((deadline - $(now)))
  if [ "$left" -le 0 ]; then
    log "$user: NOT CHECKED, time budget used up"
    failed="$failed $user"
    continue
  fi
  log "$user: restic check --read-data, limit ${left}s"
  if ! timeout -s TERM -k 60 "$left" restic check --read-data --retry-lock 10m --no-cache; then
    log "$user: FAILED restic check"
    failed="$failed $user"
    continue
  fi

  left=$((deadline - $(now)))
  if [ "$left" -le 0 ] ||
    ! timeout -s TERM -k 60 "$left" restic prune --dry-run -v --retry-lock 10m --no-cache >"$TMPDIR/$user.prune-dry-run.log" 2>&1; then
    tail -n 3 "$TMPDIR/$user.prune-dry-run.log"
    log "$user: FAILED restic prune --dry-run"
    failed="$failed $user"
    continue
  fi
  duplicates=$(grep "^duplicates:" "$TMPDIR/$user.prune-dry-run.log" | tr -s " ")
  if [ -n "$duplicates" ]; then
    log "$user: FAILED, prune --dry-run reports $duplicates; don't prune it, see .claude/rules/volsync.md"
    failed="$failed $user"
    continue
  fi

  if ! latest=$(restic snapshots --no-lock --no-cache --json | jq -r "$JQ_LATEST") || [ -z "$latest" ]; then
    log "$user: FAILED, no snapshots listed"
    failed="$failed $user"
    continue
  fi
  if [ "$latest" = bad ]; then
    log "$user: FAILED, a snapshot has an unreadable time"
    failed="$failed $user"
    continue
  fi
  if [ "$latest" -gt $(($(now) + FUTURE_SKEW_SECONDS)) ]; then
    log "$user: FAILED, a snapshot is dated in the future ($(utc "$latest"))"
    failed="$failed $user"
    continue
  fi
  age=$(($(now) - latest))
  if [ "$age" -gt "$MAX_SNAPSHOT_AGE_SECONDS" ]; then
    log "$user: FAILED, newest snapshot is ${age}s old"
    failed="$failed $user"
    continue
  fi
  log "$user: ok, all data read, no duplicates, newest snapshot ${age}s old"
done

if [ -n "$failed" ]; then
  log "FAILED:$failed"
  exit 1
fi
log "all repositories ok"
