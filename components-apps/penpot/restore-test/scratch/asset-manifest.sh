#!/bin/bash
# Penpot assets manifest, format v1 (kanban t_5adfedec restore drill).
# The SAME file produces both sides of the comparison: the live capture Job
# penpot-asset-manifest-t5adfedec and Job/penpot-assets-verify-t5adfedec.
# Never edit it between capture and verify; both Jobs print its sha256.
#
# Usage: asset-manifest.sh <root>. Prints one line per regular file below
# <root>, sorted bytewise:
#   path TAB type TAB mode TAB uid TAB gid TAB size TAB sha256<TWO SPACES>absolute-path
# type: find %y; mode: octal incl. setuid/setgid/sticky. Reads only; prints no
# file content. Directory entries are intentionally excluded (76 files in the
# approved capture); paths, ownership, modes, sizes and hashes are compared.
set -euo pipefail
export LC_ALL=C

root="${1:?usage: asset-manifest.sh <root>}"
cd "$root"

# Penpot object keys are hex/UUID paths. Refuse names the TSV format can't
# carry rather than emit an ambiguous manifest.
if [ -n "$(find . -mindepth 1 \( -name $'*\t*' -o -name $'*\n*' -o -name '*\\*' \) -print -quit)" ]; then
  echo "asset-manifest: unsupported character (tab, newline or backslash) in a path" >&2
  exit 65
fi

find "$root" -xdev -type f -printf '%P\t%y\t%m\t%u\t%g\t%s\t' -exec sha256sum '{}' \; | sort
