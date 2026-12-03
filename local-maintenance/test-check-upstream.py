import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch, Mock


SOURCE = Path(__file__).with_name("check-upstream.py")
VERIFIER = Path(__file__).with_name("verify-full-candidate.sh")


class MonitorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        spec = importlib.util.spec_from_file_location("monitor", SOURCE)
        self.m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.m)
        self.m.ROOT = self.root
        self.g("init", "--quiet")
        self.g("config", "user.name", "Offline fixture")
        self.g("config", "user.email", "offline@example.invalid")
        self.put("core/provider.ts", "upstream\n")
        self.put("README.md", "upstream docs\n")
        self.base = self.commit()
        self.put("core/provider.ts", "full fork branding\n")
        self.put("plugins/account-pool/value", "pool0.1.5\n")
        self.put(".Codex/private", "private\n")
        self.put("local-maintenance/private", "private\n")
        self.put("README.md", "private fork docs\n")
        self.fork = self.commit()
        self.g("update-ref", self.m.BASE, self.base)
        self.g("update-ref", self.m.FORK, self.fork)
        self.g("update-ref", "refs/full-fork-monitor/release", self.base)
        self.m.STATE = self.root / ".git/full-fork-updates"
        self.m.STATE.mkdir()
        self.accepted = dict(schemaVersion=1, bbVersion="0.51.0", upstreamCommit=self.base,
                             forkCommit=self.fork, pluginVersion="0.1.5", components=list(self.m.COMPONENTS))
        self.put("local-maintenance/accepted-runtime.json", json.dumps(self.accepted))
        self.put("local-maintenance/verify-full-candidate.sh", VERIFIER.read_text())
        self.health_patch = patch.object(self.m, "runtime_health", return_value={})
        self.health = self.health_patch.start()
        self.release_patch = patch.object(self.m, "latest_release", return_value="desktop-v0.52.0")
        self.release = self.release_patch.start()
        self.addCleanup(patch.stopall)
        real_git = self.m.git
        def fake_network(*args, **kwargs):
            if args[0] == "fetch":
                return b""
            return real_git(*args, **kwargs)
        self.git = patch.object(self.m, "git", side_effect=fake_network).start()

    def g(self, *args):
        return subprocess.run(["git", "--no-pager", "-C", str(self.root), *args],
                              capture_output=True, check=True).stdout.decode().strip()

    def put(self, path, text):
        p = self.root / path
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text)

    def commit(self):
        self.g("add", ".")
        self.g("commit", "-qm", "fixture")
        return self.g("rev-parse", "HEAD")

    def run_monitor(self):
        with contextlib.redirect_stdout(io.StringIO()):
            try:
                return self.m.check()
            except Exception as exc:
                return self.m.report("blocked", str(exc))

    def latest(self):
        return json.loads((self.m.STATE / "latest.json").read_text())

    def built(self, tree, version, output, log):
        (output / "bb-app.tar.gz").write_bytes(b"mock full artifact")
        log.write_text("mock build\n")
        return dict(pluginVersion="0.1.5", bbVersion=version,
                    runtimeSha256=dict.fromkeys(self.m.COMPONENTS, "a" * 64),
                    checks=dict.fromkeys(("build", "typecheck", "tests", "artifactVerified", "fullBuild",
                                          "coreTests", "poolTests", "bootSmoke", "nativeDependencies", "brandingArtifacts"), True)
                    | {"poolTestCount": 489})

    def test_patch_retains_core_and_excludes_private(self):
        patch_data = self.m.patch_between(self.base, self.fork)
        tree = self.m.candidate_tree(self.base, patch_data)
        self.assertEqual(self.g("show", tree + ":core/provider.ts"), "full fork branding")
        self.assertEqual(self.g("show", tree + ":README.md"), "upstream docs")
        names = self.g("ls-tree", "-r", "--name-only", tree)
        self.assertNotIn(".Codex", names)
        self.assertNotIn("local-maintenance", names)
        self.assertIn("plugins/account-pool/value", names)

    def test_conflict_blocks_rc1(self):
        self.put("core/provider.ts", "different upstream change\n")
        release = self.commit()
        self.g("update-ref", "refs/full-fork-monitor/release", release)
        with patch.object(self.m, "verify_candidate") as build:
            self.assertEqual(self.run_monitor(), 1)
            self.assertEqual(self.latest()["status"], "blocked")
            self.assertIn("Конфликт", self.latest()["reason"])
            build.assert_not_called()

    def test_same_installed_skips_fetch_and_build_silently(self):
        self.release.return_value = "desktop-v0.51.0"
        with patch.object(self.m, "verify_candidate") as build, contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(self.m.check(), 0)
        self.assertEqual(out.getvalue(), "")
        self.assertEqual(self.latest()["status"], "healthy")
        self.assertEqual(self.latest()["forkCommit"], self.fork)
        self.assertFalse(any(c.args[0] == "fetch" for c in self.git.call_args_list))
        build.assert_not_called()

    def test_maintenance_commit_does_not_trigger_build(self):
        self.release.return_value = "desktop-v0.51.0"
        self.put("local-maintenance/extra", "maintenance\n")
        head = self.commit()
        self.g("update-ref", self.m.FORK, head)
        with patch.object(self.m, "verify_candidate") as build:
            self.assertEqual(self.run_monitor(), 0)
            self.assertEqual(self.latest()["forkCommit"], head)
            build.assert_not_called()

    def test_success_cache_and_artifact_integrity(self):
        with patch.object(self.m, "verify_candidate", side_effect=self.built) as build:
            self.assertEqual(self.run_monitor(), 0)
            first = self.latest()
            self.assertFalse(first["installed"])
            self.assertFalse(first["checks"]["manualUi"])
            self.assertEqual(self.run_monitor(), 0)
            self.assertEqual(build.call_count, 1)
            Path(first["artifact"]).write_bytes(b"corrupt")
            self.assertEqual(self.run_monitor(), 1)
            self.assertEqual(self.latest()["status"], "blocked")
            self.assertEqual(build.call_count, 1)

    def test_failed_build_deduplicated(self):
        with patch.object(self.m, "verify_candidate", side_effect=ValueError("mock build failed")) as build:
            self.assertEqual(self.run_monitor(), 1)
            self.assertEqual(self.run_monitor(), 1)
            self.assertEqual(build.call_count, 1)
            self.assertIn("mock build failed", self.latest()["reason"])

    def test_no_live_install_commands(self):
        with patch.object(self.m, "verify_candidate", side_effect=self.built):
            self.assertEqual(self.run_monitor(), 0)
        for call in self.git.call_args_list:
            self.assertNotIn(call.args[0], ("checkout", "switch", "merge", "reset", "rebase", "push"))
        calls = []
        with patch.object(self.m.subprocess, "run", side_effect=lambda argv, **kw: calls.append(argv) or Mock(stdout=b"{}")):
            self.m.bb_json("plugin", "list")
            self.m.bb_json("updates", "app", "auto")
        self.assertEqual(calls, [["bb", "plugin", "list", "--json"], ["bb", "updates", "app", "auto", "--json"]])

    def real_health_fixture(self):
        self.health_patch.stop()
        runtime = self.root / "runtime"
        live = runtime / "server/dist/builtin-plugins/account-pool"
        live.mkdir(parents=True)
        for component in self.m.COMPONENTS:
            (runtime / component).mkdir(exist_ok=True)
        self.put("runtime/package.json", json.dumps({"version": "0.51.0"}))
        self.put("runtime/server/dist/builtin-plugins/account-pool/dist/server.meta.json",
                 json.dumps({"builtWith": {"bbVersion": "0.51.0"}}))
        self.accepted["runtimeSha256"] = {c: self.m.digest(runtime / c) for c in self.m.COMPONENTS}
        plugin = dict(id="account-pool", rootDir=str(live), source="builtin:account-pool", status="running", version="0.1.5")
        self.bb_mock = patch.object(self.m, "bb_json", side_effect=lambda *args: {"autoUpdate": False, "scheduled": None} if args[0] == "updates" else {"plugins": [plugin]}).start()
        return runtime

    def test_runtime_drift_blocks(self):
        runtime = self.real_health_fixture()
        self.m.runtime_health(self.accepted)
        (runtime / "host-daemon/unexpected").write_text("drift")
        with self.assertRaisesRegex(ValueError, "runtime"):
            self.m.runtime_health(self.accepted)

    def test_auto_enabled_blocks_without_mutation(self):
        self.real_health_fixture()
        self.bb_mock.side_effect = lambda *args: {"autoUpdate": True}
        with self.assertRaisesRegex(ValueError, "включено"):
            self.m.runtime_health(self.accepted)
        self.assertEqual(self.bb_mock.call_args.args, ("updates", "app", "auto"))

    def test_network_release_validation(self):
        self.release_patch.stop()
        response = Mock()
        response.__enter__ = Mock(return_value=io.BytesIO(b'{"tag_name":"desktop-v0.52.0","prerelease":true}'))
        response.__exit__ = Mock(return_value=False)
        with patch.object(self.m, "urlopen", return_value=response):
            with self.assertRaises(ValueError):
                self.m.latest_release()

    def test_state_uses_common_git_directory(self):
        common = self.root / "common"
        with patch.object(self.m, "git", return_value=str(common).encode()), patch.object(self.m, "check", return_value=0):
            self.assertEqual(self.m.main(), 0)
        self.assertEqual(self.m.STATE, common / "full-fork-updates")

    def test_docker_recipe_contract(self):
        recipe = VERIFIER.read_text()
        for fragment in ("--filter=bb-app", "--concurrency=2", "--maxWorkers=2", "npm install --omit=dev",
                         "new Database(\":memory:\")", 'require("node-pty")', 'require("@parcel/watcher")',
                         'require("fs-native-extensions")', "node scripts/smoke-boot.mjs", "tar -czf /output/bb-app.tar.gz"):
            self.assertIn(fragment, recipe)
        self.assertNotIn("auto on", recipe)
        self.assertNotIn("plugin reload", recipe)
        self.assertLess(recipe.index("tar -czf"), recipe.index("tar -xzf"))
        self.assertLess(recipe.index("cd /tmp/unpacked"), recipe.index('new Database(":memory:")'))
        self.assertLess(recipe.index("node scripts/smoke-boot.mjs"), recipe.index("artifactVerified:true"))

    def test_docker_runs_disposable_bounded_with_only_output_bind(self):
        output = self.root / "out"
        output.mkdir()
        (output / "build-result.json").write_text('{"mock":true}')
        archive = Mock()
        archive.stdout = io.BytesIO(b"archive")
        archive.wait.return_value = 0
        popen = Mock()
        popen.__enter__ = Mock(return_value=archive)
        popen.__exit__ = Mock(return_value=False)
        with patch.object(self.m.subprocess, "Popen", return_value=popen), patch.object(self.m.subprocess, "run", return_value=Mock(returncode=0)) as run:
            self.assertEqual(self.m.verify_candidate(self.base, "0.52.0", output, output / "build.log"), {"mock": True})
        args = run.call_args.args[0]
        self.assertEqual(args[:4], ["docker", "run", "--rm", "-i"])
        self.assertIn("io.bb.cleanup=temporary", args)
        self.assertIn("--cpus=2", args)
        self.assertIn("--memory=5g", args)
        self.assertEqual(args[args.index("--mount") + 1], f"type=bind,src={output},dst=/output")
        self.assertLessEqual(run.call_args.kwargs["timeout"], 700)


if __name__ == "__main__":
    unittest.main()
