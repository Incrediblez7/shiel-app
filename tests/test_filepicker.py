import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import hermetic  # noqa: F401
import filepicker
import server

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"
REAL_COMMAND = filepicker._command


def done(returncode=0, out=b"", err=b""):
    return subprocess.CompletedProcess([], returncode, out, err)


class Picker(unittest.TestCase):
    def setUp(self):
        # CI has no zenity or kdialog; the chooser command itself is not under test here.
        patcher = patch.object(filepicker, "_command", return_value=["chooser"])
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_returns_the_chosen_path_without_a_trailing_slash(self):
        with patch.object(filepicker, "available", return_value=True), \
                patch.object(filepicker.subprocess, "run", return_value=done(out=b"/Users/me/Projects/app/\n")) as run:
            self.assertEqual(filepicker.pick("folder", "Pick"), "/Users/me/Projects/app")
        self.assertTrue(run.called)

    def test_cancel_is_none_and_failure_is_an_error(self):
        with patch.object(filepicker, "available", return_value=True):
            with patch.object(filepicker.subprocess, "run", return_value=done(1, b"", b"execution error: User canceled. (-128)")):
                self.assertIsNone(filepicker.pick("file"))
            with patch.object(filepicker.subprocess, "run", return_value=done(1)):
                self.assertIsNone(filepicker.pick("file"))
            with patch.object(filepicker.subprocess, "run", return_value=done(1, b"", b"boom")):
                with self.assertRaises(filepicker.PickerError):
                    filepicker.pick("file")

    def test_refuses_bad_kind_and_missing_desktop(self):
        with patch.object(filepicker, "available", return_value=True):
            with self.assertRaises(filepicker.PickerError):
                filepicker.pick("socket")
        with patch.object(filepicker, "available", return_value=False):
            with self.assertRaises(filepicker.PickerError):
                filepicker.pick("folder")

    def test_only_one_chooser_at_a_time(self):
        inside = threading.Event()
        release = threading.Event()

        def slow(*_a, **_k):
            inside.set()
            release.wait(5)
            return done(out=b"/tmp/x")

        with patch.object(filepicker, "available", return_value=True), patch.object(filepicker.subprocess, "run", side_effect=slow):
            t = threading.Thread(target=lambda: filepicker.pick("folder"))
            t.start()
            self.assertTrue(inside.wait(5))
            with self.assertRaises(filepicker.PickerBusy):
                filepicker.pick("folder")
            release.set()
            t.join(5)

    def test_start_folder_falls_back_to_an_existing_parent(self):
        with tempfile.TemporaryDirectory() as td:
            real = os.path.realpath(td)
            self.assertEqual(os.path.realpath(filepicker._start_dir(os.path.join(td, "not", "here"))), real)
        self.assertIsNone(filepicker._start_dir(""))
        self.assertIsNone(filepicker._start_dir(None))

    def test_macos_prompt_is_escaped(self):
        with patch.object(filepicker.sys, "platform", "darwin"):
            argv = REAL_COMMAND("folder", 'Say "hi"', None)
        self.assertEqual(argv[0], "osascript")
        self.assertIn('choose folder with prompt "Say \\"hi\\""', argv[-1])


class ServerEndpoint(unittest.TestCase):
    def request(self, local=True):
        req = SimpleNamespace(headers={}, _json=lambda status, data: (status, data),
                              _browse_local=lambda: local, _json_body=lambda _limit=0: self.body)
        return req

    def test_only_a_browser_on_the_computer_gets_the_chooser(self):
        self.body = {"kind": "folder"}
        with patch.object(filepicker, "available", return_value=True), \
                patch.object(filepicker, "pick", return_value="/tmp/picked") as pick:
            self.assertEqual(server.Handler._browse(self.request(True)), (200, {"available": True}))
            self.assertEqual(server.Handler._browse(self.request(False)), (200, {"available": False}))
            self.assertEqual(server.Handler._browse(self.request(True), pick=True), (200, {"path": "/tmp/picked"}))
            status, _ = server.Handler._browse(self.request(False), pick=True)
            self.assertEqual(status, 403)
        self.assertEqual(pick.call_count, 1)

    def test_a_proxied_or_remote_request_is_not_local(self):
        for peer, headers, want in (("127.0.0.1", {"Host": "localhost:8090"}, True),
                                    ("127.0.0.1", {"Host": "localhost:8090", "Cf-Ray": "1"}, False),
                                    ("127.0.0.1", {"Host": "chat.example.com"}, False),
                                    ("192.168.1.9", {"Host": "localhost:8090"}, False)):
            req = SimpleNamespace(client_address=(peer, 1), headers=headers)
            self.assertEqual(server.Handler._browse_local(req), want, (peer, headers))

    def test_errors_become_messages(self):
        self.body = {"kind": "folder"}
        with patch.object(filepicker, "available", return_value=True):
            with patch.object(filepicker, "pick", side_effect=filepicker.PickerBusy("busy")):
                self.assertEqual(server.Handler._browse(self.request(True), pick=True), (409, {"error": "busy"}))
            with patch.object(filepicker, "pick", side_effect=filepicker.PickerError("nope")):
                self.assertEqual(server.Handler._browse(self.request(True), pick=True), (400, {"error": "nope"}))


class SetupEndpoint(unittest.TestCase):
    def test_setup_service_offers_and_runs_the_chooser_only_with_its_token(self):
        import setup_apply
        import setup_server
        with tempfile.TemporaryDirectory() as td:
            paths = setup_apply.default_paths(app_dir=str(ROOT), config_dir=os.path.join(td, "cfg"), home=td)
            catalog = json.loads((ROOT / "catalog.json").read_text())
            state = setup_server.SetupState(paths=paths, catalog=catalog, probe_fn=lambda: {}, token="tok")
            srv, _ = setup_server.start_server("127.0.0.1", 0, state=state)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            base = f"http://127.0.0.1:{srv.server_address[1]}/api/setup/browse"

            def call(method, token=True, body=None):
                req = urllib.request.Request(base, method=method, data=json.dumps(body).encode() if body is not None else None,
                                             headers={"X-Setup-Token": "tok"} if token else {})
                try:
                    with urllib.request.urlopen(req, timeout=5) as r:
                        return r.status, json.loads(r.read())
                except urllib.error.HTTPError as e:
                    return e.code, json.loads(e.read() or b"{}")

            try:
                self.assertEqual(call("GET", token=False)[0], 403)
                self.assertEqual(call("POST", token=False, body={})[0], 403)
                with patch.object(filepicker, "available", return_value=True), \
                        patch.object(filepicker, "pick", return_value="/tmp/comfy") as pick:
                    self.assertEqual(call("GET"), (200, {"available": True}))
                    self.assertEqual(call("POST", body={"kind": "folder"}), (200, {"path": "/tmp/comfy"}))
                    self.assertEqual(pick.call_args.args[0], "folder")
                with patch.object(filepicker, "available", return_value=False):
                    self.assertEqual(call("GET"), (200, {"available": False}))
                    self.assertEqual(call("POST", body={"kind": "folder"})[0], 403)
            finally:
                srv.shutdown()
                srv.server_close()


class Wiring(unittest.TestCase):
    """Every place a path is typed has a Browse… button."""

    def read(self, name):
        return (STATIC / name).read_text(encoding="utf-8")

    def test_pages_load_the_script_before_the_code_that_uses_it(self):
        index, setup = self.read("index.html"), self.read("setup.html")
        self.assertIn('<script src="browse.js"></script>', index)
        self.assertLess(index.index('<script src="browse.js"></script>'), index.index('<script src="settings.js"></script>'))
        self.assertLess(index.index('<script src="browse.js"></script>'), index.index('<script src="connectors.js"></script>'))
        self.assertLess(setup.index('<script src="browse.js"></script>'), setup.index('<script src="setup.js"></script>'))

    def test_path_fields_have_buttons(self):
        settings = self.read("settings.js")
        self.assertIn('Browse.attach(addIn, { kind: "folder"', settings)
        self.assertIn('Browse.attach(path, { kind: "folder"', settings)
        self.assertIn('Browse.attach(path, { kind: "folder"', self.read("importer.js"))
        self.assertIn('Browse.attach(cmd.input, { kind: "file"', self.read("connectors.js"))
        setup = self.read("setup.js")
        for key, kind in (("comfyDir", "folder"), ("dtPath", "file"), ("customAgentCmd", "file")):
            self.assertRegex(setup, rf'field\("{key}", "[^"]+", \{{ browse: "{kind}"')

    def test_buttons_have_visible_text_and_so_no_tooltip(self):
        js = self.read("browse.js")
        self.assertIn('"Browse…"', js)
        self.assertNotIn("data-tooltip", js)
        self.assertNotIn(".title =", js)

    def test_code_mode_falls_back_to_browse_for_local_folder(self):
        code = self.read("code.js")
        self.assertIn("browseOk", code, "code.js should track Browse availability")
        self.assertIn("window.Browse?.available?.()", code, "code.js should check Browse.available()")
        self.assertIn("window.Browse.pick(", code, "code.js should use Browse.pick() as fallback")
        self.assertIn("window.ShielDesktop?.pickFolder || browseOk", code,
                       "code.js should show 'Add local folder…' when Browse is available")


if __name__ == "__main__":
    unittest.main()
