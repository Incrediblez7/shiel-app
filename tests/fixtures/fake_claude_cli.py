#!/usr/bin/env python3
"""Minimal fake Claude Code CLI speaking `--input-format stream-json --output-format stream-json` for tests."""
import json
import os
import sys
import uuid


def main():
    args = sys.argv[1:]
    if args == ["--version"]:
        print("2.1.319 (Claude Code Fake)")
        return 0

    log_path = os.environ.get("FAKE_CLAUDE_LOG") or os.path.join(os.getcwd(), ".fake_claude.log")
    session_id = str(uuid.uuid4())
    for i, a in enumerate(args):
        if a in ("--session-id", "--resume") and i + 1 < len(args):
            session_id = args[i + 1]
    if "--fork-session" in args:
        session_id = "forked-" + session_id[:8]

    def log(entry):
        if log_path:
            # One write() on an O_APPEND fd, so records from concurrent CLI processes never interleave or split.
            data = (json.dumps({"argv": args, **entry}) + "\n").encode("utf-8")
            fd = os.open(log_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o644)
            try:
                os.write(fd, data)
            finally:
                os.close(fd)

    def emit(obj):
        sys.stdout.write(json.dumps(obj) + "\n")
        sys.stdout.flush()

    total = {"inputTokens": 0, "outputTokens": 0}

    def request(prompt, out, parent=None):
        """One model request's stream usage; returns the session's running modelUsage, as the CLI reports it."""
        total["inputTokens"] += prompt
        total["outputTokens"] += out
        for ev in ({"type": "message_start", "message": {"model": "test-model", "usage": {"input_tokens": prompt, "output_tokens": 0}}},
                   {"type": "message_delta", "usage": {"output_tokens": out}}):
            emit({"type": "stream_event", "event": ev, "parent_tool_use_id": parent})
        return {"test-model": {**total, "contextWindow": 200000}}

    waiting_perm = {}
    turn_n = 0

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        msg = json.loads(line)
        t = msg.get("type")
        if t == "control_request":
            rid = msg["request_id"]
            req = msg.get("request") or {}
            sub = req.get("subtype")
            log({"control": sub, "req": req, "claude_tmp": os.environ.get("CLAUDE_CODE_TMPDIR"), "tmp": os.environ.get("TMPDIR")})
            if sub == "initialize":
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": {"commands": []}}})
                emit({"type": "system", "subtype": "init", "session_id": session_id, "tools": ["Bash", "Edit", "Write", "Read", "Agent"]})
            elif sub == "set_model":
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": {"model": req.get("model")}}})
            elif sub == "set_permission_mode":
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": {"mode": req.get("mode")}}})
            elif sub == "rewind_files":
                if req.get("dry_run"):
                    emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid,
                                                                   "response": {"canRewind": True, "filesChanged": ["a.py"], "insertions": 3, "deletions": 1}}})
                else:
                    emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid,
                                                                   "response": {"filesChanged": ["a.py"]}}})
            elif sub == "interrupt":
                emit({"type": "control_response", "response": {"subtype": "success", "request_id": rid, "response": {}}})
            else:
                emit({"type": "control_response", "response": {"subtype": "error", "request_id": rid, "error": f"Unknown {sub}"}})
        elif t == "control_response":
            resp = msg.get("response") or {}
            rid = resp.get("request_id")
            info = waiting_perm.pop(rid, None)
            if info:
                log({"permission_response": resp.get("response") or {}})
                rbody = resp.get("response") or {}
                allowed = rbody.get("behavior") == "allow"
                emit({"type": "user", "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": info["tool_use_id"],
                     "content": "ok" if allowed else rbody.get("message", "Denied"), "is_error": not allowed}
                ]}, "session_id": session_id})
                emit({"type": "stream_event", "event": {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
                      "parent_tool_use_id": None, "api_message_id": f"m_after_{turn_n}"})
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "allowed" if allowed else "denied"}},
                      "parent_tool_use_id": None, "api_message_id": f"m_after_{turn_n}"})
                emit({"type": "prompt_suggestion", "suggestion": "Run the test suite next"})
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn",
                      "session_id": session_id, "num_turns": 1, "total_cost_usd": 0.0042,
                      "uuid": f"asst-{turn_n}",
                      "usage": {"input_tokens": 120, "cache_read_input_tokens": 40, "output_tokens": 15},
                      "modelUsage": {"test-model": {"inputTokens": 120, "cacheReadInputTokens": 40, "outputTokens": 15, "contextWindow": 200000}}})
        elif t == "user":
            turn_n += 1
            content = (msg.get("message") or {}).get("content") or []
            text = " ".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")
            u_uuid = f"user-{turn_n}"
            log({"user": text, "has_image": any(isinstance(b, dict) and b.get("type") == "image" for b in content)})
            emit({"type": "user", "isReplay": True, "uuid": u_uuid, "session_id": session_id,
                  "message": {"role": "user", "content": content}})
            if "edit_inside" in text:
                tid = f"tu_{turn_n}"
                inp = {"file_path": os.path.join(os.getcwd(), "hello.txt"), "content": "hi"}
                emit({"type": "assistant", "uuid": f"asst-{turn_n}", "session_id": session_id, "parent_tool_use_id": None,
                      "message": {"id": f"m_{turn_n}", "content": [{"type": "tool_use", "id": tid, "name": "Write", "input": inp}]}})
                rid = f"req_{turn_n}"
                waiting_perm[rid] = {"tool_use_id": tid}
                emit({"type": "control_request", "request_id": rid,
                      "request": {"subtype": "can_use_tool", "tool_name": "Write", "tool_use_id": tid, "input": inp}})
            elif "askme" in text:
                tid = f"tu_{turn_n}"
                inp = {"questions": [
                    {"question": "Which color?", "header": "Color", "multiSelect": False,
                     "options": [{"label": "Red", "description": "warm"}, {"label": "Blue", "description": "cool"}]},
                    {"question": "Which sizes?", "header": "Sizes", "multiSelect": True,
                     "options": [{"label": "S", "description": "small"}, {"label": "L", "description": "large"}]}]}
                emit({"type": "assistant", "uuid": f"asst-{turn_n}", "session_id": session_id, "parent_tool_use_id": None,
                      "message": {"id": f"m_{turn_n}", "content": [{"type": "tool_use", "id": tid, "name": "AskUserQuestion", "input": inp}]}})
                rid = f"req_{turn_n}"
                waiting_perm[rid] = {"tool_use_id": tid}
                emit({"type": "control_request", "request_id": rid,
                      "request": {"subtype": "can_use_tool", "tool_name": "AskUserQuestion", "tool_use_id": tid,
                                  "input": inp, "requires_user_interaction": True}})
            elif "runbg" in text:
                tid = f"tu_bg_{turn_n}"
                inp = {"command": "sleep 60", "description": "Wait a minute", "run_in_background": True}
                emit({"type": "assistant", "uuid": f"asst-{turn_n}", "session_id": session_id, "parent_tool_use_id": None,
                      "message": {"id": f"m_{turn_n}", "content": [{"type": "tool_use", "id": tid, "name": "Bash", "input": inp}]}})
                emit({"type": "system", "subtype": "background_tasks_changed",
                      "tasks": [{"task_id": "b1", "task_type": "local_bash", "description": "Wait a minute"}]})
                emit({"type": "system", "subtype": "task_started", "task_id": "b1", "tool_use_id": tid,
                      "task_type": "local_bash", "description": "Wait a minute", "is_backgrounded": True})
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn", "session_id": session_id})
            elif "donebg" in text:
                emit({"type": "system", "subtype": "background_tasks_changed", "tasks": []})
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn", "session_id": session_id})
            elif "bash" in text:
                tid = f"tu_{turn_n}"
                inp = {"command": "npm install foo", "description": "Install foo"}
                emit({"type": "assistant", "uuid": f"asst-{turn_n}", "session_id": session_id, "parent_tool_use_id": None,
                      "message": {"id": f"m_{turn_n}", "content": [{"type": "tool_use", "id": tid, "name": "Bash", "input": inp}]}})
                rid = f"req_{turn_n}"
                waiting_perm[rid] = {"tool_use_id": tid}
                emit({"type": "control_request", "request_id": rid,
                      "request": {"subtype": "can_use_tool", "tool_name": "Bash", "tool_use_id": tid, "input": inp}})
            elif text.startswith("/compact"):
                emit({"type": "system", "subtype": "compact_boundary", "session_id": session_id,
                      "compact_metadata": {"trigger": "manual", "pre_tokens": 58, "post_tokens": 30}})
                total["inputTokens"] += 20   # the summary request isn't streamed, but it is counted
                total["outputTokens"] += 5
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn",
                      "session_id": session_id, "num_turns": 1, "total_cost_usd": 0.001,
                      "uuid": f"asst-{turn_n}",
                      "usage": {"input_tokens": 20, "output_tokens": 5},
                      "modelUsage": {"test-model": {**total, "contextWindow": 200000}}})
            elif "subagent" in text:
                tid = f"tu_sa_{turn_n}"
                emit({"type": "assistant", "uuid": f"asst-{turn_n}", "session_id": session_id, "parent_tool_use_id": None,
                      "message": {"id": f"m_{turn_n}", "content": [{"type": "tool_use", "id": tid, "name": "Agent",
                                                                    "input": {"subagent_type": "scout", "description": "Find files"}}]}})
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Found 2 files"}},
                      "parent_tool_use_id": tid, "api_message_id": f"msa_{turn_n}"})
                request(70, 5)
                usage = request(900, 5, parent=tid)   # the subagent's context is its own
                emit({"type": "user", "parent_tool_use_id": None, "session_id": session_id,
                      "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tid, "content": "Found 2 files", "is_error": False}]}})
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn",
                      "session_id": session_id, "num_turns": 1, "total_cost_usd": 0.002,
                      "uuid": f"asst-{turn_n}",
                      "usage": {"input_tokens": 80, "output_tokens": 10},
                      "modelUsage": usage})
            else:
                emit({"type": "system", "subtype": "hook_started", "hook_id": "h1", "hook_name": "pre-check"})
                emit({"type": "system", "subtype": "hook_response", "hook_id": "h1", "hook_name": "pre-check", "outcome": "success", "output": "clean"})
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 0, "delta": {"type": "thinking_delta", "thinking": "Thinking..."}},
                      "parent_tool_use_id": None, "api_message_id": f"m_{turn_n}"})
                emit({"type": "stream_event", "event": {"type": "content_block_delta", "index": 1, "delta": {"type": "text_delta", "text": f"Echo: {text}"}},
                      "parent_tool_use_id": None, "api_message_id": f"m_{turn_n}"})
                usage = request(50, 8)
                emit({"type": "prompt_suggestion", "suggestion": "Summarize changes"})
                emit({"type": "result", "subtype": "success", "is_error": False, "stop_reason": "end_turn",
                      "session_id": session_id, "num_turns": 1, "total_cost_usd": 0.001,
                      "uuid": f"asst-{turn_n}",
                      "usage": {"input_tokens": 50, "output_tokens": 8},
                      "modelUsage": usage})


if __name__ == "__main__":
    sys.exit(main())
