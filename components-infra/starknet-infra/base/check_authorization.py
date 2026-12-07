#!/usr/bin/env python3

import json
import os
import stat
import subprocess
import sys

CONFIG_DIR = "/config"
WORK_DIR = "/work"
TOKEN_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/token"
CA_PATH = "/var/run/secrets/kubernetes.io/serviceaccount/ca.crt"


class CheckError(RuntimeError):
    pass


def write_kubeconfig(work_dir=WORK_DIR, token_path=TOKEN_PATH, ca_path=CA_PATH):
    with open(token_path, encoding="utf-8") as stream:
        token = stream.read().strip()
    if not token:
        raise CheckError("the projected ServiceAccount token is empty")

    os.makedirs(work_dir, exist_ok=True)
    path = os.path.join(work_dir, "kubeconfig")
    document = {
        "apiVersion": "v1",
        "kind": "Config",
        "preferences": {},
        "clusters": [
            {
                "name": "in-cluster",
                "cluster": {
                    "server": "https://kubernetes.default.svc",
                    "certificate-authority": ca_path,
                },
            }
        ],
        "users": [{"name": "serviceaccount", "user": {"token": token}}],
        "contexts": [
            {
                "name": "in-cluster",
                "context": {"cluster": "in-cluster", "user": "serviceaccount"},
            }
        ],
        "current-context": "in-cluster",
    }
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
        os.fchmod(stream.fileno(), 0o600)
        json.dump(document, stream)
    if stat.S_IMODE(os.stat(path).st_mode) != 0o600:
        raise CheckError("kubeconfig permissions are not 0600")
    return path


def run_oc(arguments, env, runner=subprocess.run):
    return runner(
        ["oc", *arguments],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        env=env,
        check=False,
    )


def require_clean_success(result, description):
    if result.stderr:
        raise CheckError(f"{description} emitted stderr: {result.stderr.strip()}")
    if result.returncode != 0:
        raise CheckError(
            f"{description} exited {result.returncode}: {result.stdout.strip()}"
        )


def list_namespaces(env, runner=subprocess.run):
    result = run_oc(["get", "namespaces", "-o", "json"], env, runner)
    require_clean_success(result, "namespace listing")
    try:
        items = json.loads(result.stdout)["items"]
        namespaces = sorted(item["metadata"]["name"] for item in items)
    except (KeyError, TypeError, json.JSONDecodeError) as error:
        raise CheckError(f"invalid namespace listing: {error}") from error
    if not namespaces:
        raise CheckError("namespace listing returned no namespaces")
    return namespaces


def parse_column(value):
    value = value.strip()
    if not value or value == "[]":
        return []
    if value.startswith("[") and value.endswith("]"):
        return value[1:-1].split()
    if value.startswith("[") or value.endswith("]"):
        raise CheckError(f"malformed can-i column: {value}")
    return [value]


def parse_rules_table(output):
    lines = output.splitlines()
    if not lines:
        raise CheckError("empty can-i --list output")
    headings = ("Resources", "Non-Resource URLs", "Resource Names", "Verbs")
    try:
        starts = [lines[0].index(heading) for heading in headings]
    except ValueError as error:
        raise CheckError(f"invalid can-i --list header: {error}") from error

    permissions = set()
    for line in lines[1:]:
        if not line.strip():
            continue
        fields = []
        for index, start in enumerate(starts):
            end = starts[index + 1] if index + 1 < len(starts) else None
            fields.append(line[start:end].strip())
        resources, urls, names, verbs = (parse_column(field) for field in fields)
        if bool(resources) == bool(urls) or not verbs:
            raise CheckError(f"invalid can-i --list row: {line}")
        for verb in verbs:
            for resource in resources:
                for name in names or [""]:
                    permissions.add((resource, "", name, verb))
            for url in urls:
                permissions.add(("", url, "", verb))
    return permissions


def canonical_resource(resource, api_group):
    base, separator, subresource = resource.partition("/")
    if api_group:
        base += f".{api_group}"
    return base + separator + subresource


def permissions_from_rules(rules):
    permissions = set()
    for rule in rules:
        names = rule.get("resourceNames", []) or [""]
        for verb in rule.get("verbs", []):
            for group in rule.get("apiGroups", [""]):
                for resource in rule.get("resources", []):
                    for name in names:
                        permissions.add((canonical_resource(resource, group), "", name, verb))
            for url in rule.get("nonResourceURLs", []):
                permissions.add(("", url, "", verb))
    return permissions


def expected_permissions(role, defaults, namespace):
    rules = list(role["rules"]) + list(defaults["global"])
    rules += defaults["namespaces"].get(namespace, [])
    return permissions_from_rules(rules)


def format_permission(permission):
    resource, url, name, verb = permission
    target = resource or url
    if name:
        target += f"/{name}"
    return f"{target} {verb}"


def review_namespace(namespace, role, defaults, env, runner=subprocess.run):
    result = run_oc(
        ["auth", "can-i", "--list", f"--namespace={namespace}"], env, runner
    )
    require_clean_success(result, f"rules review for namespace {namespace}")
    actual = parse_rules_table(result.stdout)
    expected = expected_permissions(role, defaults, namespace)
    missing = expected - actual
    unexpected = actual - expected
    if missing or unexpected:
        details = []
        for label, permissions in (("missing", missing), ("unexpected", unexpected)):
            for permission in sorted(permissions):
                details.append(f"{label}: {format_permission(permission)}")
        raise CheckError(
            f"namespace {namespace} permissions differ: " + "; ".join(details)
        )
    print(f"ok: namespace {namespace} effective permissions", flush=True)


DENIALS = [
    ("Secret reads", ["get", "secrets", "--all-namespaces"]),
    (
        "imagestream credential reads",
        [
            "get",
            "imagestreams.image.openshift.io",
            "--subresource=secrets",
            "--all-namespaces",
        ],
    ),
    (
        "pod exec",
        ["create", "pods", "--subresource=exec", "--all-namespaces"],
    ),
    (
        "pod attach",
        ["create", "pods", "--subresource=attach", "--all-namespaces"],
    ),
    (
        "pod port-forward",
        ["create", "pods", "--subresource=portforward", "--all-namespaces"],
    ),
    (
        "ServiceAccount token creation",
        [
            "create",
            "serviceaccounts",
            "--subresource=token",
            "--all-namespaces",
        ],
    ),
    (
        "node proxy",
        ["get", "nodes", "--subresource=proxy", "--all-namespaces"],
    ),
    (
        "MachineConfig reads",
        [
            "get",
            "machineconfigs.machineconfiguration.openshift.io",
            "--all-namespaces",
        ],
    ),
    (
        "KubeVirt console",
        [
            "get",
            "virtualmachineinstances.subresources.kubevirt.io",
            "--subresource=console",
            "--all-namespaces",
        ],
    ),
    (
        "KubeVirt VNC",
        [
            "get",
            "virtualmachineinstances.subresources.kubevirt.io",
            "--subresource=vnc",
            "--all-namespaces",
        ],
    ),
    (
        "SCC reads",
        [
            "get",
            "securitycontextconstraints.security.openshift.io",
            "--all-namespaces",
        ],
    ),
]
for write_verb in ("create", "update", "patch", "delete"):
    DENIALS.append(
        (
            f"{write_verb} on all resources",
            [write_verb, "*", "--all-namespaces"],
        )
    )


def api_group_served(group, env, runner=subprocess.run):
    result = run_oc(
        ["api-resources", f"--api-group={group}", "-o", "name"], env, runner
    )
    require_clean_success(result, f"discovery for API group {group}")
    return bool(result.stdout.strip())


def expect_no(description, arguments, env, runner=subprocess.run):
    result = run_oc(["auth", "can-i", *arguments], env, runner)
    if result.stderr:
        raise CheckError(f"{description} emitted stderr: {result.stderr.strip()}")
    if result.returncode == 1 and result.stdout in ("no", "no\n"):
        print(f"ok: {description}: no", flush=True)
        return
    if result.returncode == 0:
        raise CheckError(f"{description} unexpectedly returned yes")
    raise CheckError(
        f"{description} did not return an exact no: exit {result.returncode}, "
        f"stdout {result.stdout.strip()!r}"
    )


def run_checks(config_dir, env, runner=subprocess.run, defaults_path=None):
    with open(os.path.join(config_dir, "clusterrole.json"), encoding="utf-8") as stream:
        role = json.load(stream)
    if defaults_path is None:
        defaults_path = os.path.join(config_dir, "openshift-defaults.json")
    with open(defaults_path, encoding="utf-8") as stream:
        defaults = json.load(stream)

    namespaces = list_namespaces(env, runner)
    for namespace in namespaces:
        review_namespace(namespace, role, defaults, env, runner)
    kubevirt_subresources_served = api_group_served(
        "subresources.kubevirt.io", env, runner
    )
    for description, arguments in DENIALS:
        if (
            description in ("KubeVirt console", "KubeVirt VNC")
            and not kubevirt_subresources_served
        ):
            print(f"ok: {description}: API group not served", flush=True)
            continue
        expect_no(description, arguments, env, runner)
    print(f"ok: authorization contract in {len(namespaces)} namespaces", flush=True)


def main():
    try:
        kubeconfig = write_kubeconfig()
        env = os.environ.copy()
        env["KUBECONFIG"] = kubeconfig
        run_checks(CONFIG_DIR, env)
    except (CheckError, OSError, KeyError, ValueError) as error:
        print(f"authorization check failed: {error}", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
