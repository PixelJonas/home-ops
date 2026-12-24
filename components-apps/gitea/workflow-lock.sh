#!/usr/bin/env bash

set -u

[ "${GITEA_PUSHER_NAME:-}" = "starknet" ] || exit 0

locked_paths=(
  .gitea/workflows
  .github/workflows
  .gitea/actions
  .github/actions
)
# infra-ops also holds the company's own guards, the leak hooks, and folders
# whose merge builds and publishes an image. No name counts as infra-ops.
if [ "${GITEA_REPO_NAME:-infra-ops}" = "infra-ops" ]; then
  locked_paths+=(
    'stacks/knowhere/ansible/roles/starknet_*'
    stacks/knowhere/ansible/host_vars/starknet.yml
    .githooks
    scripts/scan-blocklist.py
    containers
    stacks/midgard/bazzite
  )
fi
# home-ops holds the company's own guards (this lock, the Git server and its
# runners, the company's cluster rights, database and backups), and containers/,
# whose merge publishes an image. Argo CD deploys every merge there.
if [ "${GITEA_REPO_NAME:-home-ops}" = "home-ops" ]; then
  locked_paths+=(
    components-apps/gitea
    components-apps/gitea-runners-sakaar
    components-apps/starknet
    components-infra/starknet-infra
    components-infra/starknet-restic
    components-infra/starknet/base/external-secret-cloudinit.yaml
    containers
  )
fi
default_ref=""
default_tip=""
status=0
git_read=(git --no-replace-objects)

while read -r old_tip new_tip ref extra; do
  if [ -z "${old_tip:-}" ] || [ -z "${new_tip:-}" ] || [ -z "${ref:-}" ] || [ -n "${extra:-}" ]; then
    echo "Workflow lock: malformed ref update; refusing safely. Contact the Infrastructure Service Team." >&2
    status=1
    continue
  fi

  case "$ref" in
    refs/replace/*)
      echo "Workflow lock: replacement refs are forbidden for starknet; refused $ref." >&2
      status=1
      continue
      ;;
    # Every other ref is checked, not only branches: Workers open their PRs
    # with AGit pushes to refs/for/<base>/<topic>, and Gitea runs the PR's own
    # workflow files.
  esac

  if [[ "$new_tip" =~ ^0+$ ]]; then
    continue
  fi

  if [ -z "$default_tip" ]; then
    if ! default_ref=$("${git_read[@]}" symbolic-ref --quiet HEAD) ||
      ! default_tip=$("${git_read[@]}" rev-parse --verify "$default_ref^{commit}" 2>/dev/null); then
      echo "Workflow lock: cannot resolve the current default branch; refusing safely. Contact the Infrastructure Service Team." >&2
      status=1
      continue
    fi
  fi

  if ! "${git_read[@]}" cat-file -e "$new_tip^{commit}" 2>/dev/null; then
    echo "Workflow lock: cannot resolve the new tip of $ref; refusing safely. Contact the Infrastructure Service Team." >&2
    status=1
    continue
  fi

  if ! differences=$("${git_read[@]}" diff --name-status "$default_tip" "$new_tip" -- "${locked_paths[@]}"); then
    echo "Workflow lock: cannot compare $ref with the default branch; refusing safely. Contact the Infrastructure Service Team." >&2
    status=1
    continue
  fi

  if [ -n "$differences" ]; then
    default_branch=${default_ref#refs/heads/}
    {
      echo "Workflow lock: refused $ref because its tip differs from default branch '$default_branch' in locked paths:"
      echo "$differences"
      echo "Merge the current default branch ('$default_branch') into your branch so these paths match exactly, then retry."
      echo "If you intended to change them, ask the Infrastructure Service Team to make that change instead."
    } >&2
    status=1
  fi
done

exit "$status"
