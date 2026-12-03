#!/bin/bash
# Job/penpot-assets-verify-t5adfedec (README.md step R4, volsync-restore.md
# section 3): compare the restored assets with the live capture manifest
# without changing them (read-only PVC, so the kubelet applies no fsGroup).
#
# Checks, all required for PASS:
# - path, type, mode (incl. setgid/sticky), size and sha256 identical to the
#   capture, as sets;
# - numeric ownership: the scratch namespace has its own UID range, so the
#   unprivileged restore mover can't reproduce the live UID/GID. Every
#   captured owner uid:gid must map to exactly one restored owner and back
#   (same partition of paths by owner); the mapping is printed as evidence;
# - every entry readable by this restricted-v2 identity (the same namespace
#   UID the scratch Penpot pods get). SELinux MCS labels are per namespace
#   and deliberately not compared.
# Refuses (exit 64) while /config holds the committed sentinels; fails (exit 1)
# on an empty volume or any mismatch. Prints paths of differences (Penpot
# object keys), counts and hashes only, never file content.
set -euo pipefail
export LC_ALL=C

cfg=/config
root=/assets
work=/work
sentinel=UNSET-t5adfedec

val() { tr -d '[:space:]' < "$cfg/$1"; }
refuse() { echo "RESULT REFUSED $*"; exit 64; }
fail() { echo "RESULT FAIL $*"; exit 1; }

for k in RECOVERY_SET_ID EXPECTED_ENTRY_COUNT EXPECTED_MANIFEST_SHA256; do
  v="$(val "$k")"
  if [ -z "$v" ] || [ "$v" = "$sentinel" ]; then refuse "$k not filled"; fi
done
set_id="$(val RECOVERY_SET_ID)"
exp_count="$(val EXPECTED_ENTRY_COUNT)"
exp_msha="$(val EXPECTED_MANIFEST_SHA256)"
[[ "$set_id" =~ ^t5adfedec-[0-9]{8}T[0-9]{6}Z$ ]] || refuse "RECOVERY_SET_ID format"
[[ "$exp_count" =~ ^[1-9][0-9]*$ ]] || refuse "EXPECTED_ENTRY_COUNT format"
[[ "$exp_msha" =~ ^[0-9a-f]{64}$ ]] || refuse "EXPECTED_MANIFEST_SHA256 format"

expected="$cfg/manifest.tsv"
# The ConfigMap copy must be byte-identical to the capture output.
[ "$(sha256sum "$expected" | cut -c1-64)" = "$exp_msha" ] || refuse "manifest.tsv sha256 differs from EXPECTED_MANIFEST_SHA256"
[ "$(wc -l < "$expected")" = "$exp_count" ] || refuse "manifest.tsv line count differs from EXPECTED_ENTRY_COUNT"

echo "SET $set_id"
echo "SCRIPT_SHA256 verify=$(sha256sum "$0" | cut -c1-64) manifest=$(sha256sum /scripts/asset-manifest.sh | cut -c1-64)"
echo "RUNTIME uid=$(id -u) gid=$(id -g) groups=$(id -G | tr ' ' ',')"
echo "ROOT $(stat -c 'mode=%a uid=%u gid=%g' "$root")"
[ -n "$(find "$root" -mindepth 1 -print -quit)" ] || fail "restored volume is empty (restore not run?)"

bash /scripts/asset-manifest.sh "$root" > "$work/restored.tsv"
echo "MANIFEST_SHA256 restored=$(sha256sum "$work/restored.tsv" | cut -c1-64) expected=$exp_msha"
echo "ENTRIES restored=$(wc -l < "$work/restored.tsv") expected=$exp_count"

# 1. Content: everything but uid/gid (columns 4 and 5).
cut -f1-3,6- "$expected" | sort > "$work/exp.content"
cut -f1-3,6- "$work/restored.tsv" | sort > "$work/res.content"
comm -23 "$work/exp.content" "$work/res.content" | cut -f1 > "$work/missing"
comm -13 "$work/exp.content" "$work/res.content" | cut -f1 > "$work/extra"
n_missing="$(wc -l < "$work/missing")"
n_extra="$(wc -l < "$work/extra")"
echo "CONTENT expected_not_restored=$n_missing restored_not_expected=$n_extra"
head -n 50 "$work/missing" | sed 's/^/  EXPECTED_NOT_RESTORED /'
head -n 50 "$work/extra" | sed 's/^/  RESTORED_NOT_EXPECTED /'

# 2. Ownership: bijective uid:gid mapping over the same paths.
owners_ok=true
if ! awk -F'\t' '
  NR == FNR { own[$1] = $4 ":" $5; next }
  ($1 in own) {
    e = own[$1]; r = $4 ":" $5; n[e " -> " r]++
    if ((e in fwd) && fwd[e] != r) bad = 1
    if ((r in rev) && rev[r] != e) bad = 1
    fwd[e] = r; rev[r] = e
  }
  END {
    for (m in n) print "OWNER_MAP " m " entries=" n[m]
    exit bad
  }' "$expected" "$work/restored.tsv"; then
  owners_ok=false
fi
echo "OWNERSHIP bijective=$owners_ok"

# 3. Readability by this workload identity.
n_unreadable="$(find "$root" -mindepth 1 ! -readable -print | wc -l)"
echo "UNREADABLE $n_unreadable"

[ "$n_missing" = 0 ] && [ "$n_extra" = 0 ] || fail "content differs"
[ "$owners_ok" = true ] || fail "ownership mapping not bijective"
[ "$n_unreadable" = 0 ] || fail "unreadable entries"
echo "RESULT PASS"
