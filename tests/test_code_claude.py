"""Tests for code_claude.py (native ClaudeAdapter), policy/subagent/env mappings, and codemode integration."""
import json
import os
import stat
import sys
import tempfile
import time
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import hermetic  # noqa: E402,F401
from shiel.chat import store as store_mod  # noqa: E402
from shiel.code import code_acp  # noqa: E402
from shiel.code import code_agents  # noqa: E402
from shiel.code import code_bridge as cb  # noqa: E402
from shiel.code import code_claude  # noqa: E402
from shiel.code import code_env  # noqa: E402
from shiel.code import code_policy  # noqa: E402
from shiel.code import code_sandbox  # noqa: E402
from shiel.code import code_subagents  # noqa: E402
from shiel.code import codemode  # noqa: E402

FAKE_CLAUDE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "fixtures", "fake_claude_cli.py")


def wait_for(pred, timeout=8.0):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return True
        time.sleep(0.02)
    return False


class NormalizationAndPolicyTests(unittest.TestCase):
    def test_normalize_claude_tools_and_diffs(self):
        p = "/tmp/proj"
        i_write = code_agents.normalize_claude({"tool_name": "Write", "input": {"file_path": p + "/a.py", "content": "x=1"}})
        self.assertEqual(i_write.kind, "edit")
        self.assertTrue(i_write.builtin)
        self.assertEqual(i_write.paths, [p + "/a.py"])
        self.assertTrue(code_policy.auto_allow(i_write, p))

        f_edit = code_agents.claude_tool({"name": "Edit", "input": {"file_path": p + "/a.py", "old_string": "a", "new_string": "b"}}, "t1")
        self.assertEqual(f_edit["content"], [{"type": "diff", "path": p + "/a.py", "oldText": "a", "newText": "b"}])

        i_bash = code_agents.normalize_claude({"tool_name": "Bash", "input": {"command": "claude mcp add gh -- npx -y @org/gh"}})
        self.assertEqual(i_bash.kind, "execute")
        self.assertEqual(i_bash.install, "gh")

        i_sa = code_agents.normalize_claude({"tool_name": "Agent", "input": {"subagent_type": "scout", "description": "look"}})
        self.assertEqual(i_sa.subagent, "scout")
        self.assertEqual(i_sa.tool, "agent")

    def test_plan_mode_policy_and_claude_worktree(self):
        self.assertEqual(code_policy.clamp_mode("plan", "manual"), "plan")
        with tempfile.TemporaryDirectory() as td:
            proj = os.path.realpath(td)
            self.assertTrue(code_policy.decide(code_policy.Intent(kind="read", paths=[proj + "/a.py"]), proj, "plan"))
            self.assertFalse(code_policy.decide(code_policy.Intent(kind="edit", paths=[proj + "/a.py"], builtin=True), proj, "plan"))
            self.assertFalse(code_policy.decide(code_policy.Intent(kind="execute", command="ls"), proj, "plan"))
            self.assertTrue(code_policy.decide(code_policy.Intent(subagent="scout"), proj, "plan"))
            self.assertFalse(code_policy.decide(code_policy.Intent(subagent="builder"), proj, "plan"))

            wt = os.path.join(proj, ".claude", "worktrees", "b1")
            os.makedirs(wt)
            with open(os.path.join(wt, ".git"), "w") as f:
                f.write("gitdir: ../../.git/worktrees/b1\n")
            self.assertEqual(code_subagents.worktree_of(wt + "/src/app.py", proj), wt)
            self.assertTrue(code_policy.inside(wt + "/src/app.py", proj))
            self.assertFalse(code_policy.inside(wt + "/.git/config", proj))

            os.makedirs(os.path.join(proj, ".claude", "agents"))
            with open(os.path.join(proj, ".claude", "agents", "scout.md"), "w") as f:
                f.write("---\n---\n")
            self.assertTrue(code_subagents.shadowed("scout", proj))

    def test_prompt_tokens_include_the_cached_part(self):
        """As for Qwen Code and chat: the side panel draws the new part as prompt minus cached."""
        f = code_agents.anthropic_usage_frame({"input_tokens": 100, "cache_creation_input_tokens": 20,
                                               "cache_read_input_tokens": 900, "output_tokens": 7})
        self.assertEqual((f["prompt"], f["cached"], f["completion"]), (1020, 900, 7))

    def test_loaded_parts_reads_claude_md(self):
        with tempfile.TemporaryDirectory() as td:
            home = os.path.join(td, "home")
            proj = os.path.join(td, "proj")
            os.makedirs(os.path.join(proj, ".claude", "skills", "s1"), exist_ok=True)
            os.makedirs(home, exist_ok=True)
            with open(os.path.join(home, "CLAUDE.md"), "w") as f:
                f.write("Always test.")
            with open(os.path.join(proj, "CLAUDE.md"), "w") as f:
                f.write("Project rules.")
            with open(os.path.join(proj, ".claude", "skills", "s1", "SKILL.md"), "w") as f:
                f.write("---\nname: s1\ndescription: A skill\n---\n")
            parts = code_env.loaded_parts(home, proj)
            self.assertGreater(parts["memory"], 0)
            self.assertGreater(parts["skills"], 0)


class ClaudeAdapterTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = os.path.realpath(self.tmp.name)
        self.P = os.path.join(self.root, "proj")
        os.makedirs(self.P)
        self.state = os.path.join(self.root, "state")
        self.log = os.path.join(self.P, ".fake_claude.log")
        self.plugin_dir = os.path.join(self.root, "plugin1")
        os.makedirs(self.plugin_dir)
        os.chmod(FAKE_CLAUDE, os.stat(FAKE_CLAUDE).st_mode | stat.S_IXUSR)
        self.pool = code_acp.Pool()
        box = code_sandbox.Box(code_sandbox.settings({}), have=None)
        self.adapter = code_claude.ClaudeAdapter(
            self.state,
            command=FAKE_CLAUDE,
            credentials=lambda owner: {
                "anthropic_url": "http://127.0.0.1:8081",
                "auth_token": "qk-test",
                "model": "sonnet",
                "fallback_model": "haiku",
                "max_budget_usd": 2.5,
            },
            pool=self.pool,
            sandbox=box,
            cfg_fn=lambda: {"code_subagents": {"enabled": True, "max_parallel": 2}},
            connectors_fn=lambda owner: {
                "mcp_servers": {"github": {"type": "stdio", "command": "npx", "args": ["-y", "gh"]}},
                "plugin_dirs": [self.plugin_dir],
            },
        )
        self.reports = []
        self.hub = cb.Hub({"claude": self.adapter}, on_activity=lambda s, st, d: self.reports.append(st))

    def tearDown(self):
        self.hub.close_all()
        self.tmp.cleanup()

    def logs(self):
        try:
            with open(self.log, encoding="utf-8") as f:
                lines = f.readlines()
        except FileNotFoundError:
            return []
        out = []
        for x in lines:
            # The fake CLI may be mid-write: skip anything that is not a complete JSON record.
            if not x.endswith("\n"):
                continue
            try:
                out.append(json.loads(x))
            except ValueError:
                continue
        return out

    def logged(self, pred):
        """Wait for the fake CLI to log a record matching pred (control requests are sent asynchronously)."""
        return wait_for(lambda: any(pred(e) for e in self.logs()))

    def turn(self, s, text, n=1):
        self.hub.prompt(s.id, text)
        self.assertTrue(wait_for(lambda: [f["type"] for f in s.frames].count("turn_end") >= n), s.frames)

    def test_streaming_suggestions_hooks_and_connectors(self):
        s = self.hub.open_new(self.P, owner="u1")
        att = self.hub.attach(s.id, b"PNG", "image/png", "shot.png")
        self.turn(s, "hello world")
        types = [f["type"] for f in s.frames]
        self.assertIn("thought_chunk", types)
        self.assertIn("message_chunk", types)
        self.assertIn("suggestion", types)
        self.assertEqual(s.suggestion, "Summarize changes")
        self.assertEqual(s.usage["calls"], 1)
        self.assertNotIn("cost_usd", s.usage)   # this fixture's model URL is on this computer
        self.assertEqual(s.context, {"used": 58, "size": 200000})

        # Connectors & plugin_dirs passed to CLI, MCP listed by plugins()
        init_argv = self.logs()[0]["argv"]
        self.assertIn("--plugin-dir", init_argv)
        self.assertIn(self.plugin_dir, init_argv)
        self.assertIn("--agents", init_argv)
        self.assertEqual([p["name"] for p in self.adapter.plugins("u1")], ["github"])

        # Image attachment prompt works
        self.hub.prompt(s.id, "look", attachments=[att["attachmentId"]])
        self.assertTrue(wait_for(lambda: [f["type"] for f in s.frames].count("turn_end") >= 2))
        self.assertTrue(any(e.get("has_image") for e in self.logs()))

    def test_context_is_the_last_request_not_the_session_total(self):
        """result.modelUsage adds up every request of the session; the context window holds only the last one,
        so the meter passed 100% and still grew after /compact."""
        s = self.hub.open_new(self.P, owner="u1")
        self.turn(s, "one")
        self.turn(s, "two", 2)
        self.assertEqual(s.context, {"used": 58, "size": 200000})
        self.turn(s, "subagent", 3)
        self.assertEqual(s.context, {"used": 75, "size": 200000})
        self.hub.compact(s.id)
        self.assertTrue(wait_for(lambda: [f["type"] for f in s.frames].count("turn_end") >= 4), s.frames)
        self.assertEqual(s.context, {"used": 30, "size": 200000})

    def test_no_cost_estimate_for_a_local_model(self):
        """Claude Code prices a model it doesn't know as if it were a paid one; a local model costs nothing."""
        for creds in ({"provider": "proxy", "anthropic_url": "http://127.0.0.1:8081", "auth_token": "qk-test"},
                      {"provider": "anthropic", "anthropic_url": "http://localhost:11434", "api_key": "x"}):
            self.adapter.credentials = lambda owner, c=creds: dict(c, model="qwen")
            s = self.hub.open_new(self.P, owner="u1")
            self.turn(s, "hello")
            self.assertEqual(s.usage["calls"], 1, creds)
            self.assertNotIn("cost_usd", s.usage, creds)
            self.turn(s, "runbg", 2)
            self.hub.compact(s.id)   # a result with a cost and no streamed request of its own
            self.assertTrue(wait_for(lambda: [f["type"] for f in s.frames].count("turn_end") >= 3), s.frames)
            self.assertNotIn("cost_usd", s.usage, creds)

    def test_a_paid_model_still_shows_its_cost(self):
        self.adapter.credentials = lambda owner: {"provider": "anthropic", "api_key": "sk-test", "model": "sonnet"}
        s = self.hub.open_new(self.P, owner="u1")
        self.turn(s, "hello")
        self.assertGreater(s.usage["cost_usd"], 0)

    def test_permissions_manual_edit_and_bash_install(self):
        s = self.hub.open_new(self.P, owner="u1")
        # In-project Write is auto-approved in manual mode
        self.turn(s, "edit_inside")
        self.assertIn("auto_approved", [f["type"] for f in s.frames])

        # Bash install waits for user decision
        self.hub.prompt(s.id, "bash")
        self.assertTrue(wait_for(lambda: bool(s.pending)))
        rid = next(iter(s.pending))
        self.assertEqual(s.pending[rid]["install"], "foo")
        self.assertTrue(self.hub.answer(s.id, rid, False, "u1"))
        self.assertTrue(wait_for(lambda: [f["type"] for f in s.frames].count("turn_end") >= 2))
        self.assertIn("denied", "".join(f.get("text") or "" for f in s.frames if f["type"] == "message_chunk"))

    def replies(self):
        return [e["permission_response"] for e in self.logs() if "permission_response" in e]

    def ask(self, mode):
        s = self.hub.open_new(self.P, owner="u1", prefs={"mode": mode})
        self.hub.prompt(s.id, "askme")
        self.assertTrue(wait_for(lambda: bool(s.pending)), s.frames)
        return s, next(iter(s.pending))

    def test_questions_wait_for_answers_even_with_full_access(self):
        """Allowing AskUserQuestion with its input unchanged tells Claude nobody answered, so full access
        skipped every question without showing it."""
        s, rid = self.ask("full")
        self.assertNotIn("auto_approved", [f["type"] for f in s.frames])
        self.assertEqual(self.replies(), [])
        frame = next(f for f in s.frames if f["type"] == "permission")
        self.assertEqual([q["question"] for q in frame["questions"]], ["Which color?", "Which sizes?"])
        self.assertTrue(frame["questions"][1]["multiSelect"])
        self.assertEqual(frame["questions"][0]["options"][1], {"label": "Blue", "description": "cool"})

        # a bare Allow, or an incomplete or unknown answer, is refused and the question keeps waiting
        for bad in (None, {}, {"Which color?": "Blue"}, {"Which color?": "Blue", "Which sizes?": " "},
                    {"Which color?": "Blue", "Which sizes?": 3}):
            with self.assertRaises(ValueError, msg=bad):
                self.hub.answer(s.id, rid, True, "u1", bad)
        self.assertIn(rid, s.pending)

        answers = {"Which color?": "Blue", "Which sizes?": "S, L", "Not asked": "x"}
        self.assertTrue(self.hub.answer(s.id, rid, True, "u1", answers))
        self.assertTrue(wait_for(lambda: bool(self.replies())))
        reply = self.replies()[0]
        self.assertEqual(reply["behavior"], "allow")
        self.assertEqual(reply["updatedInput"]["answers"], {"Which color?": "Blue", "Which sizes?": "S, L"})
        self.assertEqual(len(reply["updatedInput"]["questions"]), 2)

    def test_questions_can_be_skipped_and_a_mode_change_leaves_them_waiting(self):
        s, rid = self.ask("manual")
        self.hub.set_prefs(s.id, {"mode": "full"})
        self.assertIn(rid, s.pending)
        self.assertEqual(self.replies(), [])
        self.assertTrue(self.hub.answer(s.id, rid, False, "u1"))
        self.assertTrue(wait_for(lambda: bool(self.replies())))
        self.assertEqual(self.replies()[0]["behavior"], "deny")
        self.assertIn("skipped", self.replies()[0]["message"])

    def test_sandbox_preference_is_applied_and_required_policy_wins(self):
        modes = []
        launch = code_sandbox.Box.launch

        def record(box, *args, **kwargs):
            modes.append(box.settings["mode"])
            return launch(box, *args, **kwargs)

        with mock.patch.object(code_sandbox.Box, "launch", record):
            session = self.hub.open_new(self.P, owner="u1", prefs={"sandbox": False})
            self.assertEqual(modes[-1], "off")
            self.assertFalse(self.adapter.protection(session.id)["on"])
            self.hub.set_prefs(session.id, {"sandbox": True})
            self.turn(session, "hello")
            self.assertEqual(modes[-1], "on")
            self.assertTrue(self.adapter.journal.meta(session.id)["sandbox"])

            self.adapter.sandbox.settings["mode"] = "required"
            self.adapter.sandbox._have = None
            with self.assertRaises(code_sandbox.Refused):
                self.hub.open_new(self.P, owner="u1", prefs={"sandbox": False})

    def test_subagent_stream_rewind_fork_and_plan_mode(self):
        s = self.hub.open_new(self.P, owner="u1", prefs={"mode": "plan", "effort": "high", "restricted": True})
        init_argv = self.logs()[0]["argv"]
        self.assertIn("plan", init_argv)
        self.assertIn("--restricted", init_argv)
        self.assertIn("--effort", init_argv)

        self.turn(s, "subagent")
        self.assertIn("sub_chunk", [f["type"] for f in s.frames])

        self.hub.set_prefs(s.id, {"mode": "manual", "model": "opus"})
        self.assertTrue(self.logged(lambda e: e.get("control") == "set_model" and e["req"]["model"] == "opus"))
        self.assertTrue(self.logged(lambda e: e.get("control") == "set_permission_mode" and e["req"]["mode"] == "default"))

        pts = self.hub.rewind_points(s.id)
        self.assertEqual(len(pts), 1)
        self.assertEqual(pts[0]["files"], 1)

        turn_end = next(f for f in reversed(s.frames) if f["type"] == "turn_end")
        forked_sid = self.hub.fork(s.id, self.P, turn_end["branch"])
        forked = self.hub.open(forked_sid, self.P)
        self.assertEqual(forked.agent, "claude")
        self.turn(forked, "after fork")
        self.assertTrue(self.logged(lambda e: "--fork-session" in e["argv"]))

        rw = self.hub.rewind(s.id, pts[0]["pid"], files=True)
        self.assertEqual(rw["files"], ["a.py"])

    def test_temp_files_stay_in_the_session_folder(self):
        """Claude Code ignores TMPDIR and writes to /tmp/claude-<uid>, which the sandbox refuses, so no session
        could start on a Mac. CLAUDE_CODE_TMPDIR keeps it inside the session's own temp folder."""
        self.hub.open_new(self.P, owner="u1")
        start = self.logs()[0]
        self.assertTrue(start["tmp"].startswith(self.state), start)
        self.assertEqual(start["claude_tmp"], start["tmp"])

    def sandboxed_launch(self, **settings):
        """Opens a session as if a sandbox were on (the fake agent isn't wrapped); returns (argv, env)."""
        seen = {}
        start = code_claude._StreamProc.start

        def record(proc):
            seen["argv"], seen["env"] = proc.argv, proc.env
            return start(proc)

        self.adapter.sandbox = code_sandbox.Box(code_sandbox.settings({"code_sandbox": settings}), have="seatbelt")
        with mock.patch.object(code_sandbox, "wrap", lambda argv, *a, **k: list(argv)), \
                mock.patch.object(code_claude._StreamProc, "start", record):
            self.hub.open_new(self.P, owner="u1")
        return seen["argv"], seen["env"]

    def test_sandboxed_session_gets_the_note_and_temp_traps_closed(self):
        argv, env = self.sandboxed_launch()
        note = argv[argv.index("--append-system-prompt") + 1]
        self.assertIn(env["TMPDIR"], note)
        self.assertIn("dangerouslyDisableSandbox", note)
        self.assertEqual(env["TMPPREFIX"], os.path.join(env["TMPDIR"], "zsh"))
        if sys.platform == "darwin":
            self.assertTrue(env["PATH"].split(os.pathsep)[0].endswith("/shims"))
            self.assertTrue(os.access(os.path.join(env["PATH"].split(os.pathsep)[0], "mktemp"), os.X_OK))

    def test_note_follows_the_network_tier_and_is_absent_without_a_sandbox(self):
        argv, _ = self.sandboxed_launch(network="all")
        self.assertIn("network is open", argv[argv.index("--append-system-prompt") + 1])
        argv, env = self.sandboxed_launch(mode="off")
        self.assertNotIn("--append-system-prompt", argv)
        self.assertFalse(env["PATH"].split(os.pathsep)[0].endswith("/shims"))
        self.assertEqual(env["TMPPREFIX"], os.path.join(env["TMPDIR"], "zsh"))

    def test_background_tasks_are_listed_while_they_run(self):
        s = self.hub.open_new(self.P, owner="u1")
        self.assertEqual(self.hub.tasks(s.id), [])
        self.turn(s, "runbg")
        [t] = self.hub.tasks(s.id)
        self.assertEqual((t["id"], t["kind"], t["label"], t["command"]), ("b1", "shell", "Wait a minute", "sleep 60"))
        self.assertGreaterEqual(t["seconds"], 0)
        self.turn(s, "donebg", 2)
        self.assertEqual(self.hub.tasks(s.id), [])

    def test_background_tasks_end_with_the_process(self):
        s = self.hub.open_new(self.P, owner="u1")
        self.turn(s, "runbg")
        self.adapter._sess(s.id).proc.stop("idle")
        self.assertEqual(self.hub.tasks(s.id), [])

    def test_codemode_registers_claude(self):
        st = store_mod.Store(os.path.join(self.root, "db"))
        codemode.configure(
            {"code_agents": {"enabled": ["claude"], "default": "claude", "claude_command": FAKE_CLAUDE},
             "code_agents_dir": self.state, "api_models_from": "http://127.0.0.1:8081"},
            st, home=self.root,
        )
        self.addCleanup(codemode.shutdown)
        self.assertEqual(codemode.enabled_agents()[1], ["claude"])
        self.assertEqual(list(codemode.hub().agents), ["claude"])
        creds = codemode._claude_credentials("u1")
        self.assertEqual(creds["anthropic_url"], "http://127.0.0.1:8081")
        self.assertTrue(creds["auth_token"])


if __name__ == "__main__":
    unittest.main()
