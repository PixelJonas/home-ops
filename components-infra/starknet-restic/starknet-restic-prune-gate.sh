#!/bin/sh
# Provenance gate for the manual prune of one Starknet repository (starknet#189,
# .claude/rules/volsync.md). Run it from the debug Job, with the server scaled
# down, before `restic prune` and again right before it: a prune deletes the
# data of every forgotten snapshot for good, so everything it keeps must be a
# snapshot the VM made.
#
#   starknet-restic-prune-gate.sh <user> <evidence file>
#
# The evidence file holds what the VM says it made for that user's owner,
# every line dated, one of:
#   - the VM's journal for the backup unit, `journalctl -o json`: one JSON
#     object per line. Only entries whose _SYSTEMD_UNIT is exactly
#     starknet-backup@<owner>.service count; their date is
#     __REALTIME_TIMESTAMP (16 digits, microseconds) and their MESSAGE
#     "starknet-backup: <owner> snapshot <id>, restic exit <code>" or
#     "starknet-backup: snapshot <id> left for the pruner; ...". A MESSAGE
#     journald wrote as a byte array (not UTF-8) is read byte by byte.
#   - or the VM's backup ledger under /var/lib/starknet-backup/ (infra-ops),
#     one "YYYY-MM-DDTHH:MM:SSZ <64-hex id> <exit code>" line per backup.
# A snapshot is VM-made when a line gives it exit 0 or 3 (a partial backup) and
# no line says it was left for the pruner (journal) or gives it another code
# (ledger). The unit's other messages add nothing unless they name a 64-hex
# ID. Any non-empty line in neither form (`-o short-unix`, `-o cat`, bare
# IDs), a JSON line that isn't an object, a unit message that names a 64-hex
# ID in no known form, has no valid timestamp, or is neither text nor bytes,
# a unit message with a line break,
# and a ledger date that doesn't exist (2026-02-30) fail the gate (exit 2).
#
# STOP (exit 1, no prune, take the repository to the CEO) when:
#   - the retention plan (`restic forget --dry-run` under the nightly pruner's
#     policy, KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY) is unreadable, keeps
#     nothing, or its keep and remove IDs together aren't exactly the
#     repository's snapshots;
#   - a kept snapshot, compared by full 64-hex ID, was left for the pruner, or
#     is neither VM-made nor in RECORD_DIR/<user>.vetted (the IDs an earlier
#     gate passed, so a rebuilt VM, whose journal is gone, doesn't block).
#     "Left" wins over vetted. There is no fallback to the record or to upload
#     times;
#   - the evidence has no VM-made line for this owner from the last 48 h
#     (stale or wrong evidence);
#   - one of the KEEP_DAILY newest days (the date in TZ of each VM-made line)
#     has none of its VM-made snapshots in the repository. The pruner keeps
#     one snapshot per day and never forgets in a day holding two, so each of
#     those days keeps one; which one may differ after a boot catch-up. A
#     second run that starts before midnight in TZ and logs after it (a manual
#     start) is counted on the later day, so forgetting the older snapshot of
#     the doubled day it makes stops the gate (fail-safe).
#
# On a pass the kept VM-made IDs not vetted yet are appended to the vetted
# list. Exit 0 pass, 1 STOP, 2 usage or a failure to read or write.
#
# Inputs (environment): DATA_DIR, SECRETS_DIR (one password file per owner
# key), RECORD_DIR, WORK_DIR, TZ (the VM's zone), KEEP_DAILY, KEEP_WEEKLY,
# KEEP_MONTHLY: the pruner CronJob's, so a debug Job made from it has them all.
set -u
# shellcheck disable=SC3040 # busybox ash, the image's shell, has pipefail
set -o pipefail

die() {
  echo "FAILED: $*" >&2
  exit 2
}
stop() {
  echo "STOP: $*. Don't prune; take $user to the CEO."
  exit 1
}
utc() { date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ; }

[ $# -eq 2 ] || die "usage: $0 <user> <evidence file>"
user=$1
evidence=$2
case "$user" in
  paperclip) owner=starknet ;;
  run) owner=starknet-run ;;
  run-vertex) owner=starknet-run-vertex ;;
  *) die "unknown user $user (paperclip, run, run-vertex)" ;;
esac
for v in DATA_DIR SECRETS_DIR RECORD_DIR WORK_DIR TZ KEEP_DAILY KEEP_WEEKLY KEEP_MONTHLY; do
  eval "[ -n \"\${$v:-}\" ]" || die "$v is not set"
done
# A misspelt zone would silently date everything in UTC.
# musl reads a name holding "." as a path, never under zoneinfo.
case "$TZ" in /* | *.*) die "TZ $TZ is not a zone name" ;; esac
[ -f "/usr/share/zoneinfo/$TZ" ] && [ "$(head -c 4 "/usr/share/zoneinfo/$TZ")" = TZif ] ||
  die "TZ $TZ is not a zone in /usr/share/zoneinfo"
key=$(printf '%s' "$user" | tr 'a-z-' 'A-Z_')
[ -r "$evidence" ] || die "can't read $evidence"
export RESTIC_REPOSITORY="$DATA_DIR/$user"
export RESTIC_PASSWORD_FILE="$SECRETS_DIR/$key"
[ -e "$RESTIC_REPOSITORY/config" ] || die "no repository at $RESTIC_REPOSITORY"
mkdir -p "$RECORD_DIR" || die "can't create $RECORD_DIR"
vetted="$RECORD_DIR/$user.vetted"
work="$WORK_DIR/gate-$user"
mkdir -p "$work" || die "can't create $work"
now=$(date -u +%s)
tab=$(printf '\t')

# The evidence as "<epoch> <id> made|left" lines, or "unparsed <line> <why>".
# Entries of another unit or owner, and the unit's messages that name no
# 64-hex ID (the wrapper's other lines), add nothing.
# shellcheck disable=SC2016 # jq program, not shell
JQ_EVIDENCE='
def kind: if . == "0" or . == "3" then "made" else "left" end;
def bad($why): "unparsed \(input_line_number) \($why)";
def journal:
  if type != "object" then bad("a JSON line that is not an object")
  elif ._SYSTEMD_UNIT != $unit then empty
  else
    (.MESSAGE
     | if type == "string" then .
       elif type == "array" and length > 0
            and all(.[]; type == "number" and . >= 0 and . <= 255 and . == floor)
       then implode
       else null end) as $m
    | (.__REALTIME_TIMESTAMP
       | if type == "string" and test("^[1-9][0-9]{15}$") then .[0:10] else null end) as $e
    | if $m == null then bad("a MESSAGE that is neither text nor bytes")
      elif ($m | test("[\\n\\r]")) then bad("a MESSAGE with a line break")
      elif ($m | test("[0-9a-f]{64}")) | not then empty
      elif $e == null then bad("no 16-digit __REALTIME_TIMESTAMP")
      else
        ($m | capture("^starknet-backup: (?<o>[^ ]+) snapshot (?<id>[0-9a-f]{64}), restic exit (?<c>[0-9]+)$")
            | if .o == $owner then "\($e) \(.id) \(.c | kind)" else "other" end)
        // ($m | capture("^starknet-backup: snapshot (?<id>[0-9a-f]{64}) left for the pruner; ")
              | "\($e) \(.id) left")
        // bad("a message that names a 64-hex ID in no known form")
      end
  end;
def ledger:
  . as $l
  | (try (.t | fromdateiso8601) catch null) as $e
  | if $e != null and ($e | todateiso8601) == $l.t then "\($e) \(.id) \(.c | kind)"
    else bad("a ledger date that does not exist: \($l.t)") end;
sub("\r$"; "") as $l
| if $l == "" then empty
  elif ($l | startswith("{")) then
    ((try ($l | fromjson) catch null) as $j
     | if $j == null then bad("not valid JSON") else $j | journal end)
  else
    ([$l | capture("^(?<t>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z) (?<id>[0-9a-f]{64}) (?<c>[0-9]+)$")]
     | if length == 1 then .[0] | ledger
       else bad("neither a journalctl -o json entry nor a ledger line") end)
  end
| select(. != "other")'
jq -R -r --arg owner "$owner" --arg unit "starknet-backup@$owner.service" "$JQ_EVIDENCE" "$evidence" \
  >"$work/evidence" || die "can't read $evidence"
if grep -q '^unparsed ' "$work/evidence"; then
  sed -n 's/^unparsed \([0-9]*\) \(.*\)/  line \1: \2/p' "$work/evidence" | head -n 5 >&2
  die "$evidence has $(grep -c '^unparsed ' "$work/evidence") line(s) the gate can't read (listed above): export the journal with journalctl -o json, or use the ledger"
fi
# Epochs are compared as numbers below: at most 11 digits, nothing else.
grep -qvE '^[0-9]{1,11} [0-9a-f]{64} (made|left)$' "$work/evidence" &&
  die "the parsed evidence has a malformed line"
awk '$3 == "made" { print $2 }' "$work/evidence" | sort -u >"$work/made" || die "can't sort the evidence"
awk '$3 == "left" { print $2 }' "$work/evidence" | sort -u >"$work/left" || die "can't sort the evidence"
comm -23 "$work/made" "$work/left" >"$work/vm" || die "can't sort the evidence"

# Vetted IDs: the first field of each non-empty line; a malformed line fails.
: >"$work/vetted"
if [ -e "$vetted" ]; then
  grep -v '^$' "$vetted" >"$work/vetted.lines" || [ $? -eq 1 ] || die "can't read $vetted"
  grep -qv "^[0-9a-f]\{64\} " "$work/vetted.lines" && die "$vetted has a line that doesn't start with a 64-hex ID"
  cut -d' ' -f1 "$work/vetted.lines" | sort -u >"$work/vetted" || die "can't read $vetted"
fi

# The repository's snapshots, and the plan under the pruner's policy: kept
# snapshots as epoch, time, ID (sorted by epoch), and every planned ID.
restic snapshots --no-lock --no-cache --json >"$work/snapshots.json" || die "restic snapshots"
jq -r '.[] | .id' "$work/snapshots.json" | sort >"$work/snapshots" || die "can't read the snapshot list"
total=$(wc -l <"$work/snapshots")
restic forget --dry-run --json --no-lock --no-cache \
  --keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --keep-monthly "$KEEP_MONTHLY" \
  >"$work/plan.json" || die "restic forget --dry-run"
# shellcheck disable=SC2016 # jq program, not shell
JQ_EPOCH='
def epoch:
  (try (capture("^(?<s>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
       | (.s + "Z" | fromdateiso8601)
         - (if .z == "Z" then 0
            else (if .z[0:1] == "-" then -1 else 1 end)
                 * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60)
            end)) catch null)
  // "bad";'
# No fallbacks: a missing or null list fails the gate. restic writes an empty
# remove list as null; the coverage check below catches a wrong one.
jq -r "$JQ_EPOCH"' .[] | .keep[] | [(.time | epoch), .time, .id] | @tsv' \
  "$work/plan.json" >"$work/kept.tsv" 2>/dev/null || stop "the retention plan is unreadable"
jq -r '.[] | (.keep[] | .id), (.remove | if . == null then empty else .[] | .id end)' \
  "$work/plan.json" | sort >"$work/planned" 2>/dev/null || stop "the retention plan is unreadable"
grep -q '^bad' "$work/kept.tsv" && stop "a kept snapshot has an unreadable time"
sort -n -k1,1 "$work/kept.tsv" >"$work/kept.sorted" || die "can't sort the plan"
kept=$(wc -l <"$work/kept.sorted")

echo "$user ($owner): the policy keeps $kept of $total snapshots (daily $KEEP_DAILY, weekly $KEEP_WEEKLY, monthly $KEEP_MONTHLY); $(wc -l <"$work/vm") VM-made in the evidence, $(wc -l <"$work/vetted") vetted before"
[ "$kept" -gt 0 ] || stop "the retention plan keeps no snapshot"
cmp -s "$work/planned" "$work/snapshots" ||
  stop "the retention plan's keep and remove IDs aren't exactly the repository's $total snapshots"

stop=0
: >"$work/approve"
while IFS="$tab" read -r epoch time id; do
  if grep -qx "$id" "$work/left"; then
    source="NOT VM-MADE (left for the pruner)"
    stop=$((stop + 1))
  elif grep -qx "$id" "$work/vm"; then
    source=vm-made
    grep -qx "$id" "$work/vetted" || echo "$id" >>"$work/approve"
  elif grep -qx "$id" "$work/vetted"; then
    source=vetted
  else
    source="NOT VM-MADE"
    stop=$((stop + 1))
  fi
  uploaded=$(stat -c %Y "$RESTIC_REPOSITORY/snapshots/$id" 2>/dev/null)
  echo "  $(utc "$epoch") ($time) $id uploaded=$([ -n "$uploaded" ] && utc "$uploaded" || echo unknown) $source"
done <"$work/kept.sorted"

# Evidence this old says nothing about the latest nights: it must hold a
# VM-made line for this owner from the last 48 h (and not over 1 h ahead).
recent=$(awk -v lo=$((now - 172800)) -v hi=$((now + 3600)) \
  '$3 == "made" && $1 >= lo && $1 <= hi { print $2 }' "$work/evidence" | sort -u | comm -12 - "$work/vm" | wc -l) ||
  die "can't read the evidence dates"

# The KEEP_DAILY newest days (dates in TZ) of the VM-made lines: each must
# still have one of its VM-made snapshots in the repository. A day holds two
# only after a boot catch-up, and the pruner never forgets within such a day,
# so forgetting either one by hand, or the nightly forget of an older day,
# can't empty one of these days.
: >"$work/days.all"
while read -r epoch id kind; do
  [ "$kind" = made ] || continue
  grep -qx "$id" "$work/vm" || continue
  day=$(date -d "@$epoch" +%Y-%m-%d) || die "can't date $epoch in $TZ"
  echo "$day $id $epoch" >>"$work/days.all" || die "can't write $work/days.all"
done <"$work/evidence"
cut -d' ' -f1 "$work/days.all" | sort -u -r >"$work/days.sorted" || die "can't sort the evidence days"
head -n "$KEEP_DAILY" "$work/days.sorted" >"$work/days" || die "can't sort the evidence days"
missing=0
while read -r day; do
  ids=$(awk -v d="$day" '$1 == d { print $2 }' "$work/days.all" | sort -u)
  found=0
  for id in $ids; do
    grep -qx "$id" "$work/snapshots" && found=1
  done
  [ "$found" -eq 1 ] && continue
  for id in $ids; do
    echo "  day $day ($TZ): $id VM-made, MISSING from the repository"
  done
  missing=$((missing + 1))
done <"$work/days"

[ "$stop" -eq 0 ] || stop "$stop kept snapshot(s) left for the pruner, or neither VM-made nor vetted"
[ "$recent" -gt 0 ] || stop "the evidence has no VM-made line for $owner from the last 48 h: export it again after the VM's latest backup"
[ "$missing" -eq 0 ] || stop "$missing of the $KEEP_DAILY newest VM backup days ($TZ) have none of their VM-made snapshots in the repository"
while read -r id; do
  printf '%s vetted=%s\n' "$id" "$(utc "$now")" >>"$vetted" || die "can't append to $vetted"
done <"$work/approve"
echo "PASS: every kept snapshot is VM-made or vetted, and each of the $KEEP_DAILY newest VM backup days still has one; $(wc -l <"$work/approve") newly vetted in $vetted"
