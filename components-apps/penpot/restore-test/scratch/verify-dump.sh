#!/bin/bash
# Job/penpot-dump-verify-t5adfedec (README.md step R3, database-restore.md
# section 2 step 1): prove the restored backup.sql is exactly the captured
# dump, then stay up as the read-only dump helper for the copy into the
# scratch primary (database-restore.md section 3).
#
# Refuses (exit 64) while /config still holds the committed sentinels, and
# fails (exit 1) on a missing/empty restore or any mismatch. Prints sizes,
# hashes and check results only, never dump content.
set -euo pipefail
export LC_ALL=C

cfg=/config
dump=/dump/backup.sql
sentinel=UNSET-t5adfedec

val() { tr -d '[:space:]' < "$cfg/$1"; }
refuse() { echo "RESULT REFUSED $*"; exit 64; }
fail() { echo "RESULT FAIL $*"; exit 1; }

for k in RECOVERY_SET_ID EXPECTED_SIZE_BYTES EXPECTED_SHA256 HOLD_SECONDS; do
  v="$(val "$k")"
  if [ -z "$v" ] || [ "$v" = "$sentinel" ]; then refuse "$k not filled"; fi
done
set_id="$(val RECOVERY_SET_ID)"
exp_size="$(val EXPECTED_SIZE_BYTES)"
exp_sha="$(val EXPECTED_SHA256)"
hold="$(val HOLD_SECONDS)"
[[ "$set_id" =~ ^t5adfedec-[0-9]{8}T[0-9]{6}Z$ ]] || refuse "RECOVERY_SET_ID format"
[[ "$exp_size" =~ ^[1-9][0-9]*$ ]] || refuse "EXPECTED_SIZE_BYTES format"
[[ "$exp_sha" =~ ^[0-9a-f]{64}$ ]] || refuse "EXPECTED_SHA256 format"
[[ "$hold" =~ ^[0-9]+$ ]] || refuse "HOLD_SECONDS format"

echo "SET $set_id"
echo "SCRIPT_SHA256 $(sha256sum "$0" | cut -c1-64)"
echo "RUNTIME uid=$(id -u) gid=$(id -g) groups=$(id -G | tr ' ' ',')"
[ -f "$dump" ] || fail "backup.sql missing (restore not run or empty volume)"
[ -s "$dump" ] || fail "backup.sql empty"

size="$(stat -c %s "$dump")"
sha="$(sha256sum "$dump" | cut -c1-64)"
echo "SIZE restored=$size expected=$exp_size"
echo "SHA256 restored=$sha expected=$exp_sha"

# Cluster-dump footer: a final newline and only comment/blank lines after
# "-- PostgreSQL database cluster dump complete" (database-restore.md, the
# per-database footer is not the end).
footer=missing
if [ "$(tail -c 1 "$dump" | od -An -tx1 | tr -d ' ')" = "0a" ] &&
   tail -n 50 "$dump" | awk '
     $0 == "-- PostgreSQL database cluster dump complete" { found = 1; bad = 0; next }
     found && !/^(--.*)?[[:space:]]*$/ { bad = 1 }
     END { exit !(found && !bad) }'; then
  footer=ok
fi
echo "FOOTER $footer"

[ "$size" = "$exp_size" ] || fail "size mismatch"
[ "$sha" = "$exp_sha" ] || fail "sha256 mismatch"
[ "$footer" = ok ] || fail "cluster-dump footer"
echo "RESULT PASS"

# Read-only helper window for the copy (README step R5). Ends early when the
# operator runs: oc exec <pod> -- touch /work/release
echo "HOLD up to ${hold}s; release with: touch /work/release"
end=$((SECONDS + hold))
while [ ! -e /work/release ] && [ "$SECONDS" -lt "$end" ]; do sleep 5; done
echo "HOLD released"
