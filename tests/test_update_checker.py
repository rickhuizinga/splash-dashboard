"""Unit tests for the release-gated update checker in dash.py.

Stdlib-only (unittest + a throwaway local git origin in a temp dir), so
they run anywhere:  python3 -m unittest discover -s tests

Scenarios are built against a LOCAL bare origin (no network): main with a
tagged v0.5.0 plus untagged WIP commits on top, which reproduces the
release-gate contract exactly (AC1/AC2/AC3 from the v0.5.1 task).
under_launchd() is patched explicitly in every test so the suite is
deterministic no matter what process tree it runs under.
"""
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import dash  # noqa: E402

GIT_ENV = dict(os.environ,
               GIT_AUTHOR_NAME="t", GIT_AUTHOR_EMAIL="t@t",
               GIT_COMMITTER_NAME="t", GIT_COMMITTER_EMAIL="t@t",
               GIT_TERMINAL_PROMPT="0", LC_ALL="C")


def g(args, cwd):
    """Run git; assert success; return stripped stdout."""
    r = subprocess.run(["git", "-C", cwd] + list(args), capture_output=True,
                       text=True, env=GIT_ENV, timeout=60)
    assert r.returncode == 0, "git %s failed: %s" % (" ".join(args), r.stderr)
    return r.stdout.strip()


class ReleaseKeyTest(unittest.TestCase):
    def test_ordering(self):
        self.assertLess(dash.release_key("v0.5.0"), dash.release_key("v0.5.1"))
        self.assertLess(dash.release_key("v0.5.0"), dash.release_key("v0.10.0"))
        self.assertLess(dash.release_key("v0.10.0"), dash.release_key("v1.0.0"))
        self.assertLess(dash.release_key("v9.9.9"), dash.release_key("v10.0.0"))

    def test_non_releases(self):
        for name in ("main", "release-1", "v2-beta-foo", "v1.2.3.4", "v1",
                     "v1.0", "v1.0.0-rc1", "v1.0.0+build5", "1.2.3",
                     "v1.2.3-1", "v", "", None):
            self.assertIsNone(dash.release_key(name), name)

    def test_latest_release(self):
        # rc/beta tags never win over the latest real release:
        tags = ["v0.5.0", "v0.4.9", "v0.10.0", "main", "v0.10.1-rc1",
                "v0.11.0-beta"]
        self.assertEqual(dash.latest_release(tags), "v0.10.0")
        self.assertIsNone(dash.latest_release(["main", "hotfix"]))
        self.assertIsNone(dash.latest_release([]))


class UpdateCheckerScenarioTest(unittest.TestCase):
    """A local bare origin: v0.5.0 tagged, then untagged WIP on main."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="dash-upd-test-")
        origin = os.path.join(self.tmp, "origin.git")
        g(["init", "--bare", "--initial-branch=main", origin], self.tmp)
        builder = os.path.join(self.tmp, "builder")
        g(["clone", origin, builder], self.tmp)
        with open(os.path.join(builder, "f.txt"), "w") as f:
            f.write("a\n")
        g(["add", "."], builder)
        g(["commit", "-q", "-m", "release v0.5.0"], builder)
        g(["tag", "-a", "v0.5.0", "-m", "release v0.5.0"], builder)
        g(["push", "-q", "origin", "main", "v0.5.0"], builder)
        # Untagged WIP on main — the thing the gate must ignore.
        with open(os.path.join(builder, "f.txt"), "w") as f:
            f.write("a\nb\n")
        g(["commit", "-qam", "wip on main (unreleased)"], builder)
        g(["push", "-q", "origin", "main"], builder)
        self.origin = origin
        self.builder = builder
        self.wip1 = g(["rev-parse", "HEAD"], builder)
        self.tag_commit = g(["rev-parse", "v0.5.0^{}"], builder)

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _clone(self, origin=None):
        clone = os.path.join(self.tmp, "clone")
        g(["clone", "-q", origin or self.origin, clone], self.tmp)
        return clone

    # -- AC1 ---------------------------------------------------------------
    def test_ac1_behind_main_no_new_release_is_current(self):
        clone = self._clone()
        g(["checkout", "-q", "v0.5.0"], clone)
        r = dash.UpdateChecker(repo_dir=clone)._check()
        self.assertEqual(r["state"], "current")
        self.assertEqual(r["latest_release"], "v0.5.0")
        self.assertEqual(r["current_release"], "v0.5.0")
        self.assertEqual(r["installed_version"], "v0.5.0")
        self.assertEqual(r["behind"], 1)          # behind main — and ignored
        self.assertFalse(r["can_install"])
        self.assertTrue(r["release_url"].endswith("/releases/tag/v0.5.0"))

    # -- AC2 ----------------------------------------------------------------
    def test_ac2_newer_local_tag_reports_update(self):
        clone = self._clone()
        g(["checkout", "-q", "v0.5.0"], clone)
        g(["tag", "v0.5.1", self.wip1], clone)   # local (unpushed) release
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: False)):
            r = dash.UpdateChecker(repo_dir=clone)._check()
        self.assertEqual(r["state"], "update")
        self.assertEqual(r["latest_release"], "v0.5.1")
        self.assertEqual(r["current_release"], "v0.5.0")
        self.assertTrue(r["release_url"].endswith("/releases/tag/v0.5.1"))
        self.assertFalse(r["can_install"])       # only the launchd guard
        self.assertTrue(any("launchd" in w for w in r["not_installable"]))
        self.assertIn("fetch --tags", r["install_cmd"])
        self.assertIn("checkout --detach v0.5.1", r["install_cmd"])

    # -- AC3 ----------------------------------------------------------------
    def test_ac3_install_checks_out_exactly_the_tag_never_main(self):
        # v0.5.1 is cut at WIP1, then WIP2 lands on main (untagged).
        # Install must land on v0.5.1 — not on main's head.
        g(["tag", "v0.5.1", self.wip1], self.builder)
        with open(os.path.join(self.builder, "f.txt"), "a") as f:
            f.write("wip2\n")
        g(["commit", "-qam", "wip2 on main (unreleased)"], self.builder)
        g(["push", "-q", "origin", "main", "v0.5.1"], self.builder)
        main_head = g(["rev-parse", "origin/main"], self.builder)
        clone = self._clone()
        g(["checkout", "-q", "v0.5.0"], clone)
        checker = dash.UpdateChecker(repo_dir=clone)
        fake_timer = mock.MagicMock()
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: True)), \
             mock.patch.object(dash.threading, "Timer", fake_timer):
            res = checker.install()
        self.assertTrue(res["ok"], res)
        self.assertEqual(res["installed"], "v0.5.1")
        fake_timer.assert_called_once()       # exit scheduled for KeepAlive
        head = g(["rev-parse", "HEAD"], clone)
        self.assertEqual(head, g(["rev-parse", "v0.5.1^{}"], clone))
        self.assertNotEqual(head, main_head)  # never main's untagged WIP
        self.assertEqual(g(["rev-parse", "--abbrev-ref", "HEAD"], clone), "HEAD")
        self.assertEqual(g(["status", "--porcelain", "--untracked-files=no"],
                           clone), "")

    def test_install_refused_when_not_under_launchd(self):
        clone = self._clone()
        g(["checkout", "-q", "v0.5.0"], clone)
        g(["tag", "v0.5.1", self.wip1], clone)
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: False)):
            res = dash.UpdateChecker(repo_dir=clone).install()
        self.assertFalse(res["ok"])
        self.assertIn("launchd", res["detail"])
        # Working tree untouched: still on v0.5.0.
        self.assertEqual(g(["rev-parse", "HEAD"], clone), self.tag_commit)

    def test_install_refused_with_dirty_tracked_file(self):
        clone = self._clone()
        g(["checkout", "-q", "v0.5.0"], clone)
        g(["tag", "v0.5.1", self.wip1], clone)
        with open(os.path.join(clone, "f.txt"), "a") as f:
            f.write("local edit\n")
        fake_timer = mock.MagicMock()
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: True)), \
             mock.patch.object(dash.threading, "Timer", fake_timer):
            res = dash.UpdateChecker(repo_dir=clone).install()
        self.assertFalse(res["ok"])
        self.assertIn("local changes to tracked files", res["detail"])
        fake_timer.assert_not_called()
        self.assertEqual(g(["rev-parse", "HEAD"], clone), self.tag_commit)

    # -- release-state edges -------------------------------------------------
    def test_no_release_tags_yet(self):
        bare = os.path.join(self.tmp, "bare2.git")
        g(["init", "--bare", "--initial-branch=main", bare], self.tmp)
        b = os.path.join(self.tmp, "b2")
        g(["clone", "-q", bare, b], self.tmp)
        with open(os.path.join(b, "f.txt"), "w") as f:
            f.write("x\n")
        g(["add", "."], b)
        g(["commit", "-q", "-m", "pre-release commit"], b)
        g(["push", "-q", "origin", "main"], b)
        clone = self._clone(origin=bare)
        r = dash.UpdateChecker(repo_dir=clone)._check()
        self.assertEqual(r["state"], "current")
        self.assertIsNone(r["latest_release"])
        self.assertIsNone(r["current_release"])
        self.assertIsNone(r["release_url"])
        self.assertTrue(r["installed_version"].startswith("dev-"))
        self.assertIn("no v* release tags yet", r["reason"])

    def test_head_beyond_latest_release_stays_current(self):
        # WIP commit after the latest tag: installed release is still the
        # tag, latest == installed -> current (no badge), never an install.
        clone = self._clone()
        g(["checkout", "-q", "main"], clone)      # at the untagged WIP head
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: True)):
            r = dash.UpdateChecker(repo_dir=clone)._check()
        self.assertEqual(r["state"], "current")
        self.assertEqual(r["current_release"], "v0.5.0")
        self.assertEqual(r["latest_release"], "v0.5.0")
        self.assertFalse(r["can_install"])
        self.assertEqual(r["behind"], 0)

    def test_head_before_first_release_offers_install(self):
        # Detached at a pre-release commit: no release ancestor -> the
        # existing v1.0.0 tag is a newer release and installable.
        bare = os.path.join(self.tmp, "bare3.git")
        g(["init", "--bare", "--initial-branch=main", bare], self.tmp)
        b = os.path.join(self.tmp, "b3")
        g(["clone", "-q", bare, b], self.tmp)
        with open(os.path.join(b, "f.txt"), "w") as f:
            f.write("x\n")
        g(["add", "."], b)
        g(["commit", "-q", "-m", "pre-release commit"], b)
        first = g(["rev-parse", "HEAD"], b)
        with open(os.path.join(b, "f.txt"), "w") as f:
            f.write("y\n")
        g(["commit", "-qam", "release"], b)
        g(["tag", "v1.0.0"], b)
        g(["push", "-q", "origin", "main", "v1.0.0"], b)
        clone = self._clone(origin=bare)
        g(["checkout", "-q", first], clone)
        with mock.patch.object(dash.UpdateChecker, "under_launchd",
                               classmethod(lambda cls: True)):
            r = dash.UpdateChecker(repo_dir=clone)._check()
        self.assertEqual(r["state"], "update")
        self.assertEqual(r["latest_release"], "v1.0.0")
        self.assertIsNone(r["current_release"])
        self.assertTrue(r["installed_version"].startswith("dev-"))
        self.assertTrue(r["can_install"])

    # -- AC4 / disabled + non-checkout ---------------------------------------
    def test_ac4_disabled(self):
        r = dash.UpdateChecker(repo_dir=self._clone(), enabled=False).check()
        self.assertEqual(r["state"], "disabled")

    def test_not_a_git_checkout(self):
        r = dash.UpdateChecker(repo_dir=self.tmp)._check()
        self.assertEqual(r["state"], "unknown")
        self.assertEqual(r["installed_version"], "unknown")


if __name__ == "__main__":
    unittest.main()
