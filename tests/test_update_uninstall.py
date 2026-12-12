"""`shiel update`, `shiel uninstall`, Settings' "Check for updates", and install.sh updating an install.

Hermetic: GitHub, subprocesses and the services are mocked; files live in temp folders.
"""
import argparse
import io
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from contextlib import redirect_stdout
from unittest import mock

import hermetic  # noqa: F401
import shielctl
import setup_apply
from shiel.ops import uninstaller
from shiel.ops import updater

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def rel(tag, pre=None, draft=False, assets=()):
    return {"tag_name": tag, "draft": draft, "prerelease": ("-" in tag) if pre is None else pre,
            "html_url": f"https://github.com/shiel-app/shiel-app/releases/tag/{tag}",
            "assets": [{"name": n, "browser_download_url": f"https://dl/{tag}/{n}"} for n in assets]}


RELEASES = [rel("v0.1.0-beta.2"), rel("v0.1.0-beta.10"), rel("v0.2.0-rc.1"), rel("v0.1.0"),
            rel("v0.1.1"), rel("v9.0.0", draft=True), rel("nightly"), rel("v0.1.2", pre=True)]


class Semver(unittest.TestCase):
    def test_ordering_matches_semver_spec(self):
        order = ["0.9.9", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2",
                 "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.1.0", "2.0.0"]
        shuffled = list(reversed(order))
        self.assertEqual(sorted(shuffled, key=updater.parse_version), order)
        for a, b in zip(order, order[1:]):
            self.assertEqual(updater.compare(a, b), -1, (a, b))
            self.assertEqual(updater.compare(b, a), 1, (a, b))

    def test_v_prefix_build_metadata_and_junk(self):
        self.assertEqual(updater.compare("v0.1.0-beta.2", "0.1.0-beta.2"), 0)
        self.assertEqual(updater.compare("1.0.0+build.5", "1.0.0"), 0)
        self.assertIsNone(updater.parse_version("nightly"))
        self.assertIsNone(updater.parse_version("1.0"))
        self.assertIsNone(updater.parse_version("1.0.0-"))
        self.assertEqual(updater.compare("junk", "0.0.1"), -1)
        self.assertTrue(updater.is_prerelease("0.1.0-beta.2"))
        self.assertFalse(updater.is_prerelease("0.1.0"))


class ReleaseSelection(unittest.TestCase):
    def test_stable_user_gets_stable_only(self):
        self.assertEqual(updater.select_release(RELEASES, "0.1.0")["tag_name"], "v0.1.1")

    def test_beta_flag_includes_prereleases(self):
        self.assertEqual(updater.select_release(RELEASES, "0.1.0", beta=True)["tag_name"], "v0.2.0-rc.1")

    def test_prerelease_user_gets_prereleases(self):
        self.assertEqual(updater.select_release(RELEASES, "0.1.0-beta.2")["tag_name"], "v0.2.0-rc.1")

    def test_drafts_and_untagged_skipped(self):
        tags = [r["tag_name"] for r in updater.candidates(RELEASES, "0.1.0", beta=True)]
        self.assertNotIn("v9.0.0", tags)
        self.assertNotIn("nightly", tags)
        self.assertEqual(tags[0], "v0.2.0-rc.1")
        self.assertEqual(tags.index("v0.1.0-beta.2") > tags.index("v0.1.0-beta.10"), True)

    def test_explicit_version(self):
        self.assertEqual(updater.select_release(RELEASES, "0.1.1", version="0.1.0-beta.10")["tag_name"], "v0.1.0-beta.10")
        self.assertIsNone(updater.select_release(RELEASES, "0.1.1", version="v9.0.0"))   # a draft
        with self.assertRaises(ValueError):
            updater.select_release(RELEASES, "0.1.1", version="latest")

    def test_installer_url_prefers_release_asset(self):
        self.assertEqual(updater.installer_url(rel("v0.3.0", assets=["install.sh", "install.ps1"])),
                         "https://dl/v0.3.0/install.sh")
        self.assertEqual(updater.installer_url(rel("v0.3.0", assets=["install.ps1"]), windows=True),
                         "https://dl/v0.3.0/install.ps1")
        self.assertEqual(updater.installer_url(rel("v0.3.0")),
                         "https://raw.githubusercontent.com/shiel-app/shiel-app/v0.3.0/install.sh")


class UpdateCheckEndpoint(unittest.TestCase):
    def setUp(self):
        updater._CACHE.update({"at": 0.0, "for": None, "result": None})

    def test_check_parses_releases_and_caches_an_hour(self):
        calls = []

        def fetch(url, timeout=10):
            calls.append((url, timeout))
            return RELEASES

        r = updater.check_cached("0.1.0-beta.2", now=1000.0, fetch=fetch)
        self.assertEqual(r, {"current": "0.1.0-beta.2", "latest": "0.2.0-rc.1", "update_available": True,
                             "url": "https://github.com/shiel-app/shiel-app/releases/tag/v0.2.0-rc.1"})
        self.assertEqual(calls, [("https://api.github.com/repos/shiel-app/shiel-app/releases?per_page=20", 5)])
        updater.check_cached("0.1.0-beta.2", now=1000.0 + 3599, fetch=fetch)
        self.assertEqual(len(calls), 1)
        updater.check_cached("0.1.0-beta.2", now=1000.0 + 3601, fetch=fetch)
        self.assertEqual(len(calls), 2)

    def test_up_to_date_and_errors(self):
        r = updater.check_cached("0.1.1", now=1.0, fetch=lambda url, timeout=10: RELEASES)
        self.assertEqual((r["latest"], r["update_available"]), ("0.1.1", False))
        updater._CACHE.update({"at": 0.0, "for": None, "result": None})

        def down(url, timeout=10):
            raise OSError("network down")

        r = updater.check_cached("0.1.1", now=1.0, fetch=down)
        self.assertFalse(r["update_available"])
        self.assertIn("network down", r["error"])
        self.assertIsNone(updater._CACHE["result"])   # failures aren't cached
        r = updater.check_cached("0.1.1", now=2.0, fetch=lambda url, timeout=10: {"message": "rate limited"})
        self.assertIn("error", r)

    def test_server_route(self):
        import server
        h = server.Handler.__new__(server.Handler)
        h.path = "/api/update-check"
        h._authorize = lambda: (True, "a@example.com")
        sent = []
        h._json = lambda status, obj: sent.append((status, obj))
        with mock.patch.object(server.updater, "check_cached", return_value={"current": "x", "latest": "y", "url": "u",
                                                                              "update_available": True}) as cc:
            h.do_GET()
        cc.assert_called_once_with(server.__version__)
        self.assertEqual(sent, [(200, {"current": "x", "latest": "y", "url": "u", "update_available": True})])


def _touch(path, data="x"):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(data)


class _Home:
    """A fake home folder with a Shiel install, for one OS's path layout."""

    def __init__(self, td, platform):
        h = os.path.join(td, "home")
        os.makedirs(h)
        if platform == "win32":
            local = os.path.join(h, "AppData", "Local")
            app, logs = os.path.join(local, "Shiel", "app"), os.path.join(local, "Shiel", "logs")
        else:
            app = os.path.join(h, ".local", "share", "shiel-app")
            logs = os.path.join(h, "Library", "Logs", "shiel") if platform == "darwin" else \
                os.path.join(h, ".local", "state", "shiel", "logs")
        self.paths = setup_apply.default_paths(app_dir=app, config_dir=os.path.join(h, ".config", "shiel"), home=h)
        self.paths["logs_dir"] = logs
        p = self.paths
        _touch(os.path.join(app, "server.py"))
        _touch(os.path.join(app, "models", "m.gguf"), "m" * (2 * 1024 * 1024))
        _touch(os.path.join(p["config_dir"], "api-key"))
        _touch(os.path.join(logs, "webui.log"))
        _touch(os.path.join(os.path.dirname(app), "." + os.path.basename(app) + ".bootstrap.status"), "ok\n")
        if platform == "win32":
            _touch(os.path.join(os.path.dirname(logs), "bin", "shiel.cmd"))
            _touch(os.path.join(os.path.dirname(logs), "bin", "uv.exe"))
        else:
            _touch(os.path.join(p["local_bin"], "shiel"))
            _touch(os.path.join(p["local_bin"], "uv"))   # not Shiel's alone: stays
        if platform == "darwin":
            _touch(os.path.join(p["launch_agents"], "local.shiel.app.plist"))
            _touch(os.path.join(p["launch_agents"], "local.shiel.server.plist"))
            _touch(os.path.join(p["launch_agents"], "com.other.app.plist"))
        if platform == "linux":
            _touch(os.path.join(p["systemd_user"], "shiel-app.service"))
            _touch(os.path.join(p["systemd_user"], "other.service"))
        # Qwen Code installed by Shiel; a ComfyUI the user had themselves
        _touch(os.path.join(p["qwen_prefix"], "node_modules", "x"))
        uninstaller.write_marker(p["qwen_prefix"])
        _touch(os.path.join(p["qwen_home"], "settings.json"))
        _touch(os.path.join(p["comfy_dir"], "main.py"))
        _touch(os.path.join(p["comfy_shared"], "models", "checkpoints", "c.safetensors"))


def _read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def _no_run(*a, **k):
    return subprocess.CompletedProcess(a[0] if a else [], 1, "", "")


class UninstallPlan(unittest.TestCase):
    def _plan(self, platform, **kw):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        fh = _Home(td, platform)
        items, refused, kept = uninstaller.plan(fh.paths, platform=platform, run=kw.pop("run", _no_run),
                                                docker=kw.pop("docker", False), **kw)
        return fh.paths, items, refused, kept

    def _listed(self, items):
        return {it.get("path") or it.get("name") for it in items}

    def test_mac(self):
        p, items, refused, kept = self._plan("darwin")
        la = p["launch_agents"]
        self.assertEqual(self._listed(items), {
            os.path.join(la, "local.shiel.app.plist"), os.path.join(la, "local.shiel.server.plist"),
            os.path.join(p["local_bin"], "shiel"), p["logs_dir"], p["qwen_prefix"], p["config_dir"], p["app_dir"],
            os.path.join(os.path.dirname(p["app_dir"]), ".shiel-app.bootstrap.status")})
        self.assertEqual(items[-2]["path"], p["app_dir"])   # the app goes last (bar its status file)
        self.assertGreaterEqual(next(i for i in items if i["path"] == p["app_dir"])["size"], 2 * 1024 * 1024)
        self.assertEqual(refused, [])
        kept_paths = [k for k, _ in kept]
        self.assertIn(p["qwen_home"], kept_paths)       # no marker: the user's own Qwen Code settings
        self.assertIn(p["comfy_dir"], kept_paths)
        self.assertIn(p["comfy_shared"], kept_paths)
        self.assertTrue(next(i for i in items if i["path"] == p["config_dir"]).get("warn"))

    def test_linux_keep_config(self):
        p, items, refused, kept = self._plan("linux", keep_config=True)
        listed = self._listed(items)
        self.assertIn(os.path.join(p["systemd_user"], "shiel-app.service"), listed)
        self.assertNotIn(os.path.join(p["systemd_user"], "other.service"), listed)
        self.assertIn(os.path.dirname(p["logs_dir"]), listed)    # ~/.local/state/shiel
        self.assertNotIn(p["config_dir"], listed)
        self.assertIn((p["config_dir"], "--keep-config"), kept)

    def test_windows(self):
        def run(cmd, **kw):
            return subprocess.CompletedProcess(cmd, 0 if cmd[:2] == ["schtasks", "/Query"] else 1, "", "")
        p, items, refused, kept = self._plan("win32", run=run)
        root = os.path.dirname(p["logs_dir"])
        listed = self._listed(items)
        self.assertIn("Shiel", listed)                             # the scheduled task
        self.assertIn(os.path.join(root, "bin", "shiel.cmd"), listed)
        self.assertNotIn(os.path.join(root, "bin", "uv.exe"), listed)
        self.assertIn(p["app_dir"], listed)
        self.assertIn(p["logs_dir"], listed)
        self.assertEqual(refused, [])

    def test_docker_container(self):
        def run(cmd, **kw):
            return subprocess.CompletedProcess(cmd, 0, "[]", "")
        with mock.patch.object(uninstaller.shutil, "which", return_value="/usr/bin/docker"):
            _, items, _, _ = self._plan("linux", run=run, docker=True)
        self.assertIn("shiel-searxng", self._listed(items))

    def test_comfy_with_marker_is_listed(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        fh = _Home(td, "linux")
        uninstaller.write_marker(fh.paths["comfy_dir"])
        items, _, _ = uninstaller.plan(fh.paths, platform="linux", run=_no_run, docker=False)
        self.assertIn(fh.paths["comfy_dir"], self._listed(items))
        self.assertNotIn(fh.paths["comfy_shared"], self._listed(items))


class UninstallSafety(unittest.TestCase):
    def setUp(self):
        self.td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, self.td, True)
        self.fh = _Home(self.td, "linux")
        self.p = self.fh.paths

    def test_dangerous_paths_refused(self):
        h = self.p["home"]
        for path in (h, h + os.sep, "/", os.path.dirname(h), os.path.join(h, ".config"), os.path.join(h, ".local", "bin"),
                     os.path.join(h, ".local", "share"), self.p["systemd_user"], self.p["launch_agents"],
                     os.path.join(h, "Documents"), "relative/path", os.path.join(self.td, "elsewhere")):
            self.assertIsNotNone(uninstaller.check_path(path, self.p, "linux"), path)
        self.assertIsNone(uninstaller.check_path(self.p["app_dir"], self.p, "linux"))

    def test_config_dir_pointing_at_home_is_refused(self):
        self.p["config_dir"] = self.p["home"]
        items, refused, _ = uninstaller.plan(self.p, platform="linux", run=_no_run, docker=False)
        self.assertNotIn(self.p["home"], {i.get("path") for i in items})
        self.assertIn(self.p["home"], [r for r, _ in refused])

    def test_app_dir_outside_home_or_not_shiel_is_refused(self):
        outside = os.path.join(self.td, "opt-shiel")
        _touch(os.path.join(outside, "server.py"))
        self.p["app_dir"] = outside
        _, refused, _ = uninstaller.plan(self.p, platform="linux", run=_no_run, docker=False)
        self.assertIn(outside, [r for r, _ in refused])
        notshiel = os.path.join(self.p["home"], "Projects")
        _touch(os.path.join(notshiel, "thesis.tex"))
        self.p["app_dir"] = notshiel
        items, refused, _ = uninstaller.plan(self.p, platform="linux", run=_no_run, docker=False)
        self.assertIn(notshiel, [r for r, _ in refused])
        self.assertNotIn(notshiel, {i.get("path") for i in items})

    def test_symlinks_are_not_followed(self):
        precious = os.path.join(self.td, "precious")
        _touch(os.path.join(precious, "keep.txt"))
        os.symlink(precious, os.path.join(self.p["app_dir"], "models", "linked"))
        shutil.rmtree(self.p["logs_dir"])
        os.symlink(precious, self.p["logs_dir"])   # the logs folder itself is a link
        items, _, _ = uninstaller.plan(self.p, platform="linux", keep_config=True, run=_no_run, docker=False)
        out = []
        fails = uninstaller.remove(items, self.p, platform="linux", run=_no_run, out=out.append)
        self.assertEqual(fails, 0, out)
        self.assertTrue(os.path.isfile(os.path.join(precious, "keep.txt")))
        self.assertFalse(os.path.exists(self.p["app_dir"]))
        self.assertFalse(os.path.lexists(self.p["logs_dir"]))
        self.assertTrue(os.path.isfile(os.path.join(self.p["config_dir"], "api-key")))
        self.assertTrue(os.path.isfile(os.path.join(self.p["local_bin"], "uv")))
        self.assertTrue(os.path.isdir(self.p["qwen_home"]))
        self.assertTrue(os.path.isdir(self.p["comfy_dir"]))

    def test_remove_rechecks_paths(self):
        out = []
        fails = uninstaller.remove([{"kind": "dir", "path": self.p["home"], "what": "x"}], self.p,
                                   platform="linux", run=_no_run, out=out.append)
        self.assertEqual(fails, 1)
        self.assertTrue(os.path.isdir(self.p["home"]))

    def test_systemd_and_launchd_commands(self):
        calls = []

        def run(cmd, **kw):
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "", "")
        items, _, _ = uninstaller.plan(self.p, platform="linux", run=run, docker=False)
        uninstaller.remove([i for i in items if i["kind"] == "systemd"], self.p, platform="linux", run=run, out=lambda *_: None)
        self.assertIn(["systemctl", "--user", "disable", "--now", "shiel-app.service"], calls)
        self.assertEqual(calls[-1], ["systemctl", "--user", "daemon-reload"])
        self.assertFalse(os.path.exists(os.path.join(self.p["systemd_user"], "shiel-app.service")))


class ShielctlCommands(unittest.TestCase):
    def test_uninstall_dry_run_removes_nothing(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        fh = _Home(td, sys.platform if sys.platform in ("darwin", "win32") else "linux")
        args = argparse.Namespace(keep_config=False, yes=False, dry_run=True)
        out = []
        with mock.patch.object(shielctl, "cmd_stop") as stop, mock.patch.object(uninstaller, "_docker_has_container", return_value=None):
            rc = shielctl.cmd_uninstall(fh.paths, None, args, run=_no_run, ask=lambda *_: "y", out=out.append)
        self.assertEqual(rc, 0)
        stop.assert_not_called()
        self.assertTrue(os.path.isdir(fh.paths["app_dir"]))
        text = "\n".join(out)
        self.assertIn(fh.paths["app_dir"], text)
        self.assertIn("API keys", text)
        self.assertIn("nothing was removed", text)

    def test_uninstall_needs_a_yes(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        fh = _Home(td, "linux")
        args = argparse.Namespace(keep_config=False, yes=False, dry_run=False)
        real_plan = uninstaller.plan
        with mock.patch.object(shielctl, "cmd_stop") as stop, \
                mock.patch.object(shielctl.uninstaller, "plan", lambda paths, **k: real_plan(paths, platform="linux", docker=False, **k)):
            def eof(*_):
                raise EOFError
            rc = shielctl.cmd_uninstall(fh.paths, None, args, run=_no_run, ask=eof, out=lambda *_: None)
        self.assertEqual(rc, 1)
        stop.assert_not_called()
        self.assertTrue(os.path.isdir(fh.paths["app_dir"]))

    def _update_env(self, version="0.1.0-beta.2"):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        app = os.path.join(td, "app")
        _touch(os.path.join(app, "VERSION"), version + "\n")
        _touch(os.path.join(app, "shielctl.py"))
        paths = setup_apply.default_paths(app_dir=app, config_dir=os.path.join(td, "cfg"), home=td)
        return paths

    def test_update_check_only_prints(self):
        paths = self._update_env()
        args = argparse.Namespace(version=None, beta=False, check=True, config_dir=None)
        buf = io.StringIO()
        with redirect_stdout(buf), mock.patch.object(shielctl, "cmd_stop") as stop:
            rc = shielctl.cmd_update(paths, None, args, fetch=lambda url, timeout=10: RELEASES,
                                     download=mock.Mock(), run=mock.Mock())
        self.assertEqual(rc, 0)
        stop.assert_not_called()
        self.assertIn("0.2.0-rc.1", buf.getvalue())
        self.assertIn("shiel update", buf.getvalue())

    def test_update_runs_tagged_installer_bootstrap_only(self):
        paths = self._update_env()
        _touch(os.path.join(paths["config_dir"], "webui.json"), "{}")
        args = argparse.Namespace(version=None, beta=False, check=False, config_dir=None)
        runs = []

        def run(cmd, env=None, check=False):
            runs.append((cmd, env))
            if "--bootstrap-only" in cmd or "-BootstrapOnly" in cmd:
                with open(os.path.join(paths["app_dir"], "VERSION"), "w") as f:
                    f.write("0.2.0-rc.1\n")
            return subprocess.CompletedProcess(cmd, 0)

        downloads = []
        releases = [rel("v0.2.0-rc.1", assets=["install.sh", "install.ps1"]), rel("v0.1.0-beta.2")]
        buf = io.StringIO()
        with redirect_stdout(buf), mock.patch.object(shielctl, "cmd_stop") as stop:
            rc = shielctl.cmd_update(paths, None, args, fetch=lambda url, timeout=10: releases,
                                     download=lambda url, dest: (downloads.append(url), _touch(dest)), run=run)
        self.assertEqual(rc, 0, buf.getvalue())
        stop.assert_called_once()
        name = "install.ps1" if sys.platform == "win32" else "install.sh"
        self.assertEqual(downloads, [f"https://dl/v0.2.0-rc.1/{name}"])
        cmd, env = runs[0]
        self.assertTrue("--bootstrap-only" in cmd or "-BootstrapOnly" in cmd)
        self.assertEqual(env["SHIEL_REPO_BRANCH"], "v0.2.0-rc.1")
        self.assertEqual(env["SHIEL_APP_DIR"], paths["app_dir"])
        self.assertEqual(runs[1][0][-1], "start")               # restarted with the new code
        self.assertIn("Shiel 0.1.0-beta.2 -> 0.2.0-rc.1", buf.getvalue())

    def test_update_when_current(self):
        paths = self._update_env("0.2.0-rc.1")
        args = argparse.Namespace(version=None, beta=False, check=False, config_dir=None)
        buf = io.StringIO()
        with redirect_stdout(buf), mock.patch.object(shielctl, "cmd_stop") as stop:
            rc = shielctl.cmd_update(paths, None, args, fetch=lambda url, timeout=10: RELEASES,
                                     download=mock.Mock(), run=mock.Mock())
        self.assertEqual(rc, 0)
        stop.assert_not_called()
        self.assertIn("up to date", buf.getvalue())

    def test_subcommand_flags_parse(self):
        with mock.patch.object(shielctl, "cmd_update", return_value=0) as cu, self.assertRaises(SystemExit):
            shielctl.main(["update", "--version", "v0.1.0", "--beta", "--check"])
        args = cu.call_args[0][2]
        self.assertEqual((args.version, args.beta, args.check), ("v0.1.0", True, True))
        with mock.patch.object(shielctl, "cmd_uninstall", return_value=0) as cun, self.assertRaises(SystemExit):
            shielctl.main(["uninstall", "--dry-run", "--keep-config", "--yes"])
        args = cun.call_args[0][2]
        self.assertEqual((args.dry_run, args.keep_config, args.yes), (True, True, True))


class InstallerMarkers(unittest.TestCase):
    def test_marker_names_match(self):
        self.assertEqual(setup_apply.INSTALL_MARKER, uninstaller.MARKER)

    def test_code_install_marks_only_folders_it_created(self):
        with tempfile.TemporaryDirectory() as td:
            paths = setup_apply.default_paths(app_dir=os.path.join(td, "app"), config_dir=os.path.join(td, "cfg"), home=td)
            _touch(os.path.join(paths["qwen_home"], "settings.json"))   # the user's own Qwen Code settings
            with open(os.path.join(paths["qwen_home"], "settings.json"), "w") as f:
                f.write('{"theme": "dark"}\n')   # valid JSON: the step merges Shiel's provider into it
            job = setup_apply.InstallJob.__new__(setup_apply.InstallJob)
            job.paths = paths
            job._log = lambda *a, **k: None
            job.catalog = {"qwen_code": {"package": "@qwen-code/qwen-code"}}
            job.run_cmd = lambda *a, **k: subprocess.CompletedProcess(a[0], 0, "", "")
            with mock.patch.object(setup_apply.shutil, "which", return_value="/usr/bin/npm"):
                job._do_code_install(0, {})
            self.assertTrue(os.path.isfile(os.path.join(paths["qwen_prefix"], uninstaller.MARKER)))
            self.assertFalse(os.path.isfile(os.path.join(paths["qwen_home"], uninstaller.MARKER)))


@unittest.skipIf(sys.platform == "win32" or not shutil.which("bash"), "needs bash")
class InstallScript(unittest.TestCase):
    def test_bash_syntax(self):
        r = subprocess.run(["bash", "-n", os.path.join(ROOT, "install.sh")], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_release_pinning_sed_still_matches(self):
        with open(os.path.join(ROOT, "install.sh"), encoding="utf-8") as f:
            self.assertEqual(f.read().count("SHIEL_REPO_BRANCH:-main"), 1)
        with open(os.path.join(ROOT, "install.ps1"), encoding="utf-8") as f:
            self.assertEqual(f.read().count('} else { "main" }'), 1)

    def _sandbox(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        home = os.path.join(td, "home")
        fake_bin = os.path.join(home, ".local", "bin")   # first on the script's PATH
        os.makedirs(fake_bin)
        with open(os.path.join(fake_bin, "uv"), "w") as f:
            f.write("#!/bin/sh\nexit 0\n")
        with open(os.path.join(fake_bin, "curl"), "w") as f:
            f.write('#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = "-o" ] && cp "$FAKE_TARBALL" "$2"; shift; done\n')
        for n in ("uv", "curl"):
            os.chmod(os.path.join(fake_bin, n), 0o755)
        script_dir = os.path.join(td, "script")
        os.makedirs(script_dir)
        shutil.copy(os.path.join(ROOT, "install.sh"), script_dir)
        return td, home, os.path.join(script_dir, "install.sh")

    def _run(self, home, script, app, ref, extra_env=None):
        env = {"HOME": home, "PATH": "/usr/bin:/bin", "SHIEL_REPO_BRANCH": ref, **(extra_env or {})}
        return subprocess.run(["bash", script, "--bootstrap-only", "--app-dir", app], env=env,
                              capture_output=True, text=True, timeout=120)

    def test_archive_install_is_updated_and_runtime_kept(self):
        td, home, script = self._sandbox()
        src = os.path.join(td, "src", "shiel-app-0.2.0")
        for name, data in (("server.py", "new"), ("setup_server.py", ""), ("shielctl.py", ""), ("VERSION", "0.2.0\n"),
                           ("requirements.txt", ""), ("static/new.js", "")):
            _touch(os.path.join(src, name), data)
        tarball = os.path.join(td, "shiel.tar.gz")
        with tarfile.open(tarball, "w:gz") as t:
            t.add(src, arcname="shiel-app-0.2.0")
        app = os.path.join(home, ".local", "share", "shiel-app")
        for name, data in (("server.py", "old"), ("VERSION", "0.1.0\n"), ("static/old.js", ""), ("gone.py", ""),
                           ("models/m.gguf", "model"), ("data/chats.db", "db"), ("jobs/j", ""), ("bin/llama-server", ""),
                           ("mystuff/notes", "mine")):
            _touch(os.path.join(app, name), data)
        _touch(os.path.join(app, ".shiel-files"), "server.py\nVERSION\nstatic\ngone.py\nvenv\n../escape\n")
        _touch(os.path.join(app, "venv", "bin", "python"), "#!/bin/sh\nexit 0\n")
        os.chmod(os.path.join(app, "venv", "bin", "python"), 0o755)
        r = self._run(home, script, app, "v0.2.0", {"FAKE_TARBALL": tarball})
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        read = lambda n: _read(os.path.join(app, n))   # noqa: E731
        self.assertEqual(read("VERSION"), "0.2.0\n")
        self.assertEqual(read("server.py"), "new")
        self.assertEqual(read(".shiel-ref"), "v0.2.0\n")
        self.assertTrue(os.path.isfile(os.path.join(app, "static", "new.js")))
        self.assertFalse(os.path.exists(os.path.join(app, "static", "old.js")))
        self.assertFalse(os.path.exists(os.path.join(app, "gone.py")))
        for kept in ("models/m.gguf", "data/chats.db", "jobs/j", "bin/llama-server", "mystuff/notes", "venv/bin/python"):
            self.assertTrue(os.path.isfile(os.path.join(app, kept)), kept)
        self.assertIn("static", read(".shiel-files").split())
        self.assertTrue(os.path.isfile(os.path.join(home, ".local", "bin", "shiel")))

    @unittest.skipUnless(shutil.which("git"), "needs git")
    def test_shallow_git_install_moves_to_a_tag(self):
        if sys.platform == "darwin" and subprocess.run(["xcode-select", "-p"], capture_output=True).returncode != 0:
            self.skipTest("no real git on this Mac")
        td, home, script = self._sandbox()
        origin = os.path.join(td, "origin")
        g = lambda *a, cwd=origin: subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *a],   # noqa: E731
                                                  cwd=cwd, check=True, capture_output=True, text=True)
        os.makedirs(origin)
        g("init", "-q", "-b", "main")
        for name in ("server.py", "setup_server.py", "requirements.txt"):
            _touch(os.path.join(origin, name), "")
        _touch(os.path.join(origin, "VERSION"), "0.1.0\n")
        g("add", "-A")
        g("commit", "-qm", "one")
        g("tag", "v0.1.0")
        _touch(os.path.join(origin, "VERSION"), "0.2.0\n")
        g("commit", "-qam", "two")
        g("tag", "v0.2.0")
        _touch(os.path.join(origin, "VERSION"), "0.3.0-dev\n")
        g("commit", "-qam", "three")
        app = os.path.join(home, ".local", "share", "shiel-app")
        subprocess.run(["git", "clone", "-q", "--depth", "1", "--branch", "v0.1.0", "file://" + origin, app],
                       check=True, capture_output=True)
        _touch(os.path.join(app, "venv", "bin", "python"), "#!/bin/sh\nexit 0\n")
        os.chmod(os.path.join(app, "venv", "bin", "python"), 0o755)
        # The fake curl copies this file for every download (on Linux, the Node.js bundling step runs too).
        blank = os.path.join(td, "blank")
        _touch(blank, "")
        env = {"PATH": "/usr/bin:/bin:" + os.path.dirname(shutil.which("git")), "FAKE_TARBALL": blank}
        r = self._run(home, script, app, "v0.2.0", env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(_read(os.path.join(app, "VERSION")), "0.2.0\n")
        self.assertEqual(_read(os.path.join(app, ".shiel-ref")), "v0.2.0\n")
        r = self._run(home, script, app, "main", env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(_read(os.path.join(app, "VERSION")), "0.3.0-dev\n")


if __name__ == "__main__":
    unittest.main()


class ComfyMarker(unittest.TestCase):
    """setup_apply marks ~/ComfyUI as Shiel's only when it cloned it, so uninstall never offers to
    delete a ComfyUI the user already had."""

    def run_install(self, existing):
        import setup_apply
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, True)
        paths = setup_apply.default_paths(app_dir=td, config_dir=os.path.join(td, "cfg"), home=td)
        cdir = paths["comfy_dir"]
        if existing:
            os.makedirs(cdir)

        def run_cmd(argv, **kw):
            if "clone" in argv:
                os.makedirs(argv[-1], exist_ok=True)
            return mock.Mock(returncode=0, stdout="", stderr="")

        job = setup_apply.InstallJob({"actions": []}, {}, {"comfyui": {}}, paths=paths)
        job.run_cmd = run_cmd
        job._update_item = lambda *a, **k: None
        with mock.patch.object(setup_apply.shutil, "which", return_value="/usr/bin/git"):
            job._do_comfy_install(0, {"accel": "cpu"})
        return os.path.exists(os.path.join(cdir, ".installed-by-shiel"))

    def test_cloned_comfy_is_marked(self):
        self.assertTrue(self.run_install(existing=False))

    def test_existing_comfy_is_not_marked(self):
        self.assertFalse(self.run_install(existing=True))
