#!/usr/bin/env python3
"""Unit tests for scripts/check_stateful_guards.py (small inline fixtures).

    python3 -I scripts/test_check_stateful_guards.py
"""

import json
import os
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True  # no __pycache__ in the checkout
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import check_stateful_guards as csg  # noqa: E402

GUARD = {"argocd.argoproj.io/sync-options": "Prune=false,Delete=false"}
SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "check_stateful_guards.py")


def obj(kind, name, ns=None, api="v1", annotations=None, spec=None):
    meta = {"name": name}
    if ns:
        meta["namespace"] = ns
    if annotations is not None:
        meta["annotations"] = annotations
    o = {"apiVersion": api, "kind": kind, "metadata": meta}
    if spec is not None:
        o["spec"] = spec
    return o


def pvc(name, ns="app", annotations=None):
    return obj("PersistentVolumeClaim", name, ns, annotations=annotations)


def helm_app(name, chart, values, dest="app", sync_options=None):
    spec = {"destination": {"namespace": dest},
            "source": {"chart": chart, "repoURL": "https://charts.example", "helm": {"values": values}}}
    if sync_options:
        spec["syncPolicy"] = {"syncOptions": sync_options}
    return obj("Application", name, "openshift-gitops", api="argoproj.io/v1alpha1", spec=spec)


def run(objects, optouts=None, repo_root=None, repo_url=None):
    oo = csg.OptOuts(optouts or [])
    findings, stats, paths = csg.check(objects, oo, repo_root, repo_url)
    return findings, stats, paths, oo


def codes(findings):
    return sorted(code for code, _ in findings)


class RawObjects(unittest.TestCase):
    def test_guarded_pvc_passes(self):
        findings, stats, _, _ = run([pvc("data", annotations=GUARD)])
        self.assertEqual(findings, [])
        self.assertEqual(stats, {"stateful": 1, "guarded": 1, "optout": 0})

    def test_unguarded_pvc_reported(self):
        findings, _, _, _ = run([pvc("data", annotations={"argocd.argoproj.io/sync-wave": "1"})])
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("PersistentVolumeClaim app/data", findings[0][1])
        self.assertIn("Prune=false,Delete=false", findings[0][1])

    def test_half_guard_names_the_missing_option(self):
        findings, _, _, _ = run([pvc("data", annotations={"argocd.argoproj.io/sync-options": "Prune=false"})])
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertTrue(findings[0][1].endswith("lacks Delete=false"))

    def test_merged_options_with_spaces_pass(self):
        ann = {"argocd.argoproj.io/sync-options": "SkipDryRunOnMissingResource=true, Delete=false ,Prune=false"}
        findings, _, _, _ = run([obj("DataVolume", "disk", "vm", api="cdi.kubevirt.io/v1beta1", annotations=ann)])
        self.assertEqual(findings, [])

    def test_replace_and_force_banned_even_when_guarded(self):
        ann = {"argocd.argoproj.io/sync-options": "Prune=false,Delete=false,Replace=true,Force=true"}
        findings, _, _, _ = run([obj("Cluster", "db", "app", api="postgresql.cnpg.io/v1", annotations=ann)])
        self.assertEqual(codes(findings), ["BANNED"])
        self.assertIn("Replace=true,Force=true", findings[0][1])

    def test_kind_matched_with_group(self):
        # A Cluster of another API group is not a CNPG database.
        findings, stats, _, _ = run([obj("Cluster", "c", api="example.io/v1")])
        self.assertEqual((findings, stats["stateful"]), ([], 0))

    def test_vm_only_with_datavolume_templates(self):
        plain = obj("VirtualMachine", "vm", "vm", api="kubevirt.io/v1", spec={"template": {}})
        templ = obj("VirtualMachine", "vm2", "vm", api="kubevirt.io/v1", spec={"dataVolumeTemplates": [{}]})
        findings, stats, _, _ = run([plain, templ])
        self.assertEqual(stats["stateful"], 1)
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("vm/vm2", findings[0][1])

    def test_statefulset_and_pv_exempt(self):
        sts = obj("StatefulSet", "s", "app", api="apps/v1", spec={"volumeClaimTemplates": [{}]})
        pv = obj("PersistentVolume", "pv")
        findings, stats, _, _ = run([sts, pv])
        self.assertEqual((findings, stats["stateful"]), ([], 0))


class Namespaces(unittest.TestCase):
    def test_namespace_holding_data_needs_guard(self):
        findings, _, _, _ = run([obj("Namespace", "app"), pvc("data", annotations=GUARD)])
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("Namespace app (holds guarded data)", findings[0][1])

    def test_namespace_without_data_is_free(self):
        findings, _, _, _ = run([obj("Namespace", "other"), pvc("data", annotations=GUARD)])
        self.assertEqual(findings, [])

    def test_namespace_of_opted_out_data_is_free(self):
        findings, _, _, oo = run([obj("Namespace", "app"), pvc("cache")],
                                 optouts=[("PersistentVolumeClaim:app/cache", "cache", 1)])
        self.assertEqual(findings, [])
        self.assertEqual(oo.matched, {"PersistentVolumeClaim:app/cache"})

    def test_helm_destination_counts_as_data_namespace(self):
        app = helm_app("a-app", "app-template", {"persistence": {"data": {"size": "1Gi", "annotations": GUARD}}},
                       dest="a")
        findings, _, _, _ = run([obj("Namespace", "a"), app])
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("Namespace a", findings[0][1])

    def test_banned_option_on_any_namespace(self):
        ns = obj("Namespace", "x", annotations={"argocd.argoproj.io/sync-options": "Replace=true"})
        findings, _, _, _ = run([ns])
        self.assertEqual(codes(findings), ["BANNED"])


class HelmCharts(unittest.TestCase):
    def test_app_template_items(self):
        values = {"persistence": {
            "data": {"size": "1Gi"},                                   # default type = PVC
            "guarded": {"size": "1Gi", "annotations": GUARD},
            "tmp": {"type": "emptyDir"},
            "cfg": {"type": "configMap", "name": "c"},
            "claimed": {"existingClaim": "x"},
            "off": {"enabled": False, "size": "1Gi"},
            "explicit": {"type": "persistentVolumeClaim", "size": "1Gi"},
        }}
        findings, stats, _, _ = run([helm_app("a-app", "app-template", values)])
        self.assertEqual(stats, {"stateful": 3, "guarded": 1, "optout": 0})
        msgs = sorted(m for _, m in findings)
        self.assertEqual(len(msgs), 2)
        self.assertIn("Application a-app persistence data (persistence.data.annotations)", msgs[0])
        self.assertIn("persistence explicit", msgs[1])

    def test_gitea_chart(self):
        on = helm_app("g", "gitea", {"persistence": {"size": "1Gi"}})
        guarded = helm_app("g2", "gitea", {"persistence": {"annotations": GUARD}})
        off = helm_app("g3", "gitea", {"persistence": {"enabled": False}})
        nocreate = helm_app("g4", "gitea", {"persistence": {"create": False}})
        findings, stats, _, _ = run([on, guarded, off, nocreate])
        self.assertEqual(stats["stateful"], 2)
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("Application g persistence (persistence.annotations)", findings[0][1])

    def test_nextcloud_chart(self):
        values = {"persistence": {"enabled": True, "annotations": GUARD,
                                  "nextcloudData": {"enabled": True}}}
        findings, stats, _, _ = run([helm_app("n", "nextcloud", values),
                                     helm_app("n2", "nextcloud", {"persistence": {"size": "1Gi"}})])
        self.assertEqual(stats["stateful"], 2)  # n2: persistence off by chart default
        self.assertEqual(codes(findings), ["UNGUARDED"])
        self.assertIn("persistence.nextcloudData.annotations", findings[0][1])

    def test_unknown_chart_with_persistence(self):
        findings, _, _, _ = run([helm_app("x", "mystery", {"persistence": {"enabled": True}}),
                                 helm_app("y", "mystery", {"replicas": 1})])
        self.assertEqual(codes(findings), ["UNKNOWN-CHART"])
        self.assertIn("Application x: chart mystery", findings[0][1])

    def test_unknown_chart_opt_out(self):
        findings, _, _, oo = run([helm_app("x", "mystery", {"persistence": {"enabled": True}})],
                                 optouts=[("Application:x", "reason", 1)])
        self.assertEqual(findings, [])
        self.assertEqual(oo.matched, {"Application:x"})

    def test_values_object_and_multi_source(self):
        app = obj("Application", "m", "openshift-gitops", api="argoproj.io/v1alpha1", spec={
            "destination": {"namespace": "m"},
            "sources": [{"repoURL": "https://git.example/repo", "ref": "values"},
                        {"chart": "app-template", "helm": {"valuesObject": {"persistence": {"d": {}}}}}]})
        findings, _, _, _ = run([app])
        self.assertEqual(codes(findings), ["UNGUARDED"])

    def test_unexpanded_values_string(self):
        findings, _, _, _ = run([helm_app("s", "app-template", "persistence:\n  d: {}\n")])
        self.assertEqual(codes(findings), ["UNPARSED"])

    def test_item_opt_out_and_prefix(self):
        values = {"persistence": {"cache": {}, "models": {}}}
        findings, stats, _, oo = run([helm_app("a", "app-template", values)],
                                     optouts=[("Application:a/persistence/cache", "cache", 1)])
        self.assertEqual(stats["optout"], 1)
        self.assertEqual(len(findings), 1)
        self.assertIn("persistence models", findings[0][1])
        # A selector must not match a longer name that merely shares a prefix.
        self.assertIsNone(oo.match("Application:a/persistence/cache-old"))

    def test_app_level_replace_banned(self):
        findings, _, _, _ = run([helm_app("r", "app-template", {}, sync_options=["CreateNamespace=true",
                                                                                  "Replace=true"])])
        self.assertEqual(codes(findings), ["BANNED"])


class SourcePaths(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(self.tmp.name, "components-apps", "real"))

    def tearDown(self):
        self.tmp.cleanup()

    def wrapper(self, name, path, repo="https://github.com/Owner/Repo.git"):
        return obj("Application", name, "openshift-gitops", api="argoproj.io/v1alpha1",
                   spec={"source": {"repoURL": repo, "path": path}})

    def test_missing_path_in_own_repo(self):
        apps = [self.wrapper("ok", "components-apps/real"),
                self.wrapper("gone", "components-apps/typo"),
                self.wrapper("other", "components-apps/typo", repo="https://github.com/owner/other")]
        findings, _, paths, _ = run(apps, repo_root=self.tmp.name, repo_url="git@github.com:owner/repo")
        self.assertEqual(codes(findings), ["MISSING-PATH"])
        self.assertIn("Application gone", findings[0][1])
        self.assertEqual(paths, {"components-apps/real", "components-apps/typo"})

    def test_no_repo_url_no_path_check(self):
        findings, _, paths, _ = run([self.wrapper("gone", "nope")], repo_root=self.tmp.name)
        self.assertEqual((findings, paths), ([], set()))

    def test_norm_repo(self):
        for url in ("https://github.com/Owner/Repo.git", "git@github.com:owner/repo",
                    "https://x-access-token:abc@github.com/owner/repo/", "ssh://git@github.com/owner/repo.git"):
            self.assertEqual(csg.norm_repo(url), "github.com/owner/repo", url)


class OptOutFile(unittest.TestCase):
    def write(self, text):
        f = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False)
        f.write(text)
        f.close()
        self.addCleanup(os.unlink, f.name)
        return f.name

    def test_parse_and_missing_reason(self):
        oo = csg.OptOuts.load(self.write("# comment\n\nPersistentVolumeClaim:a/b   some reason # kept\n"
                                         "Namespace:lonely\n"))
        self.assertEqual(oo.entries[0], ("PersistentVolumeClaim:a/b", "some reason # kept", 3))
        self.assertEqual(len(oo.problems), 1)
        self.assertIn("OPTOUT-NO-REASON line 4", oo.problems[0])

    def test_path_selector(self):
        oo = csg.OptOuts([("path:components-infra/drill/", "by hand", 1)])
        self.assertEqual(oo.match_path("components-infra/drill/boot"), "path:components-infra/drill/")
        self.assertIsNone(oo.match_path("components-infra/drill-other"))
        self.assertIsNone(oo.match("PersistentVolumeClaim:x/y"))


class CommandLine(unittest.TestCase):
    """End to end through the CLI: per-target records feed --summary."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        os.makedirs(os.path.join(self.root, ".github"))
        os.makedirs(os.path.join(self.root, "apps", "a"))
        os.makedirs(os.path.join(self.root, "drill", "x"))
        with open(os.path.join(self.root, csg.DEFAULT_OPTOUT), "w") as fh:
            fh.write("PersistentVolumeClaim:a/cache  re-downloadable\n"
                     "PersistentVolumeClaim:gone/old  stale entry\n"
                     "path:drill/  applied by hand\n")

    def tearDown(self):
        self.tmp.cleanup()

    def cli(self, *args, stdin=""):
        p = subprocess.run([sys.executable, "-I", SCRIPT, "--repo-root", self.root, *args],
                           input=stdin, capture_output=True, text=True)
        return p.returncode, p.stdout

    def test_target_report_only_then_summary(self):
        lines = "\n".join(json.dumps(o) for o in [pvc("data", "a"), pvc("cache", "a")]) + "\nnull\n"
        rec1, rec2 = os.path.join(self.root, "r1"), os.path.join(self.root, "r2")
        rc, out = self.cli("--target", os.path.join(self.root, "apps", "a"), "--record", rec1, stdin=lines)
        self.assertEqual(rc, 0)  # report-only
        self.assertIn("stateful-guards: apps/a: UNGUARDED PersistentVolumeClaim a/data", out)
        self.assertIn("2 stateful, 0 guarded, 1 opted out, 1 findings", out)
        rc, _ = self.cli("--strict", "--target", os.path.join(self.root, "apps", "a"), stdin=lines)
        self.assertEqual(rc, 1)
        rc, out = self.cli("--target", os.path.join(self.root, "drill", "x"), "--record", rec2, stdin="not json")
        self.assertEqual(rc, 0)
        self.assertIn("skipped (opt-out path:drill/)", out)
        rc, out = self.cli("--summary", rec1, rec2, os.path.join(self.root, "missing-record"))
        self.assertEqual(rc, 0)
        self.assertIn("STALE-OPTOUT line 2: PersistentVolumeClaim:gone/old", out)
        self.assertNotIn("PersistentVolumeClaim:a/cache matches nothing", out)
        self.assertIn("summary: 2 findings (1 targets with findings, 1 opt-out problems)", out)
        rc, _ = self.cli("--strict", "--summary", rec1, rec2)
        self.assertEqual(rc, 1)

    def test_bad_input_and_usage(self):
        rc, _ = self.cli("--target", self.root, stdin="{broken")
        self.assertEqual(rc, 2)
        rc, _ = self.cli()
        self.assertEqual(rc, 2)


if __name__ == "__main__":
    unittest.main(verbosity=1)
