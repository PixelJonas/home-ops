#!/usr/bin/env python3

import contextlib
import importlib.util
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.path.join(ROOT, "components-infra", "starknet-infra", "base")
FIXTURES = os.path.join(ROOT, "scripts", "fixtures", "starknet-infra")
DEFAULTS = os.path.join(
    ROOT,
    "components-infra",
    "starknet-infra",
    "overlays",
    "sakaar",
    "openshift-defaults.json",
)
SPEC = importlib.util.spec_from_file_location(
    "check_authorization", os.path.join(BASE, "check_authorization.py")
)
checker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(checker)


def table(permissions):
    lines = [
        f"{'Resources':<100}{'Non-Resource URLs':<60}{'Resource Names':<30}Verbs"
    ]
    for resource, url, name, verb in sorted(permissions):
        lines.append(f"{resource:<100}{url:<60}{name:<30}{verb}")
    return "\n".join(lines) + "\n"


class FakeOc:
    namespaces = ("alpha", "beta", "openshift")

    def __init__(
        self,
        warning_namespace=None,
        warning_denial=None,
        drift_namespace=None,
        kubevirt_subresources_served=True,
    ):
        self.warning_namespace = warning_namespace
        self.warning_denial = warning_denial
        self.drift_namespace = drift_namespace
        self.kubevirt_subresources_served = kubevirt_subresources_served
        self.calls = []
        with open(os.path.join(BASE, "clusterrole.json"), encoding="utf-8") as stream:
            self.role = json.load(stream)
        with open(DEFAULTS, encoding="utf-8") as stream:
            self.defaults = json.load(stream)

    def __call__(self, argv, **kwargs):
        self.calls.append(argv)
        arguments = argv[1:]
        if arguments == [
            "api-resources",
            "--api-group=subresources.kubevirt.io",
            "-o",
            "name",
        ]:
            stdout = (
                "virtualmachineinstances.subresources.kubevirt.io\n"
                if self.kubevirt_subresources_served
                else ""
            )
            return subprocess.CompletedProcess(argv, 0, stdout, "")
        if arguments == ["get", "namespaces", "-o", "json"]:
            payload = {
                "items": [{"metadata": {"name": name}} for name in self.namespaces]
            }
            return subprocess.CompletedProcess(argv, 0, json.dumps(payload), "")
        if arguments[:3] == ["auth", "can-i", "--list"]:
            namespace = arguments[3].split("=", 1)[1]
            permissions = checker.expected_permissions(self.role, self.defaults, namespace)
            if namespace == self.drift_namespace:
                permissions.add(("secrets", "", "", "get"))
            stderr = ""
            if namespace == self.warning_namespace:
                stderr = "Warning: the list may be incomplete: injected failure\n"
            return subprocess.CompletedProcess(
                argv, 0, table(permissions), stderr
            )

        stderr = ""
        for description, denial in checker.DENIALS:
            if arguments == ["auth", "can-i", *denial]:
                if description == self.warning_denial:
                    stderr = "Warning: injected warning\n"
                break
        return subprocess.CompletedProcess(argv, 1, "no\n", stderr)


class AuthorizationCheck(unittest.TestCase):
    def test_every_namespace_and_exact_denial_argv(self):
        fake = FakeOc()
        env = {"KUBECONFIG": "/work/kubeconfig"}
        with contextlib.redirect_stdout(io.StringIO()):
            checker.run_checks(BASE, env, fake, DEFAULTS)

        reviewed = {
            call[4].split("=", 1)[1]
            for call in fake.calls
            if call[1:4] == ["auth", "can-i", "--list"]
        }
        self.assertEqual(reviewed, set(FakeOc.namespaces))
        expected_commands = [
            [
                "oc",
                "auth",
                "can-i",
                "get",
                "imagestreams.image.openshift.io",
                "--subresource=secrets",
                "--all-namespaces",
            ],
            [
                "oc",
                "auth",
                "can-i",
                "get",
                "virtualmachineinstances.subresources.kubevirt.io",
                "--subresource=console",
                "--all-namespaces",
            ],
            [
                "oc",
                "auth",
                "can-i",
                "get",
                "virtualmachineinstances.subresources.kubevirt.io",
                "--subresource=vnc",
                "--all-namespaces",
            ],
            [
                "oc",
                "auth",
                "can-i",
                "get",
                "nodes",
                "--subresource=proxy",
                "--all-namespaces",
            ],
            [
                "oc",
                "auth",
                "can-i",
                "get",
                "machineconfigs.machineconfiguration.openshift.io",
                "--all-namespaces",
            ],
        ]
        for command in expected_commands:
            self.assertIn(command, fake.calls)
        for call in fake.calls:
            if call[1:3] == ["auth", "can-i"] and "--list" not in call:
                self.assertIn("--all-namespaces", call)
            self.assertNotIn("--as", call)

    def test_namespaced_rolebinding_drift_fails(self):
        with self.assertRaisesRegex(
            checker.CheckError, "namespace beta.*unexpected: secrets get"
        ):
            checker.run_checks(BASE, {}, FakeOc(drift_namespace="beta"), DEFAULTS)

    def test_incomplete_rules_review_warning_fails(self):
        with self.assertRaisesRegex(
            checker.CheckError, "namespace beta emitted stderr.*incomplete"
        ):
            checker.run_checks(BASE, {}, FakeOc(warning_namespace="beta"), DEFAULTS)

    def test_warning_on_exact_no_fails(self):
        with self.assertRaisesRegex(
            checker.CheckError, "Secret reads emitted stderr.*injected warning"
        ):
            checker.run_checks(BASE, {}, FakeOc(warning_denial="Secret reads"), DEFAULTS)

    def test_only_exact_no_is_accepted(self):
        cases = (
            (0, "yes\n", ""),
            (1, "no - evaluation error\n", ""),
            (2, "no\n", ""),
            (1, "no\n", "Warning: injected\n"),
        )
        for returncode, stdout, stderr in cases:
            with self.subTest(returncode=returncode, stdout=stdout, stderr=stderr):
                result = subprocess.CompletedProcess(
                    ["oc"], returncode, stdout, stderr
                )
                with self.assertRaises(checker.CheckError):
                    checker.expect_no(
                        "test denial",
                        ["get", "secrets", "--all-namespaces"],
                        {},
                        lambda *args, **kwargs: result,
                    )

    def test_compacted_output_rows_are_expanded(self):
        output = table(
            {
                ("[pods services]", "", "", "[get list]"),
                ("", "[/api /apis]", "", "get"),
            }
        )
        self.assertEqual(
            checker.parse_rules_table(output),
            {
                ("pods", "", "", "get"),
                ("pods", "", "", "list"),
                ("services", "", "", "get"),
                ("services", "", "", "list"),
                ("", "/api", "", "get"),
                ("", "/apis", "", "get"),
            },
        )

    def test_unserved_kubevirt_group_skips_only_undiscoverable_denials(self):
        fake = FakeOc(kubevirt_subresources_served=False)
        with contextlib.redirect_stdout(io.StringIO()):
            checker.run_checks(BASE, {}, fake, DEFAULTS)
        denial_calls = [
            call
            for call in fake.calls
            if call[1:3] == ["auth", "can-i"] and "--list" not in call
        ]
        self.assertFalse(
            any("--subresource=console" in call for call in denial_calls)
        )
        self.assertFalse(any("--subresource=vnc" in call for call in denial_calls))
        self.assertTrue(any("secrets" in call for call in denial_calls))

    def test_cluster_snapshots_match_observed_default_reviews(self):
        with open(os.path.join(BASE, "clusterrole.json"), encoding="utf-8") as stream:
            role = json.load(stream)
        for cluster, overlay in (("altus", "local.home"), ("sakaar", "sakaar")):
            with self.subTest(cluster=cluster):
                defaults_path = os.path.join(
                    ROOT,
                    "components-infra",
                    "starknet-infra",
                    "overlays",
                    overlay,
                    "openshift-defaults.json",
                )
                with open(defaults_path, encoding="utf-8") as stream:
                    defaults = json.load(stream)
                with open(
                    os.path.join(FIXTURES, f"{cluster}-defaults-only.txt"),
                    encoding="utf-8",
                ) as stream:
                    observed_defaults = checker.parse_rules_table(stream.read())
                self.assertEqual(
                    observed_defaults,
                    checker.expected_permissions({"rules": []}, defaults, "default"),
                )
                with open(
                    os.path.join(FIXTURES, f"{cluster}-default.txt"),
                    encoding="utf-8",
                ) as stream:
                    observed_target = checker.parse_rules_table(stream.read())
                self.assertEqual(
                    observed_target,
                    checker.expected_permissions(role, defaults, "default"),
                )

    def test_cluster_snapshots_match_observed_namespace_overrides(self):
        with open(os.path.join(BASE, "clusterrole.json"), encoding="utf-8") as stream:
            role = json.load(stream)
        cases = (
            (
                "local.home",
                "altus-os-images.txt",
                "openshift-virtualization-os-images",
            ),
            ("sakaar", "sakaar-openshift.txt", "openshift"),
        )
        for overlay, fixture, namespace in cases:
            with self.subTest(namespace=namespace):
                with open(
                    os.path.join(
                        ROOT,
                        "components-infra",
                        "starknet-infra",
                        "overlays",
                        overlay,
                        "openshift-defaults.json",
                    ),
                    encoding="utf-8",
                ) as stream:
                    defaults = json.load(stream)
                with open(os.path.join(FIXTURES, fixture), encoding="utf-8") as stream:
                    observed = checker.parse_rules_table(stream.read())
                self.assertEqual(
                    observed, checker.expected_permissions(role, defaults, namespace)
                )

    def test_observed_canonical_group_and_subresource_format(self):
        rules = [
            {
                "apiGroups": ["build.openshift.io"],
                "resources": ["buildconfigs/webhooks"],
                "verbs": ["create", "get"],
            },
            {
                "apiGroups": ["build.openshift.io"],
                "resources": ["builds/docker"],
                "verbs": ["create"],
            },
            {
                "apiGroups": ["authentication.k8s.io"],
                "resources": ["userextras/scopes.authorization.openshift.io"],
                "verbs": ["impersonate"],
            },
            {
                "apiGroups": ["image.openshift.io"],
                "resources": ["imagestreams/layers"],
                "verbs": ["get"],
            },
            {
                "apiGroups": ["cdi.kubevirt.io"],
                "resources": ["datavolumes/source"],
                "verbs": ["create"],
            },
        ]
        expected = {
            ("buildconfigs.build.openshift.io/webhooks", "", "", "create"),
            ("buildconfigs.build.openshift.io/webhooks", "", "", "get"),
            ("builds.build.openshift.io/docker", "", "", "create"),
            (
                "userextras.authentication.k8s.io/scopes.authorization.openshift.io",
                "",
                "",
                "impersonate",
            ),
            ("imagestreams.image.openshift.io/layers", "", "", "get"),
            ("datavolumes.cdi.kubevirt.io/source", "", "", "create"),
        }
        self.assertEqual(checker.permissions_from_rules(rules), expected)

        for filename in ("altus-default.txt", "sakaar-default.txt"):
            with open(os.path.join(FIXTURES, filename), encoding="utf-8") as stream:
                observed = checker.parse_rules_table(stream.read())
            self.assertTrue(expected & observed)
            self.assertIn(
                (
                    "userextras.authentication.k8s.io/scopes.authorization.openshift.io",
                    "",
                    "",
                    "impersonate",
                ),
                observed,
            )
        with open(
            os.path.join(FIXTURES, "altus-os-images.txt"), encoding="utf-8"
        ) as stream:
            observed = checker.parse_rules_table(stream.read())
        self.assertIn(("datavolumes.cdi.kubevirt.io/source", "", "", "create"), observed)

    def test_kubeconfig_is_0600_and_token_is_not_printed(self):
        with tempfile.TemporaryDirectory() as directory:
            token_path = os.path.join(directory, "token")
            with open(token_path, "w", encoding="utf-8") as stream:
                stream.write("unit-test-token\n")
            stdout = io.StringIO()
            with contextlib.redirect_stdout(stdout):
                path = checker.write_kubeconfig(
                    os.path.join(directory, "work"), token_path, "/ca.crt"
                )
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o600)
            with open(path, encoding="utf-8") as stream:
                document = json.load(stream)
            self.assertEqual(
                document["users"][0]["user"]["token"], "unit-test-token"
            )
            self.assertNotIn("unit-test-token", stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
