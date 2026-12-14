#!/usr/bin/env python3
"""Regression tests for validate_manifests.sh stateful-guard exit handling."""

import os
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.dont_write_bytecode = True

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
VALIDATOR = os.path.join(SCRIPT_DIR, "validate_manifests.sh")


class GuardExitHandling(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = self.tmp.name
        os.makedirs(os.path.join(self.root, "scripts"))
        os.makedirs(os.path.join(self.root, ".github"))
        self.bin = os.path.join(self.root, "bin")
        os.makedirs(self.bin)
        shutil.copy2(VALIDATOR, os.path.join(self.root, "scripts", "validate_manifests.sh"))
        self.write("kustomization.yaml", "resources: []\n")
        self.executable("kustomize", """\
print('apiVersion: v1')
print('kind: ConfigMap')
print('metadata:')
print('  name: app')
""")
        self.executable("yq", """\
import os
import sys
source = sys.stdin.read()
if '-o=json' in sys.argv:
    conversion_rc = int(os.environ.get('TEST_CONVERSION_RC', '0'))
    if conversion_rc:
        print('cannot parse malformed helm.values', file=sys.stderr)
        sys.exit(conversion_rc)
    print('{"apiVersion":"v1","kind":"ConfigMap","metadata":{"name":"app"}}')
""")
        self.write("scripts/check_stateful_guards.py", """\
import os
import sys
if '--target' in sys.argv:
    sys.stdin.read()
    print('stateful-guards: ordinary target finding')
    rc = int(os.environ.get('TEST_TARGET_RC', '0'))
    if (rc == 0 and os.environ.get('TEST_ORDINARY_FINDING') == '1'
            and '--strict' in sys.argv):
        rc = 1
    sys.exit(rc)
if '--summary' in sys.argv:
    print('stateful-guards: ordinary summary finding')
    sys.exit(int(os.environ.get('TEST_SUMMARY_RC', '0')))
sys.exit(2)
""")

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, relative, content):
        path = os.path.join(self.root, relative)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(content)
        return path

    def executable(self, name, body):
        path = self.write(os.path.join("bin", name), "#!/usr/bin/env python3\n" + body)
        os.chmod(path, 0o755)

    def validate(self, target_rc=0, summary_rc=0, conversion_rc=0, findings=False,
                 report_only=False):
        marker = os.path.join(self.root, ".github", "stateful-guards-report-only")
        if report_only:
            self.write(".github/stateful-guards-report-only", "rollout\n")
        elif os.path.exists(marker):
            os.remove(marker)
        env = os.environ.copy()
        env["PATH"] = self.bin + os.pathsep + env["PATH"]
        env["TEST_TARGET_RC"] = str(target_rc)
        env["TEST_SUMMARY_RC"] = str(summary_rc)
        env["TEST_CONVERSION_RC"] = str(conversion_rc)
        env["TEST_ORDINARY_FINDING"] = "1" if findings else "0"
        return subprocess.run(
            ["bash", os.path.join(self.root, "scripts", "validate_manifests.sh"),
             "--skip-yamllint", "--skip-schema", "--skip-lint", "-j", "1"],
            cwd=self.root, env=env, capture_output=True, text=True, check=False)

    def test_strict_and_report_only_exit_handling(self):
        cases = [
            ("ordinary findings", {"findings": True}, 1, 0),
            ("conversion SystemExit(1)", {"conversion_rc": 1}, 1, 1),
            ("conversion SystemExit(2)", {"conversion_rc": 2}, 1, 1),
            ("checker SystemExit(1)", {"target_rc": 1}, 1, 1),
            ("checker SystemExit(2)", {"target_rc": 2}, 1, 1),
            ("summary SystemExit(1)", {"summary_rc": 1}, 1, 1),
            ("summary SystemExit(2)", {"summary_rc": 2}, 1, 1),
        ]
        for report_only in (False, True):
            mode = "report-only" if report_only else "strict"
            for name, kwargs, strict_rc, report_only_rc in cases:
                expected_rc = report_only_rc if report_only else strict_rc
                with self.subTest(mode=mode, name=name):
                    result = self.validate(report_only=report_only, **kwargs)
                    output = result.stdout + result.stderr
                    self.assertEqual(result.returncode, expected_rc, output)
                    self.assertIn("stateful-guards:", output)
                    if expected_rc == 0:
                        self.assertIn("Manifests successfully validated!", output)
                    else:
                        self.assertNotIn("Manifests successfully validated!", output)


if __name__ == "__main__":
    unittest.main(verbosity=2)
