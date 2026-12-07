#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]] || [[ $1 != "altus" && $1 != "sakaar" ]]; then
  echo "usage: $0 <altus|sakaar>" >&2
  exit 2
fi

cluster=$1
identity=system:serviceaccount:starknet-agents:starknet-infra
baseline=starknet-infra-defaults-only

for command in oc-sa python3; do
  command -v "$command" >/dev/null || {
    echo "$command is required" >&2
    exit 2
  }
done

workdir=$(mktemp -d "${TMPDIR:-/tmp}/starknet-s3-2.XXXXXX")
trap 'rm -rf "$workdir"' EXIT

oc-sa "$cluster" auth can-i --list --as="$identity" >"$workdir/actual"
oc-sa "$cluster" auth can-i --list \
  --as="$baseline" \
  --as-group=system:authenticated \
  --as-group=system:serviceaccounts >"$workdir/defaults"
oc-sa "$cluster" get clusterrole starknet-infra-reader -o json >"$workdir/role.json"

python3 - "$workdir/actual" "$workdir/defaults" "$workdir/role.json" <<'PY'
import json
import sys


def read_rows(path):
    with open(path, encoding="utf-8") as stream:
        lines = stream.read().splitlines()
    if not lines:
        raise ValueError(f"{path}: empty can-i --list output")
    header = lines[0]
    headings = ("Resources", "Non-Resource URLs", "Resource Names", "Verbs")
    starts = [header.index(heading) for heading in headings]
    rows = set()
    for line in lines[1:]:
        if not line.strip() or set(line) <= {"-", " "}:
            continue
        fields = []
        for index, start in enumerate(starts):
            end = starts[index + 1] if index + 1 < len(starts) else None
            fields.append(line[start:end].strip() or "[]")
        rows.add(tuple(fields))
    return rows


def bracketed(values):
    return "[" + " ".join(sorted(values)) + "]"


actual = read_rows(sys.argv[1])
defaults = read_rows(sys.argv[2])
with open(sys.argv[3], encoding="utf-8") as stream:
    role = json.load(stream)

role_rows = set()
for rule in role.get("rules", []):
    verbs = bracketed(rule.get("verbs", []))
    names = bracketed(rule.get("resourceNames", []))
    for api_group in rule.get("apiGroups", []):
        suffix = f".{api_group}" if api_group else ""
        for resource in rule.get("resources", []):
            role_rows.add((f"{resource}{suffix}", "[]", names, verbs))
    if rule.get("nonResourceURLs"):
        role_rows.add(("[]", bracketed(rule["nonResourceURLs"]), names, verbs))

expected = defaults | role_rows
missing = expected - actual
unexpected = actual - expected
if missing or unexpected:
    for label, rows in (("missing", missing), ("unexpected", unexpected)):
        for row in sorted(rows):
            print(f"{label}: " + " | ".join(row), file=sys.stderr)
    sys.exit(1)

print("ok: can-i --list exactly matches starknet-infra-reader plus authenticated-user defaults")
PY

expect_no() {
  local description=$1
  shift
  local output
  local status

  set +e
  output=$("$@" 2>&1)
  status=$?
  set -e

  if [[ $status -eq 0 ]]; then
    echo "not ok: $description unexpectedly returned yes" >&2
    exit 1
  fi
  if [[ $output != "no" ]]; then
    echo "not ok: $description did not return a clean no (exit $status): $output" >&2
    exit 1
  fi
  echo "ok: $description: no"
}

auth=(oc-sa "$cluster" auth can-i --as="$identity")

expect_no "Secret reads" "${auth[@]}" get secrets --all-namespaces
expect_no "imagestream credential reads" "${auth[@]}" get imagestreams/secrets --all-namespaces
expect_no "pod exec" "${auth[@]}" create pods --subresource=exec --namespace=starknet-agents
expect_no "pod attach" "${auth[@]}" create pods --subresource=attach --namespace=starknet-agents
expect_no "pod port-forward" "${auth[@]}" create pods --subresource=portforward --namespace=starknet-agents
expect_no "ServiceAccount token creation" "${auth[@]}" create serviceaccounts --subresource=token --namespace=starknet-agents
expect_no "node proxy" "${auth[@]}" get nodes --subresource=proxy
expect_no "MachineConfig reads" "${auth[@]}" get machineconfigs.machineconfiguration.openshift.io
expect_no "KubeVirt console" "${auth[@]}" get virtualmachineinstances/console.subresources.kubevirt.io --all-namespaces
expect_no "KubeVirt VNC" "${auth[@]}" get virtualmachineinstances/vnc.subresources.kubevirt.io --all-namespaces

for resource in \
  clusterroles.rbac.authorization.k8s.io \
  clusterrolebindings.rbac.authorization.k8s.io \
  roles.rbac.authorization.k8s.io \
  rolebindings.rbac.authorization.k8s.io \
  securitycontextconstraints.security.openshift.io; do
  expect_no "$resource reads" "${auth[@]}" get "$resource" --all-namespaces
done

for verb in create update patch delete; do
  expect_no "$verb on all resources" "${auth[@]}" "$verb" '*' --all-namespaces
done

echo "ok: $cluster starknet-infra authorization contract"
