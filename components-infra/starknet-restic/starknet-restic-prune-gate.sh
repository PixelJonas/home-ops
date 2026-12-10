#!/bin/sh
# Provenance gate for the manual prune of one Starknet repository (starknet#189,
# .claude/rules/volsync.md). Run it from the debug Job, with the server scaled
# down, before `restic prune`: a prune deletes the data of every forgotten
# snapshot for good, so everything it keeps must be a snapshot the VM made.
#
#   starknet-restic-prune-gate.sh <user> <evidence file>
#
# The evidence file holds what the VM says it made for that user's owner:
#   - the starknet-backup@<owner> journal lines of the VM's backup wrapper
#     (`journalctl -o cat`). A snapshot counts as VM-made when a
#     "starknet-backup: <owner> snapshot <id>, restic exit 0" (or exit 3, a
#     partial backup) line names it and no "snapshot <id> left for the pruner"
#     line does. Lines for another owner, and any other line, add nothing.
#   - or the VM's backup ledger under /var/lib/starknet-backup/ (infra-ops
#     follow-up), "<UTC time> <id> <exit code>" lines: exit 0 or 3 counts as
#     VM-made, any other code as left for the pruner.
#   - or bare 64-hex snapshot IDs, one per line, already filtered that way.
#
# The kept set is what `restic forget --dry-run` keeps under the nightly
# pruner's policy (KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY), compared by full
# 64-hex ID. Every kept snapshot must be VM-made or listed in
# RECORD_DIR/<user>.vetted, the IDs an earlier gate passed (so a rebuilt VM,
# whose journal is gone, doesn't block). Anything else is a STOP: exit 1, no
# prune, take the repository to the CEO. There is no fallback to the record or
# to upload times.
#
# On a pass the kept VM-made IDs not vetted yet are appended to the vetted
# list. Exit 0 pass, 1 STOP, 2 usage or a failure to read or write.
#
# Inputs (environment): DATA_DIR, SECRETS_DIR (one password file per owner
# key), RECORD_DIR, WORK_DIR, KEEP_DAILY, KEEP_WEEKLY, KEEP_MONTHLY: the
# pruner CronJob's, so a debug Job made from it has them all.
set -u

die() {
  echo "FAILED: $*" >&2
  exit 2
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
key=$(printf '%s' "$user" | tr 'a-z-' 'A-Z_')
[ -r "$evidence" ] || die "can't read $evidence"
export RESTIC_REPOSITORY="$DATA_DIR/$user"
export RESTIC_PASSWORD_FILE="$SECRETS_DIR/$key"
[ -e "$RESTIC_REPOSITORY/config" ] || die "no repository at $RESTIC_REPOSITORY"
vetted="$RECORD_DIR/$user.vetted"
work="$WORK_DIR/gate-$user"
mkdir -p "$work" || die "can't create $work"

# VM-made IDs from the evidence: made lines, ledger lines and bare IDs, minus
# left ones.
hex='[0-9a-f]\{64\}'
{
  sed -n "s/^starknet-backup: $owner snapshot \($hex\), restic exit [03]\$/\1/p" "$evidence"
  sed -n "s/^[^ ]* \($hex\) [03]\$/\1/p" "$evidence"
  sed -n "s/^\($hex\)\$/\1/p" "$evidence"
} | sort -u >"$work/made" || die "can't read $evidence"
{
  sed -n "s/^starknet-backup: snapshot \($hex\) left for the pruner; .*/\1/p" "$evidence"
  sed -n "s/^[^ ]* \($hex\) \([0-9][0-9]*\)\$/\1 \2/p" "$evidence" | grep -v ' [03]$' | cut -d' ' -f1
} | sort -u >"$work/left" || die "can't read $evidence"
comm -23 "$work/made" "$work/left" >"$work/vm"

# Vetted IDs: the first field of each line; a malformed line fails the gate.
: >"$work/vetted"
if [ -e "$vetted" ]; then
  grep -v "^$hex " "$vetted" | grep -q . && die "$vetted has a line that doesn't start with a 64-hex ID"
  cut -d' ' -f1 "$vetted" | sort -u >"$work/vetted" || die "can't read $vetted"
fi

# The kept set under the pruner's policy: epoch, time, ID; sorted by epoch.
# shellcheck disable=SC2016 # jq program, not shell
JQ_KEPT='
def epoch:
  (try (capture("^(?<s>[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(\\.[0-9]+)?(?<z>Z|[+-][0-9]{2}:[0-9]{2})$")
       | (.s + "Z" | fromdateiso8601)
         - (if .z == "Z" then 0
            else (if .z[0:1] == "-" then -1 else 1 end)
                 * ((.z[1:3] | tonumber) * 3600 + (.z[4:6] | tonumber) * 60)
            end)) catch null)
  // "bad";
(. // [])[] | (.keep // [])[] | [(.time | epoch), .time, .id] | @tsv'
restic forget --dry-run --json --no-lock --no-cache \
  --keep-daily "$KEEP_DAILY" --keep-weekly "$KEEP_WEEKLY" --keep-monthly "$KEEP_MONTHLY" \
  >"$work/plan.json" || die "restic forget --dry-run"
jq -r "$JQ_KEPT" "$work/plan.json" >"$work/kept.tsv" || die "can't read the retention plan"
grep -q '^bad' "$work/kept.tsv" && die "a kept snapshot has an unreadable time"
sort -n -k1,1 "$work/kept.tsv" >"$work/kept.sorted"
total=$(restic snapshots --no-lock --no-cache --json | jq length) || die "restic snapshots"

echo "$user ($owner): the policy keeps $(wc -l <"$work/kept.sorted") of $total snapshots (daily $KEEP_DAILY, weekly $KEEP_WEEKLY, monthly $KEEP_MONTHLY); $(wc -l <"$work/vm") VM-made in the evidence, $(wc -l <"$work/vetted") vetted before"
stop=0
: >"$work/approve"
tab=$(printf '\t')
while IFS="$tab" read -r epoch time id; do
  if ! printf '%s' "$id" | grep -qx "$hex"; then
    source="NOT VM-MADE (not a 64-hex ID)"
    stop=$((stop + 1))
  elif grep -qx "$id" "$work/vm"; then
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

if [ "$stop" -ne 0 ]; then
  echo "STOP: $stop kept snapshot(s) neither VM-made nor vetted. Don't prune; take $user to the CEO."
  exit 1
fi
now=$(utc "$(date -u +%s)")
while read -r id; do
  printf '%s vetted=%s\n' "$id" "$now" >>"$vetted" || die "can't append to $vetted"
done <"$work/approve"
echo "PASS: every kept snapshot is VM-made or vetted; $(wc -l <"$work/approve") newly vetted in $vetted"
