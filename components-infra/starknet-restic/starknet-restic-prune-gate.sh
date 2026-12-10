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
# every line dated:
#   - the starknet-backup@<owner> journal lines of the VM's backup wrapper,
#     `journalctl -o short-unix`: "<epoch>.<usec> <host> <unit>[<pid>]: " and
#     then "starknet-backup: <owner> snapshot <id>, restic exit <code>" or
#     "starknet-backup: snapshot <id> left for the pruner; ...". Lines for
#     another owner add nothing.
#   - or the VM's backup ledger under /var/lib/starknet-backup/ (infra-ops),
#     one "YYYY-MM-DDTHH:MM:SSZ <64-hex id> <exit code>" line per backup.
# A snapshot is VM-made when a line gives it exit 0 or 3 (a partial backup) and
# no line says it was left for the pruner (journal) or gives it another code
# (ledger). Any other line that names a 64-hex ID, or starts with
# "starknet-backup: " (`journalctl -o cat`, bare IDs, another time format),
# fails the gate (exit 2): the missing-snapshot check below needs the date.
#
# STOP (exit 1, no prune, take the repository to the CEO) when:
#   - the retention plan (`restic forget --dry-run` under the nightly pruner's
#     policy, KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY) is unreadable, keeps
#     nothing, or its keep and remove IDs together aren't exactly the
#     repository's snapshots;
#   - a kept snapshot, compared by full 64-hex ID, is neither VM-made nor in
#     RECORD_DIR/<user>.vetted (the IDs an earlier gate passed, so a rebuilt
#     VM, whose journal is gone, doesn't block). There is no fallback to the
#     record or to upload times;
#   - a VM-made snapshot logged within the last KEEP_DAILY days is missing
#     from the repository. With one backup a night the daily policy keeps all
#     of those, so none can have been forgotten legitimately.
#
# On a pass the kept VM-made IDs not vetted yet are appended to the vetted
# list. Exit 0 pass, 1 STOP, 2 usage or a failure to read or write.
#
# Inputs (environment): DATA_DIR, SECRETS_DIR (one password file per owner
# key), RECORD_DIR, WORK_DIR, KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY: the
# pruner CronJob's, so a debug Job made from it has them all.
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
for v in DATA_DIR SECRETS_DIR RECORD_DIR WORK_DIR KEEP_DAILY KEEP_WEEKLY KEEP_MONTHLY; do
  eval "[ -n \"\${$v:-}\" ]" || die "$v is not set"
done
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

# The evidence as "<epoch> <id> made|left" lines. A line that names a 64-hex
# ID or starts like a wrapper line but matches no dated format is "unparsed".
# shellcheck disable=SC2016 # jq program, not shell
JQ_EVIDENCE='
def kind: if . == "0" or . == "3" then "made" else "left" end;
sub("\r$"; "") as $l
| ($l | capture("^(?<t>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z) (?<id>[0-9a-f]{64}) (?<c>[0-9]+)$")
       | "\(.t | fromdateiso8601) \(.id) \(.c | kind)")
  // ($l | capture("^(?<e>[0-9]+)\\.[0-9]+ [^ ]+ [^ ]+: starknet-backup: (?<o>[^ ]+) snapshot (?<id>[0-9a-f]{64}), restic exit (?<c>[0-9]+)$")
       | if .o == $owner then "\(.e) \(.id) \(.c | kind)" else "other" end)
  // ($l | capture("^(?<e>[0-9]+)\\.[0-9]+ [^ ]+ [^ ]+: starknet-backup: snapshot (?<id>[0-9a-f]{64}) left for the pruner; ")
       | "\(.e) \(.id) left")
  // (if ($l | test("^starknet-backup: |[0-9a-f]{64}")) then "unparsed" else "other" end)
| select(. != "other")'
jq -R -r --arg owner "$owner" "$JQ_EVIDENCE" "$evidence" >"$work/evidence" || die "can't read $evidence"
grep -q '^unparsed$' "$work/evidence" &&
  die "$evidence has undated or malformed lines: use journalctl -o short-unix or the ledger format"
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
  if grep -qx "$id" "$work/vm"; then
    source=vm-made
    grep -qx "$id" "$work/vetted" || echo "$id" >>"$work/approve"
  elif grep -qx "$id" "$work/vetted"; then
    source=vetted
  elif grep -qx "$id" "$work/left"; then
    source="NOT VM-MADE (left for the pruner)"
    stop=$((stop + 1))
  else
    source="NOT VM-MADE"
    stop=$((stop + 1))
  fi
  uploaded=$(stat -c %Y "$RESTIC_REPOSITORY/snapshots/$id" 2>/dev/null)
  echo "  $(utc "$epoch") ($time) $id uploaded=$([ -n "$uploaded" ] && utc "$uploaded" || echo unknown) $source"
done <"$work/kept.sorted"

# VM-made snapshots logged within the last KEEP_DAILY days must all be there.
since=$((now - KEEP_DAILY * 86400))
missing=0
while read -r epoch id kind; do
  [ "$kind" = made ] && [ "$epoch" -ge "$since" ] || continue
  grep -qx "$id" "$work/vm" || continue
  grep -qx "$id" "$work/snapshots" && continue
  echo "  $(utc "$epoch") $id VM-made, logged within $KEEP_DAILY days, MISSING from the repository"
  missing=$((missing + 1))
done <"$work/evidence"

[ "$missing" -eq 0 ] || stop "$missing VM-made snapshot(s) from the last $KEEP_DAILY days missing from the repository"
[ "$stop" -eq 0 ] || stop "$stop kept snapshot(s) neither VM-made nor vetted"
while read -r id; do
  printf '%s vetted=%s\n' "$id" "$(utc "$now")" >>"$vetted" || die "can't append to $vetted"
done <"$work/approve"
echo "PASS: every kept snapshot is VM-made or vetted, and every recent VM-made one is there; $(wc -l <"$work/approve") newly vetted in $vetted"
