#!/bin/sh
# Weekly integrity check of the rest-server's restic repositories. One at a time,
# because of the data-movement budget. See cronjob.yaml for when and where it runs.
#
# Every secret file named *_REST_REPO_LOCAL holds one repo URL, so new apps are
# covered without touching this. The log names repos by key, never by URL. A
# repo with its own password has it in <NAME>_RESTIC_PASSWORD beside
# <NAME>_REST_REPO_LOCAL (the Starknet repos); all others use RESTIC_PASSWORD.
#
# Repos whose keys match DUPLICATES_KEY_PATTERN (the Starknet repos, pruned by
# hand) also get a read-only `restic prune --dry-run`. One backup a night
# writes no blob twice, so a dry-run that reports duplicate blobs fails the run,
# and the manual prune waits until a person has looked (.claude/rules/volsync.md).
#
# Inputs (environment): SECRETS_DIR, BUDGET_SECONDS, REPO_TIMEOUT_SECONDS,
# MAX_SNAPSHOT_AGE_SECONDS, TMPDIR, SKIP_KEY_PATTERN and DUPLICATES_KEY_PATTERN
# (space-separated shell case patterns, optional).
set -u

now() { date -u +%s; }
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
# matches KEY "PATTERNS": KEY matches one of the space-separated case patterns.
matches() {
  m=1
  set -f # split the patterns on spaces, but don't glob them against files
  for pattern in $2; do
    # shellcheck disable=SC2254 # a glob pattern on purpose
    case "$1" in
      $pattern) m=0 ;;
    esac
  done
  set +f
  return $m
}

# Rotates through every pack in 8 weeks. The leading 0 of a week number would
# otherwise read as octal.
week=$(date -u +%V)
subset="$((${week#0} % 8 + 1))/8"
deadline=$(($(now) + BUDGET_SECONDS))

failed=""
checked=0
for file in "$SECRETS_DIR"/*_REST_REPO_LOCAL; do
  [ -e "$file" ] || continue
  key=$(basename "$file")
  if matches "$key" "${SKIP_KEY_PATTERN:-}"; then log "$key: skipped"; continue; fi

  left=$((deadline - $(now)))
  if [ "$left" -le 0 ]; then
    log "$key: NOT CHECKED, time budget used up"
    failed="$failed $key"
    continue
  fi
  limit=$REPO_TIMEOUT_SECONDS
  [ "$left" -lt "$limit" ] && limit=$left

  export RESTIC_REPOSITORY_FILE="$file"
  export RESTIC_PASSWORD_FILE="$SECRETS_DIR/RESTIC_PASSWORD"
  own_password="$SECRETS_DIR/${key%_REST_REPO_LOCAL}_RESTIC_PASSWORD"
  [ -e "$own_password" ] && RESTIC_PASSWORD_FILE="$own_password"
  log "$key: restic check, subset $subset, limit ${limit}s"
  # SIGTERM lets restic release its exclusive lock. A killed check leaves a stale
  # lock, which then fails the next mover run.
  if ! timeout -s TERM -k 60 "$limit" restic check --read-data-subset="$subset" --no-cache; then
    log "$key: FAILED restic check"
    failed="$failed $key"
    continue
  fi

  # A repo can be intact and still have stopped receiving backups.
  latest=$(restic snapshots --no-lock --latest 1 --json |
    grep -o '"time":"[^"]*"' | cut -d'"' -f4 | cut -c1-19 | tr 'T' ' ' | sort | tail -n 1)
  if [ -z "$latest" ]; then
    log "$key: FAILED, no snapshots"
    failed="$failed $key"
    continue
  fi
  age=$(($(now) - $(date -u -d "$latest" +%s)))
  if [ "$age" -gt "$MAX_SNAPSHOT_AGE_SECONDS" ]; then
    log "$key: FAILED, newest snapshot is ${age}s old"
    failed="$failed $key"
    continue
  fi

  if matches "$key" "${DUPLICATES_KEY_PATTERN:-}"; then
    left=$((deadline - $(now)))
    [ "$left" -lt "$limit" ] && limit=$left
    if [ "$limit" -le 0 ] ||
      ! timeout -s TERM -k 60 "$limit" restic prune --dry-run -v --no-cache >"$TMPDIR/prune-dry-run.log" 2>&1; then
      tail -n 3 "$TMPDIR/prune-dry-run.log"
      log "$key: FAILED restic prune --dry-run"
      failed="$failed $key"
      continue
    fi
    duplicates=$(grep "^duplicates:" "$TMPDIR/prune-dry-run.log" | tr -s " ")
    if [ -n "$duplicates" ]; then
      log "$key: FAILED, prune --dry-run reports $duplicates; don't prune it, see .claude/rules/volsync.md"
      failed="$failed $key"
      continue
    fi
  fi
  log "$key: ok, newest snapshot ${age}s old"
  checked=$((checked + 1))
done

if [ "$checked" -eq 0 ] && [ -z "$failed" ]; then
  log "FAILED: found no repositories in $SECRETS_DIR"
  exit 1
fi
if [ -n "$failed" ]; then
  log "FAILED:$failed"
  exit 1
fi
log "all $checked repositories ok"
