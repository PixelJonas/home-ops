#!/usr/bin/env bash
# verify.sh — the lean local check for agents (`mise run verify`).
#
# Checks only what the branch changed against origin/main (merge base, plus
# uncommitted and untracked files) and prints what it ran and skipped:
#   - yamllint on changed YAML (the whole repo when .yamllint changed)
#   - shellcheck on changed shell scripts (and mise file tasks), actionlint + zizmor on changed
#     workflows, hadolint on changed Containerfiles/Dockerfiles
#   - gitleaks over the branch's commits and the uncommitted diff
#   - validate_manifests.sh --changed: renders only the build targets that
#     pull in a changed path (bases and templates select their dependents),
#     at most 2 in parallel. A change to a validator input (this script,
#     validate_manifests.sh, .kube-linter.yaml, the stateful-guards checker
#     or its opt-out list, a renderer pin in mise.toml/mise.lock) or a path
#     it can't map renders every top-level target.
#   - repo-specific tests whose inputs changed (hogwarts drill, promtool,
#     the stateful-guards checker and manifest validator unit tests), when
#     the repo has them
#
# CI runs everything in full on the PR (and --all nightly); don't run the
# full validate_manifests.sh locally unless you are debugging it.
#
# Environment: VERIFY_BASE (default origin/main), VERIFY_JOBS (default 2),
# VERIFY_FULL=1 renders every top-level target instead of the changed ones.
#
# This script is kept identical in home-ops and private-ops: port a change
# to both copies.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 2

BASE_REF="${VERIFY_BASE:-origin/main}"
JOBS="${VERIFY_JOBS:-2}"
FULL="${VERIFY_FULL:-0}"

ran=()
skipped=()
failed=()

run() {
  local name="$1"
  shift
  if [ "${1#./}" = "$1" ] && ! command -v "$1" >/dev/null 2>&1; then
    skipped+=("$name ($1 not installed; run via mise)")
    return
  fi
  echo
  echo "== $name"
  if "$@"; then
    ran+=("$name")
  else
    failed+=("$name")
  fi
}

skip() { skipped+=("$1"); }

if ! base="$(git merge-base "$BASE_REF" HEAD 2>/dev/null)"; then
  echo "Cannot find the merge base with $BASE_REF (run: git fetch origin)" >&2
  exit 2
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

{
  git diff --name-only --no-renames "$base"
  git ls-files --others --exclude-standard
} | sort -u >"$work/all"
# Changed paths that still exist (checks need a file to read).
while IFS= read -r f; do
  [ -e "$f" ] && printf '%s\n' "$f"
done <"$work/all" >"$work/present"

echo "Changed since $(git rev-parse --short "$base") ($BASE_REF): $(wc -l <"$work/all") paths"

# pick REGEX: existing changed paths matching REGEX, newline-separated, read
# into arrays with read -a (no mapfile: macOS ships bash 3.2).
pick() { grep -E "$1" "$work/present" || true; }
IFS=$'\n' read -r -d '' -a yaml_files < <(pick '\.ya?ml$')
IFS=$'\n' read -r -d '' -a sh_files < <(pick '(\.sh$|^mise/tasks/)')
IFS=$'\n' read -r -d '' -a wf_files < <(pick '^\.github/workflows/.*\.ya?ml$')
IFS=$'\n' read -r -d '' -a docker_files < <(pick '(^|/)(Containerfile|Dockerfile)[^/]*$')
git ls-files --others --exclude-standard >"$work/untracked"

# --- static checks on changed files -----------------------------------------
if grep -qx '.yamllint' "$work/all"; then
  run "yamllint (config changed: whole repo)" yamllint .
elif [ "${#yaml_files[@]}" -gt 0 ]; then
  run "yamllint (${#yaml_files[@]} files)" yamllint "${yaml_files[@]}"
else
  skip "yamllint (no YAML changed)"
fi

if [ "${#sh_files[@]}" -gt 0 ]; then
  run "shellcheck (${#sh_files[@]} files)" shellcheck "${sh_files[@]}"
else
  skip "shellcheck (no shell script changed)"
fi

if [ "${#wf_files[@]}" -gt 0 ]; then
  run "actionlint" actionlint "${wf_files[@]}"
  run "zizmor" zizmor "${wf_files[@]}"
else
  skip "actionlint, zizmor (no workflow changed)"
fi

if [ "${#docker_files[@]}" -gt 0 ]; then
  run "hadolint" hadolint "${docker_files[@]}"
else
  skip "hadolint (no Containerfile changed)"
fi

leaks() {
  local rc=0 f
  local -a opts=(--redact --no-banner --config .gitleaks.toml)
  if [ "$(git rev-parse HEAD)" != "$base" ]; then
    gitleaks git "${opts[@]}" --log-opts="$base..HEAD" . || rc=1
  fi
  gitleaks git "${opts[@]}" --pre-commit --staged . || rc=1
  gitleaks git "${opts[@]}" --pre-commit . || rc=1
  while IFS= read -r f; do
    [ -f "$f" ] && { gitleaks dir "${opts[@]}" "$f" || rc=1; }
  done <"$work/untracked"
  return "$rc"
}
run "gitleaks (branch commits, staged, unstaged, untracked)" leaks

# --- manifests ---------------------------------------------------------------
global_reason=""
for f in scripts/validate_manifests.sh .kube-linter.yaml scripts/check_stateful_guards.py .github/stateful-guard-optout.txt; do
  grep -qx "$f" "$work/all" && global_reason="$f changed"
done
if grep -qE '^[+-].*(kustomize|helm|kubeconform|kube-linter|mikefarah/yq)' \
  < <(git diff "$base" -- mise.toml mise.lock); then
  global_reason="a renderer pin in mise.toml/mise.lock changed"
fi
[ "$FULL" = 1 ] && global_reason="VERIFY_FULL=1"

grep -E '^(bootstrap|components-[^/]+|templates)/' "$work/all" | grep -vE '\.md$' >"$work/manifests" || true

if [ -z "$global_reason" ] && [ -s "$work/manifests" ]; then
  echo
  echo "== mapping $(wc -l <"$work/manifests") changed manifest paths to build targets"
  # validate_manifests writes the paths no kustomization renders to
  # <list>.unmapped; an existing one widens the render below to every target.
  run "validate_manifests (changed targets, -j $JOBS)" \
    ./scripts/validate_manifests.sh --skip-yamllint -j "$JOBS" -d . --changed "$work/manifests"
  unmapped=()
  while IFS= read -r f; do
    if [ -e "$f" ]; then
      unmapped+=("$f")
    else
      echo "note: $f was deleted and no kustomization references it"
    fi
  done <"$work/manifests.unmapped"
  if [ "${#unmapped[@]}" -gt 0 ]; then
    global_reason="no kustomization renders ${unmapped[*]}"
  fi
fi

if [ -n "$global_reason" ]; then
  echo
  echo "Rendering every top-level target: $global_reason"
  run "validate_manifests (all top-level targets, -j $JOBS)" \
    ./scripts/validate_manifests.sh --skip-yamllint -j "$JOBS" -d .
elif [ ! -s "$work/manifests" ]; then
  skip "validate_manifests (no manifest changed)"
fi

# --- repo-specific tests whose inputs changed --------------------------------
if [ -x scripts/test_hogwarts_drill.sh ]; then
  if grep -qE '^(components-infra/(hogwarts|restic-rest-server)/|scripts/(test|check)_hogwarts_drill)' "$work/all"; then
    run "hogwarts drill guard rails" ./scripts/test_hogwarts_drill.sh
  else
    skip "hogwarts drill (inputs unchanged)"
  fi
fi

if [ -f scripts/test_check_stateful_guards.py ]; then
  if grep -qE '^scripts/(test_)?check_stateful_guards\.py$' "$work/all"; then
    run "stateful-guards unit tests" python3 -I scripts/test_check_stateful_guards.py
  else
    skip "stateful-guards unit tests (checker unchanged)"
  fi
fi

if [ -f scripts/test_validate_manifests.py ]; then
  if grep -qE '^scripts/(validate_manifests\.sh|test_validate_manifests\.py)$' "$work/all"; then
    run "manifest-validator unit tests" python3 -I scripts/test_validate_manifests.py
  else
    skip "manifest-validator unit tests (validator unchanged)"
  fi
fi

if [ -f scripts/test_images_check.py ]; then
  if grep -qE '^(mise/tasks/images/check|scripts/test_images_check\.py)$' "$work/all"; then
    run "image-checker regression tests" python3 -I scripts/test_images_check.py
  else
    skip "image-checker regression tests (checker unchanged)"
  fi
fi

if [ -x scripts/test_prometheus_rules.sh ]; then
  if grep -qE '(prometheusrule\.yaml|/tests/[^/]+\.test\.yaml|^scripts/test_prometheus_rules\.sh)$' "$work/all"; then
    run "promtool rule tests" ./scripts/test_prometheus_rules.sh
  else
    skip "promtool rule tests (no rule changed)"
  fi
fi

if grep -qE '^\.github/renovate' "$work/all"; then
  skip "renovate config validator (CI runs it on this change)"
fi

# --- summary -----------------------------------------------------------------
echo
echo "== verify summary"
# ${a[@]+...}: empty arrays under set -u fail on bash < 4.4.
for x in ${ran[@]+"${ran[@]}"}; do echo "  ran:     $x"; done
for x in ${skipped[@]+"${skipped[@]}"}; do echo "  skipped: $x"; done
for x in ${failed[@]+"${failed[@]}"}; do echo "  FAILED:  $x"; done
echo "CI runs the full checks on the PR."
[ "${#failed[@]}" -eq 0 ]
