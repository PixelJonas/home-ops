#!/bin/sh
# Nightly retention for the Starknet restic repositories (starknet#189). The VM
# backs up through the append-only rest-server, which never deletes. This Job
# reads the repositories straight from the PVC and only forgets snapshots; it
# never runs prune. Pruning (freeing the data no snapshot uses) is a manual
# procedure run by a person (.claude/rules/volsync.md).
#
# Per repository (one per owner, named after its rest-server user):
#   1. Refuse forged times. Every snapshot's own time must lie within
#      [upload - UPLOAD_LAG_SECONDS, upload + FUTURE_SKEW_SECONDS], the upload
#      time being the snapshot file's mtime, which the rest-server sets and no
#      client controls, and must carry the offset TZ (the VM's zone) has at
#      that instant. A snapshot dated in the future, backdated into older
#      retention buckets or stamped with another offset fails the run and
#      nothing is forgotten in that repository until a person removes it
#      (.claude/rules/volsync.md).
#   2. Record each accepted snapshot once, with its upload time, its night
#      (the UTC date of its time) and its day (the date in its own offset,
#      which is how restic's keep-daily, keep-weekly and keep-monthly bucket
#      it), in RECORD_DIR/<user>.log: the trusted record a restore picks its
#      snapshot from when the VM's journal is gone. A snapshot recorded in a
#      night or day that already has one gets doubled=yes, which says only
#      that it came later, not which one is the VM's. The host and tags,
#      which the client sets, come last and URI-escaped, so they can't add
#      fields. A failed write fails the run.
#   3. Doubled nights: while two accepted snapshots share a night or a day,
#      the run fails and nothing is forgotten in that repository: someone
#      holding the owner's login may have taken a retention slot. The log
#      and the record (a "doubled" line) name every snapshot in that night or
#      day, without guessing which one is the VM's. A person checks them and
#      forgets the extra one by hand. Checking both dates means a snapshot
#      can't take a slot restic buckets by its own date while sitting alone
#      on its UTC night.
#   4. Freshness: the newest accepted upload must be at most MAX_AGE_SECONDS
#      old.
#   5. Retention (#954), unless step 1 or 3 stopped it. The policy never runs
#      against the live list: forget --dry-run computes the plan, which must
#      cover exactly the snapshots step 1 checked (a snapshot uploaded since
#      fails the run), and only the planned IDs are forgotten. A snapshot
#      uploaded later can only be kept, never cause a deletion. Forget removes
#      only snapshot files; the data stays until the manual prune, which first
#      checks the kept snapshots against the VM's journal.
#
# A repository that doesn't exist yet only waits for its first backup; once
# the record exists, a missing repository fails. Any failure exits 1 and the
# log names the repository and reason, never a secret.
#
# Inputs (environment): DATA_DIR, SECRETS_DIR (one password file per owner key),
# RECORD_DIR, WORK_DIR, OWNERS (space-separated keys: PAPERCLIP RUN RUN_VERTEX;
# user = key in lower case with `_` as `-`), MAX_AGE_SECONDS,
# FUTURE_SKEW_SECONDS, UPLOAD_LAG_SECONDS, TZ (the VM's zone, e.g.
# Europe/Berlin), KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY.
set -u
: "${TZ:?TZ must name the zone of the VM}"

log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }
# The offset TZ has at epoch $1, as restic writes it: +01:00, or Z for UTC.
# Busybox date has no %:z.
tz_offset() {
  z=$(date -d "@$1" +%z)
  if [ "$z" = +0000 ]; then
    printf 'Z'
  else
    printf '%s:%s' "${z%??}" "${z#???}"
  fi
}

# id, snapshot time as epoch seconds ("bad" when unparseable), its offset, its
# date in that offset, host, tags. restic writes the time in the backing-up
# host's zone, so the offset counts.
# Host and tags are URI-escaped ("-" when empty): no spaces, tabs or "=" reach
# the record.
# shellcheck disable=SC2016 # jq program, not shell
JQ_SNAPSHOTS='
def epoch:
  (try (capture("^(?<s>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
       | (.s + "Z" | fromdateiso8601)
         - (if .z == "Z" then 0
            else (if .z[0:1] == "-" then -1 else 1 end)
                 * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60)
            end)) catch null)
  // "bad";
# An empty field would collapse in the tab-split read below.
def orsign: if . == "" then "-" else . end;
.[] | [(.id | if test("^[0-9a-f]{64}$") then . else "bad" end),
       (.time | epoch),
       (.time | (try capture("(?<z>[+-][0-9]{2}:[0-9]{2}|Z)$").z catch null) // "bad"),
       (.time | (try (if test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T") then .[0:10] else null end) catch null) // "bad"),
       (.hostname // "" | @uri | orsign), ((.tags // []) | map(@uri) | join(",") | orsign)]
    | @tsv'

if ! mkdir -p "$RECORD_DIR"; then
  log "FAILED to create $RECORD_DIR"
  exit 1
fi
now=$(date -u +%s)
tab=$(printf '\t')
failed=""
# Adds $user to the failure line once, however many checks it fails.
fail_user() {
  case " $failed " in
    *" $user "*) ;;
    *) failed="$failed $user" ;;
  esac
}

for key in $OWNERS; do
  user=$(printf '%s' "$key" | tr 'A-Z_' 'a-z-')
  repo="$DATA_DIR/$user"
  record="$RECORD_DIR/$user.log"
  export RESTIC_REPOSITORY="$repo"
  export RESTIC_PASSWORD_FILE="$SECRETS_DIR/$key"

  if [ ! -e "$repo/config" ]; then
    if [ -e "$record" ]; then
      log "$user: FAILED, the repository is gone"
      fail_user
    else
      log "$user: no repository yet, waiting for the first backup"
    fi
    continue
  fi

  list="$WORK_DIR/$user.tsv"
  if ! restic snapshots --no-lock --no-cache --json >"$WORK_DIR/$user.json" ||
    ! jq -r "$JQ_SNAPSHOTS" "$WORK_DIR/$user.json" >"$list"; then
    log "$user: FAILED to list snapshots"
    fail_user
    continue
  fi

  refused=0
  unrecorded=0
  newest=0
  count=0
  : >"$WORK_DIR/$user.nights"
  while IFS="$tab" read -r id time offset day host tags; do
    count=$((count + 1))
    uploaded=""
    [ "$id" != bad ] && uploaded=$(stat -c %Y "$repo/snapshots/$id" 2>/dev/null)
    if [ "$id" = bad ] || [ "$time" = bad ] || [ "$day" = bad ] || [ -z "$uploaded" ]; then
      reason="unreadable id, time or snapshot file"
    elif [ "$offset" != "$(tz_offset "$time")" ]; then
      reason="offset $offset, not $(tz_offset "$time") ($TZ at that time)"
    elif [ "$time" -gt $((now + FUTURE_SKEW_SECONDS)) ]; then
      reason="dated in the future"
    elif [ "$time" -gt $((uploaded + FUTURE_SKEW_SECONDS)) ]; then
      reason="dated after its upload"
    elif [ "$time" -lt $((uploaded - UPLOAD_LAG_SECONDS)) ]; then
      reason="dated more than ${UPLOAD_LAG_SECONDS}s before its upload"
    else
      reason=""
    fi
    if [ -n "$reason" ]; then
      shown_time=bad
      [ "$time" != bad ] && shown_time=$(utc "$time")
      shown_upload=unknown
      [ -n "$uploaded" ] && shown_upload=$(utc "$uploaded")
      log "$user: REFUSED snapshot $id ($reason): time $shown_time, uploaded $shown_upload"
      refused=1
      continue
    fi
    [ "$uploaded" -gt "$newest" ] && newest=$uploaded
    night=$(date -u -d "@$time" +%Y-%m-%d)
    # restic buckets by the date in the snapshot's own offset: check both.
    echo "night $night $id" >>"$WORK_DIR/$user.nights"
    echo "day $day $id" >>"$WORK_DIR/$user.nights"
    if ! grep -q "^$id " "$record" 2>/dev/null; then
      doubled=no
      grep -qE " (night=$night|day=$day) " "$record" 2>/dev/null && doubled=yes
      if printf '%s uploaded=%s time=%s night=%s day=%s recorded=%s doubled=%s host=%s tags=%s\n' \
        "$id" "$(utc "$uploaded")" "$(utc "$time")" "$night" "$day" "$(utc "$now")" "$doubled" "$host" "$tags" >>"$record"; then
        log "$user: recorded snapshot $id, uploaded $(utc "$uploaded"), doubled=$doubled"
      else
        log "$user: FAILED to record snapshot $id"
        unrecorded=1
      fi
    fi
  done <"$list"

  # A repository whose record was never written (no snapshot yet) still gets
  # one, so its disappearance later fails.
  if [ ! -e "$record" ] && ! : >"$record"; then
    log "$user: FAILED to create the record"
    unrecorded=1
  fi

  # Every night or day holding more than one accepted snapshot, with all of
  # its IDs in snapshot-time order. Nothing here says which one is the VM's.
  cut -d' ' -f1,2 "$WORK_DIR/$user.nights" | sort | uniq -d >"$WORK_DIR/$user.doubled"
  while read -r kind date; do
    ids=$(awk -v k="$kind" -v d="$date" '$1 == k && $2 == d { printf "%s%s", sep, $3; sep = "," }' "$WORK_DIR/$user.nights")
    log "$user: $kind $date holds $(($(printf '%s' "$ids" | tr -cd , | wc -c) + 1)) snapshots: $(printf '%s' "$ids" | tr , ' ')"
    line="doubled $kind=$date ids=$ids"
    if ! grep -qF "$line " "$record" 2>/dev/null &&
      ! printf '%s recorded=%s\n' "$line" "$(utc "$now")" >>"$record"; then
      log "$user: FAILED to record the doubled $kind $date"
      unrecorded=1
    fi
  done <"$WORK_DIR/$user.doubled"

  if [ "$newest" -eq 0 ]; then
    log "$user: FAILED, no accepted snapshot ($count in the repository)"
    fail_user
  elif [ $((now - newest)) -gt "$MAX_AGE_SECONDS" ]; then
    log "$user: FAILED, newest accepted snapshot uploaded $((now - newest))s ago, limit ${MAX_AGE_SECONDS}s"
    fail_user
  else
    log "$user: fresh, newest accepted snapshot uploaded $((now - newest))s ago"
  fi

  if [ "$unrecorded" -ne 0 ]; then
    log "$user: FAILED, nothing forgotten: the record is incomplete"
    fail_user
    continue
  fi
  if [ "$refused" -ne 0 ]; then
    log "$user: FAILED, nothing forgotten: remove the refused snapshots by hand first"
    fail_user
    continue
  fi
  if [ -s "$WORK_DIR/$user.doubled" ]; then
    log "$user: FAILED, nothing forgotten: more than one snapshot in a night (UTC date) or day (date in the snapshot's own offset), listed above; which one is the VM's can't be told from here, see .claude/rules/volsync.md"
    fail_user
    continue
  fi
  # The plan, from the policy, must cover exactly the checked snapshots.
  cut -f1 "$list" | sort -u >"$WORK_DIR/$user.checked"
  if ! restic forget --dry-run --json --no-lock --no-cache \
    --keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --keep-monthly "$KEEP_MONTHLY" \
    >"$WORK_DIR/$user.plan.json" ||
    ! jq -r '(. // [])[] | ((.keep // [])[] | "keep \(.id)"), ((.remove // [])[] | "remove \(.id)")' \
      "$WORK_DIR/$user.plan.json" >"$WORK_DIR/$user.plan"; then
    log "$user: FAILED to compute the retention plan"
    fail_user
    continue
  fi
  cut -d' ' -f2 "$WORK_DIR/$user.plan" | sort -u >"$WORK_DIR/$user.planned"
  sed -n 's/^remove //p' "$WORK_DIR/$user.plan" | sort -u >"$WORK_DIR/$user.remove"
  if ! cmp -s "$WORK_DIR/$user.checked" "$WORK_DIR/$user.planned" ||
    [ "$(wc -l <"$WORK_DIR/$user.plan")" -ne "$(wc -l <"$WORK_DIR/$user.planned")" ]; then
    log "$user: FAILED, nothing forgotten: the retention plan doesn't cover exactly the $count checked snapshots (one uploaded during the run?)"
    fail_user
    continue
  fi
  removing=$(wc -l <"$WORK_DIR/$user.remove")
  if [ "$removing" -eq 0 ]; then
    log "$user: retention keeps all $count snapshots"
    continue
  fi
  log "$user: forgetting $removing of $count snapshots, keeping $KEEP_DAILY daily, $KEEP_WEEKLY weekly, $KEEP_MONTHLY monthly"
  # Forget only, never prune (see the header).
  # shellcheck disable=SC2046 # one 64-hex ID per line, checked above
  if ! restic forget --retry-lock 30m --cache-dir "$WORK_DIR/cache" $(cat "$WORK_DIR/$user.remove"); then
    log "$user: FAILED forget"
    fail_user
  fi
done

if [ -n "$failed" ]; then
  log "FAILED:$failed"
  exit 1
fi
log "all repositories ok"
