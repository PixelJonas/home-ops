#!/usr/bin/env bash
# CI only (pull_request events): merge the PR's base branch into the
# checked-out PR head, so the checks test what merging would produce instead of
# the head alone. The merge commit
# stays in the job's checkout and is never pushed. Needs the full history
# (actions/checkout `fetch-depth: 0`).
#
# Usage: ci-merge-base.sh <base-branch>
set -euo pipefail

base="${1:?usage: ci-merge-base.sh <base-branch>}"

# Throwaway identity for the local merge commit (the runner has none).
export GIT_AUTHOR_NAME="CI merge"
export GIT_AUTHOR_EMAIL="ci-merge@localhost.invalid"
export GIT_COMMITTER_NAME="$GIT_AUTHOR_NAME"
export GIT_COMMITTER_EMAIL="$GIT_AUTHOR_EMAIL"

git fetch --no-tags origin "+refs/heads/${base}:refs/remotes/origin/${base}"
echo "PR head $(git rev-parse --short HEAD), ${base} $(git rev-parse --short "origin/${base}")"

if ! git merge --no-edit --no-ff --no-verify "origin/${base}"; then
  conflicts=$(git diff --name-only --diff-filter=U | sed 's/^/  /' || true)
  git merge --abort >/dev/null 2>&1 || true
  if [ -n "$conflicts" ]; then
    echo "::error::PR conflicts with ${base}; rebase or merge ${base}"
    echo "Conflicting files:"
    echo "$conflicts"
  else
    echo "::error::Could not merge ${base} into the PR head (see the git output above)"
  fi
  exit 1
fi

echo "Checks run on $(git rev-parse --short HEAD): the PR head with ${base} merged in"
