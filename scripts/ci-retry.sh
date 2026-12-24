#!/usr/bin/env bash
# CI only: run a command up to 3 times (large tool downloads from GitHub flake).
set -uo pipefail
for attempt in 1 2 3; do
  timeout 600 "$@" && exit 0
  echo "attempt $attempt failed: $1 ${2:-}" >&2
  sleep $((attempt * 10))
done
exit 1
