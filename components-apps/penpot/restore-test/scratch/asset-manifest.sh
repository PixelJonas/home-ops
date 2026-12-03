#!/bin/bash
# Penpot assets manifest, format v1 (kanban t_5adfedec restore drill).
# The SAME file produces both sides of the comparison: the live capture Job
# penpot-asset-manifest-t5adfedec (README.md step C3) and
# Job/penpot-assets-verify-t5adfedec. Never edit it between capture and verify;
# both Jobs print its sha256.
#
# Usage: asset-manifest.sh <root>. Prints one line per entry below <root>
# (the root directory itself is compared separately), sorted bytewise:
#   path TAB type TAB mode TAB uid TAB gid TAB size TAB sha256|link-target|-
# type: find %y (f d l ...); mode: octal incl. setuid/setgid/sticky; size and
# sha256 for regular files only. Reads only; prints no file content.
set -euo pipefail
export LC_ALL=C

root="${1:?usage: asset-manifest.sh <root>}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
cd "$root"

# Penpot object keys are hex/UUID paths. Refuse names the TSV format can't
# carry rather than emit an ambiguous manifest.
if [ -n "$(find . -mindepth 1 \( -name $'*\t*' -o -name $'*\n*' -o -name '*\\*' \) -print -quit)" ]; then
  echo "asset-manifest: unsupported character (tab, newline or backslash) in a path" >&2
  exit 65
fi

find . -mindepth 1 -printf '%p\t%y\t%m\t%U\t%G\t%s\t%l\n' > "$work/meta"
find . -mindepth 1 -type f -print0 | xargs -0 -r sha256sum > "$work/sha"

awk -F'\t' -v OFS='\t' '
  NR == FNR { sha[substr($0, 67)] = substr($0, 1, 64); next }
  $2 == "f" { print $1, $2, $3, $4, $5, $6, sha[$1]; next }
  $2 == "l" { print $1, $2, $3, $4, $5, "-", $7; next }
            { print $1, $2, $3, $4, $5, "-", "-" }
' "$work/sha" "$work/meta" | sort
