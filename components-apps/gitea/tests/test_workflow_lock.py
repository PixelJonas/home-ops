#!/usr/bin/env python3

import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

COMPONENT = Path(__file__).resolve().parents[1]
HOOK = COMPONENT / "workflow-lock.sh"
INSTALLER = COMPONENT / "install-workflow-lock.sh"


class WorkflowLockTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.server = self.root / "server.git"
        self.work = self.root / "work"
        self.git("init", "--bare", "--initial-branch=main", str(self.server), cwd=self.root)
        self.git("init", "--initial-branch=main", str(self.work), cwd=self.root)
        self.git("config", "user.name", "Test User")
        self.git("config", "user.email", "test@example.invalid")
        self.git("remote", "add", "origin", str(self.server))
        self.commit({"README.md": "initial\n"}, "initial")
        self.push("main", pusher="jonas")

        hooks = self.server / "hooks"
        custom_dir = hooks / "pre-receive.d"
        custom_dir.mkdir()
        custom = custom_dir / "starknet-workflow-lock"
        shutil.copyfile(HOOK, custom)
        custom.chmod(0o555)
        dispatcher = hooks / "pre-receive"
        dispatcher.write_text(
            "#!/bin/sh\n"
            "data=$(cat)\n"
            'for hook in "${GIT_DIR:-.}/hooks/pre-receive.d"/*; do\n'
            '  test -x "$hook" && test -f "$hook" || continue\n'
            '  echo "$data" | "$hook" || exit $?\n'
            "done\n"
        )
        dispatcher.chmod(0o755)

    def tearDown(self):
        self.temp.cleanup()

    def git(self, *args, cwd=None, env=None, check=True):
        command_env = os.environ.copy()
        for key in list(command_env):
            if key.startswith("GIT_"):
                command_env.pop(key)
        if env:
            command_env.update(env)
        return subprocess.run(
            ["git", *args],
            cwd=cwd or self.work,
            env=command_env,
            check=check,
            capture_output=True,
            text=True,
        )

    def commit(self, files, message):
        for name, content in files.items():
            path = self.work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "--all")
        self.git("commit", "-m", message)
        return self.git("rev-parse", "HEAD").stdout.strip()

    def push(self, refspec, pusher="starknet", force=False, repo="other"):
        args = ["push", "origin"]
        if force:
            args.append("--force")
        args.append(refspec)
        return self.git(*args, env={"GITEA_PUSHER_NAME": pusher, "GITEA_REPO_NAME": repo}, check=False)

    def assert_locked(self, result):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("Workflow lock:", result.stderr)

    def test_every_locked_path_is_refused_and_other_changes_pass(self):
        paths = (
            ".gitea/workflows/ci.yml",
            ".github/workflows/ci.yml",
            ".gitea/actions/test/action.yml",
            ".github/actions/test/action.yml",
        )
        for index, path in enumerate(paths):
            with self.subTest(path=path):
                branch = f"locked-{index}"
                self.git("checkout", "-b", branch, "main")
                self.commit({path: "name: test\n"}, "workflow change")
                self.assert_locked(self.push(branch))
                self.git("checkout", "main")

        # A Worker's PR arrives as an AGit push, not as a branch.
        self.assert_locked(self.push("locked-0:refs/for/main/task"))

        self.git("checkout", "-b", "ordinary", "main")
        self.commit({"src/main.txt": "ordinary change\n"}, "ordinary change")
        result = self.push("ordinary")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_infra_ops_locks_the_companys_own_guards_too(self):
        roles = "stacks/knowhere/ansible/roles"
        for number, name in enumerate((
            f"{roles}/starknet_deploy/tasks/main.yml",
            f"{roles}/starknet_new/tasks/main.yml",
            "stacks/knowhere/ansible/host_vars/starknet.yml",
            ".githooks/pre-commit",
            "scripts/scan-blocklist.py",
            "containers/tool/Dockerfile",
            "stacks/midgard/bazzite/recipes/recipe.yml",
        )):
            with self.subTest(name=name):
                self.git("checkout", "-B", f"guard-{number}", "main")
                self.commit({name: "changed\n"}, "touch a guard")
                refspec = f"HEAD:refs/for/main/guard-{number}"
                self.assert_locked(self.push(refspec, repo="infra-ops"))
                self.assertEqual(self.push(f"HEAD:other-{number}", repo="fuchsbau").returncode, 0)
        self.git("checkout", "-B", "allowed", "main")
        self.commit({f"{roles}/agent_services/files/x.py": "changed\n"}, "allowed")
        self.assertEqual(self.push("HEAD:allowed", repo="infra-ops").returncode, 0)

    def test_home_ops_guards_are_locked_there_only(self):
        for number, name in enumerate(
            (
                "components-apps/gitea/workflow-lock.sh",
                "components-apps/gitea-runners-sakaar/networkpolicy.yaml",
                "components-apps/starknet/postgresql-database.yaml",
                "components-infra/starknet-infra/base/clusterrole.json",
                "components-infra/starknet-restic/cronjob.yaml",
                "components-infra/starknet/base/external-secret-cloudinit.yaml",
                "containers/gha-runner/Containerfile",
            )
        ):
            with self.subTest(name=name):
                self.git("checkout", "-B", f"home-{number}", "main")
                self.commit({name: "changed\n"}, "touch a guard")
                self.assert_locked(self.push(f"HEAD:refs/for/main/home-{number}", repo="home-ops"))
                self.assertEqual(self.push(f"HEAD:else-{number}", repo="private-ops").returncode, 0)
        self.git("checkout", "-B", "vm", "main")
        self.commit({"components-infra/starknet/base/virtualmachine.yaml": "changed\n"}, "allowed")
        self.assertEqual(self.push("HEAD:vm", repo="home-ops").returncode, 0)

    def test_non_starknet_pusher_is_not_locked(self):
        self.git("checkout", "-b", "review")
        self.commit({".gitea/workflows/ci.yml": "name: review\n"}, "review workflow")
        result = self.push("review", pusher="starknet-review")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_replacement_ref_cannot_hide_workflow_changes(self):
        clean_tip = self.git("rev-parse", "HEAD").stdout.strip()
        self.git("checkout", "-b", "replacement-attack")
        malicious_tip = self.commit(
            {".gitea/workflows/ci.yml": "name: malicious\n"},
            "modified workflow",
        )
        self.git("replace", malicious_tip, clean_tip)
        replacement_ref = f"refs/replace/{malicious_tip}"
        result = self.push(replacement_ref, pusher="jonas")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        self.assert_locked(self.push("replacement-attack"))
        self.assert_locked(self.push(f":{replacement_ref}"))

        self.git("--no-replace-objects", "checkout", "main")
        self.git("checkout", "-b", "ordinary-with-replacement")
        self.commit({"ordinary.txt": "ordinary change\n"}, "ordinary change")
        result = self.push("ordinary-with-replacement")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_old_commit_and_force_back_move_are_refused(self):
        self.commit({".gitea/workflows/ci.yml": "name: old\n"}, "old workflow")
        old_tip = self.git("rev-parse", "HEAD").stdout.strip()
        self.commit({".gitea/workflows/ci.yml": "name: current\n"}, "current workflow")
        current_tip = self.git("rev-parse", "HEAD").stdout.strip()
        result = self.push("main", pusher="jonas")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        self.git("branch", "old", old_tip)
        self.assert_locked(self.push("old"))

        self.git("branch", "moving", current_tip)
        result = self.push("moving")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.git("branch", "-f", "moving", old_tip)
        self.assert_locked(self.push("moving", force=True))

    def test_refusal_explains_merge_in_and_merge_makes_push_pass(self):
        self.commit({".gitea/workflows/ci.yml": "name: old\n"}, "old workflow")
        old_tip = self.git("rev-parse", "HEAD").stdout.strip()
        self.commit({".gitea/workflows/ci.yml": "name: current\n"}, "current workflow")
        result = self.push("main", pusher="jonas")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.git("checkout", "-b", "task", old_tip)
        self.commit({"task.txt": "task\n"}, "task work")

        result = self.push("task")
        self.assert_locked(result)
        self.assertIn("Merge the current default branch ('main')", result.stderr)

        self.git("merge", "main", "-m", "merge current workflows")
        result = self.push("task")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_branch_deletion_is_allowed(self):
        self.git("checkout", "-b", "disposable")
        self.commit({".gitea/workflows/ci.yml": "name: different\n"}, "different workflow")
        result = self.push("disposable", pusher="jonas")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

        result = self.push(":refs/heads/disposable")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)


class WorkflowLockInstallerTest(unittest.TestCase):
    def test_only_listed_repository_gets_server_owned_hook(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "source"
            projected = source / "..data"
            projected.mkdir(parents=True)
            for name in ("workflow-lock.sh", "install-workflow-lock.sh"):
                shutil.copyfile(COMPONENT / name, projected / name)
            (projected / "workflow-lock-repos").write_text("Owner/Enabled\n")
            for name in ("workflow-lock.sh", "install-workflow-lock.sh", "workflow-lock-repos"):
                (source / name).symlink_to(f"..data/{name}")
            data = root / "data"
            enabled = data / "git/gitea-repositories/owner/enabled.git"
            other = data / "git/gitea-repositories/owner/other.git"
            enabled.mkdir(parents=True)
            other.mkdir(parents=True)
            env = os.environ.copy()
            env["GITEA_DATA_ROOT"] = str(data)

            subprocess.run(
                ["bash", str(source / INSTALLER.name)],
                env=env,
                check=True,
                capture_output=True,
                text=True,
            )

            link = enabled / "hooks/pre-receive.d/starknet-workflow-lock"
            self.assertTrue(link.is_symlink())
            self.assertEqual(Path(os.readlink(link)), data / "gitea/starknet/workflow-lock")
            self.assertEqual(link.stat().st_mode & 0o777, 0o555)
            self.assertFalse((other / "hooks/pre-receive.d/starknet-workflow-lock").exists())

    def test_unsafe_repository_components_are_refused(self):
        for entry in ("../escape", "./escape", "owner/..", "owner/.", "owner/../../escape"):
            with self.subTest(entry=entry), tempfile.TemporaryDirectory() as temp:
                root = Path(temp)
                source = root / "source"
                source.mkdir()
                for name in ("workflow-lock.sh", "install-workflow-lock.sh"):
                    shutil.copyfile(COMPONENT / name, source / name)
                (source / "workflow-lock-repos").write_text(f"{entry}\n")
                data = root / "data"
                repo_root = data / "git/gitea-repositories"
                repo_root.mkdir(parents=True)
                env = os.environ.copy()
                env["GITEA_DATA_ROOT"] = str(data)

                result = subprocess.run(
                    ["bash", str(source / INSTALLER.name)],
                    env=env,
                    check=False,
                    capture_output=True,
                    text=True,
                )

                self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertFalse((root / "escape.git").exists())
                self.assertFalse((repo_root / "escape.git").exists())

    def test_repository_symlink_cannot_escape_repo_root(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "source"
            source.mkdir()
            for name in ("workflow-lock.sh", "install-workflow-lock.sh"):
                shutil.copyfile(COMPONENT / name, source / name)
            (source / "workflow-lock-repos").write_text("owner/escape\n")
            data = root / "data"
            repo_root = data / "git/gitea-repositories"
            repo_root.mkdir(parents=True)
            outside = root / "outside"
            (outside / "escape.git").mkdir(parents=True)
            (repo_root / "owner").symlink_to(outside, target_is_directory=True)
            env = os.environ.copy()
            env["GITEA_DATA_ROOT"] = str(data)

            result = subprocess.run(
                ["bash", str(source / INSTALLER.name)],
                env=env,
                check=False,
                capture_output=True,
                text=True,
            )

            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertFalse((outside / "escape.git/hooks/pre-receive.d/starknet-workflow-lock").exists())


if __name__ == "__main__":
    unittest.main(verbosity=2)
