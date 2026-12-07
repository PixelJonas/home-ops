#!/usr/bin/env bash

set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
data_root=${GITEA_DATA_ROOT:-/data}
repo_root=${GITEA_REPOSITORY_ROOT:-"$data_root/git/gitea-repositories"}
lock_dir="$data_root/gitea/starknet"
lock="$lock_dir/workflow-lock"

mkdir -p "$lock_dir"
cp "$script_dir/workflow-lock.sh" "$lock.tmp"
chmod 0555 "$lock.tmp"
mv -f "$lock.tmp" "$lock"

while IFS= read -r repo || [ -n "$repo" ]; do
  case "$repo" in
    "" | \#*) continue ;;
  esac
  if [[ ! "$repo" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    echo "Invalid workflow-lock repository entry: $repo" >&2
    exit 1
  fi

  repo_dir="$repo_root/${repo,,}.git"
  if [ ! -d "$repo_dir" ]; then
    echo "Workflow-lock repository does not exist: $repo" >&2
    exit 1
  fi

  mkdir -p "$repo_dir/hooks/pre-receive.d"
  ln -sfn "$lock" "$repo_dir/hooks/pre-receive.d/starknet-workflow-lock"
done <"$script_dir/workflow-lock-repos"
