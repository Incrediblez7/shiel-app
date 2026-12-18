"""Opt-in trace recorder for the model proxy (api_proxy.py).

Off unless the environment variable SHIEL_TRACE_DIR names a folder. When on, every model exchange on
/v1/chat/completions, /chat/completions and /v1/messages (not count_tokens) is appended as one JSON line to
`<dir>/traces-<YYYY-MM-DD>.jsonl` (local date of ts_start): local or remote model, streamed or not, errors included.
Lines are written by a background thread from a bounded queue, so recording never delays or fails a request; a full
queue or a write error drops the record. Request headers are never recorded except the user agent and the value of
`X-Shiel-Trace-Tag`; API keys and Authorization never reach a record.

Format (one object per line, version 1):

    v, id ("tr_<hex>"), ts_start / ts_end (epoch seconds), ttft_ms (first content, reasoning or tool-call byte from
    upstream; null when none and for non-streamed replies), endpoint, api ("openai" | "anthropic"), model (as the
    client asked), route {remote, provider}, client {user_agent, tag}, stream, conv ("c_" + 12 hex: sha1 of the first
    system and first user message), messages_total, messages_new, messages_reset, tools (names), tools_sha, params
    (small request fields as sent upstream), guard (Context Guard {"level", "notes"} or null), status, error,
    response {content, reasoning, tool_calls [{id, name, arguments}], finish_reason, salvaged}, usage
    {prompt_tokens, completion_tokens, cached_tokens, reasoning_tokens}.

`messages_new` keeps files small: per `conv` the recorder remembers how many messages it has written and a rolling
sha1 over them (an LRU of 512 convs). If the first N messages of a request hash to that value only `messages[N:]` is
written; otherwise (a compacted or edited history, a shorter one) all messages are written and `messages_reset` is
true. The first request of a conv is not a reset. Anthropic `system` becomes a leading {"role": "system"} message.
Inline data URIs and base64 image sources longer than 1000 characters are replaced by a short placeholder.
`arguments` is the raw string the model produced (for Anthropic, tool_use input re-serialized when not streamed).
`salvaged` is true when call_salvage rewrote text into tool calls.

Use: api_proxy.py calls `start()` once per request, the `route/guard/upstream` setters as it learns things, `feed()`
with every chunk it relays to the client, and `finish()` at the end. Every function accepts None for the trace and
swallows its own errors.
"""
import collections
import hashlib
import json
import os
import queue
import threading
import time
import uuid

ENV = "SHIEL_TRACE_DIR"
DIR = (os.environ.get(ENV) or "").strip() or None   # read once: api_proxy checks `tracing.DIR` per request
MAX_CONVS = 512
QUEUE_MAX = 2000
MAX_BODY = 16 * 2**20       # larger replies are not parsed
PARAM_KEYS = ("temperature", "top_p", "top_k", "max_tokens", "max_completion_tokens", "reasoning_effort",
              "tool_choice", "stop", "seed", "thinking", "reasoning", "presence_penalty", "frequency_penalty",
              "min_p", "repeat_penalty", "parallel_tool_calls", "chat_template_kwargs")

_Q = queue.Queue(maxsize=QUEUE_MAX)
_THREAD = None
_THREAD_LOCK = threading.Lock()
_CONVS = collections.OrderedDict()   # conv -> (messages written, rolling hash)
_CONVS_LOCK = threading.Lock()


def configure(path):
    """Turn recording on for a folder (or off with None). For tests; the proxy uses the environment."""
    global DIR
    DIR = path or None


def _sha(s):
    return hashlib.sha1(s if isinstance(s, bytes) else s.encode("utf-8", "replace")).hexdigest()


def _canon(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, default=str, separators=(",", ":"))


def _scrub(o):
    """A copy with huge inline blobs (data URIs, base64 sources) shortened."""
    if isinstance(o, str):
        return f"<{o[:30]}... {len(o)} chars>" if len(o) > 1000 and o.startswith("data:") else o
    if isinstance(o, list):
        return [_scrub(x) for x in o]
    if isinstance(o, dict):
        if o.get("type") == "base64" and isinstance(o.get("data"), str) and len(o["data"]) > 1000:
            return {**o, "data": f"<base64 {len(o['data'])} chars>"}
        return {k: _scrub(v) for k, v in o.items()}
    return o


def _messages(doc, anthropic):
    msgs = doc.get("messages")
    msgs = [m for m in msgs if isinstance(m, dict)] if isinstance(msgs, list) else []
    if anthropic and doc.get("system"):
        msgs = [{"role": "system", "content": doc["system"]}] + msgs
    return msgs


def _conv_id(msgs):
    first_sys = next((m for m in msgs if m.get("role") in ("system", "developer")), None)
    first_user = next((m for m in msgs if m.get("role") == "user"), None)
    return "c_" + _sha(_canon([first_sys, first_user]))[:12]


def _diff(conv, msgs):
    """(messages to write, reset flag) for this conv's history, updating what the recorder remembers."""
    prefix, h = [], ""
    for m in msgs:
        h = _sha(h + _sha(_canon(m)))
        prefix.append(h)
    with _CONVS_LOCK:
        seen = _CONVS.get(conv)
        n = 0
        reset = False
        if seen is not None:
            n_seen, h_seen = seen
            if 0 < n_seen <= len(prefix) and prefix[n_seen - 1] == h_seen:
                n = n_seen
            else:
                reset = True
        _CONVS[conv] = (len(msgs), prefix[-1] if prefix else "")
        _CONVS.move_to_end(conv)
        while len(_CONVS) > MAX_CONVS:
            _CONVS.popitem(last=False)
    return msgs[n:], reset


def _tool_names(doc):
    out = []
    for t in doc.get("tools") or []:
        if not isinstance(t, dict):
            continue
        fn = t.get("function") if isinstance(t.get("function"), dict) else t
        if isinstance(fn.get("name"), str):
            out.append(fn["name"])
    return out


def _params(doc):
    out = {}
    for k in PARAM_KEYS:
        if k in doc:
            v = doc[k]
            if len(_canon(v)) <= 300:
                out[k] = v
    return out


def _int(v):
    return v if isinstance(v, int) and not isinstance(v, bool) else None


class Trace:
    """One exchange being recorded. Built by start(); fed the reply as it is relayed; written by finish()."""

    def __init__(self, endpoint, doc, headers, anthropic):
        self.t0 = time.time()
        self.mono0 = time.monotonic()
        self.ttft = None
        self.anthropic = anthropic
        self.endpoint = endpoint
        self.model = doc.get("model") if isinstance(doc.get("model"), str) else None
        self.stream = doc.get("stream") is True
        self.remote, self.provider = False, None
        self.guard = None
        self.filter = None
        self.error = None
        self.status = None
        self.done = False
        self.ua = (headers.get("User-Agent") or "")[:200] if headers is not None else ""
        tag = (headers.get("X-Shiel-Trace-Tag") or "").strip()[:200] if headers is not None else ""
        self.tag = tag or None
        msgs = _messages(doc, anthropic)
        self.conv = _conv_id(msgs)
        self.total = len(msgs)
        new, self.reset = _diff(self.conv, msgs)
        self.new = _scrub(new)
        self.tools = _tool_names(doc)
        tools = doc.get("tools")
        self.tools_sha = _sha(_canon(tools))[:16] if tools else None
        self.params = _params(doc)
        self.content, self.reasoning = [], []
        self.calls = {}              # key -> {"id", "name", "arguments"} in arrival order
        self.finish_reason = None
        self.usage = {}
        self.buf = b""               # SSE: the unfinished line
        self.raw = b""               # the whole body when it is not an event stream
        self.events = 0

    # ---------------------------------------------------------------- reply parsing
    def _hit(self):
        if self.ttft is None:
            self.ttft = int((time.monotonic() - self.mono0) * 1000)

    def _text(self, kind, s):
        if s:
            (self.content if kind == "c" else self.reasoning).append(s)
            self._hit()

    def _call(self, key, id_=None, name=None, args=None):
        c = self.calls.setdefault(key, {"id": None, "name": None, "arguments": ""})
        if id_:
            c["id"] = id_
        if name:
            c["name"] = name
        if args:
            c["arguments"] += args
        self._hit()

    def _use(self, u):
        if not isinstance(u, dict):
            return
        us = self.usage
        pt = _int(u.get("prompt_tokens", u.get("input_tokens")))
        if pt is not None:
            us["prompt_tokens"] = pt
        ct = _int(u.get("completion_tokens", u.get("output_tokens")))
        if ct is not None:
            us["completion_tokens"] = ct
        d = u.get("prompt_tokens_details")
        cached = _int(d.get("cached_tokens")) if isinstance(d, dict) else None
        if cached is None:
            cached = _int(u.get("cache_read_input_tokens"))
        if cached is not None:
            us["cached_tokens"] = cached
        d = u.get("completion_tokens_details")
        rt = _int(d.get("reasoning_tokens")) if isinstance(d, dict) else None
        if rt is not None:
            us["reasoning_tokens"] = rt

    def _event(self, e):
        if not isinstance(e, dict):
            return
        t = e.get("type")
        if isinstance(e.get("error"), (dict, str)) and self.error is None:
            err = e["error"]
            self.error = str(err.get("message") if isinstance(err, dict) else err)[:500]
        if isinstance(t, str) and (t.startswith("content_block") or t.startswith("message")):
            self._anthropic_event(t, e)
            return
        if isinstance(e.get("usage"), dict):
            self._use(e["usage"])
        tm = e.get("timings")
        if isinstance(tm, dict) and "cached_tokens" not in self.usage and _int(tm.get("cache_n")) is not None:
            self.usage["cached_tokens"] = tm["cache_n"]
        for ch in e.get("choices") or []:
            if not isinstance(ch, dict):
                continue
            self._openai_choice(ch.get("delta") if isinstance(ch.get("delta"), dict) else ch.get("message"))
            if ch.get("finish_reason"):
                self.finish_reason = ch["finish_reason"]

    def _openai_choice(self, d):
        if not isinstance(d, dict):
            return
        if isinstance(d.get("content"), str):
            self._text("c", d["content"])
        r = d.get("reasoning_content") if d.get("reasoning_content") is not None else d.get("reasoning")
        if isinstance(r, str):
            self._text("r", r)
        for tc in d.get("tool_calls") or []:
            if not isinstance(tc, dict):
                continue
            fn = tc.get("function") if isinstance(tc.get("function"), dict) else {}
            args = fn.get("arguments")
            if args is not None and not isinstance(args, str):
                args = _canon(args)
            idx = tc.get("index") if isinstance(tc.get("index"), int) else ("n", len(self.calls))
            self._call(idx, tc.get("id"), fn.get("name"), args)

    def _anthropic_event(self, t, e):
        if t == "message_start" and isinstance(e.get("message"), dict):
            self._use(e["message"].get("usage"))
        elif t == "content_block_start" and isinstance(e.get("content_block"), dict):
            b = e["content_block"]
            if b.get("type") == "tool_use":
                self._call(e.get("index"), b.get("id"), b.get("name"))
        elif t == "content_block_delta" and isinstance(e.get("delta"), dict):
            d = e["delta"]
            if d.get("type") == "text_delta":
                self._text("c", d.get("text"))
            elif d.get("type") == "thinking_delta":
                self._text("r", d.get("thinking"))
            elif d.get("type") == "input_json_delta":
                self._call(e.get("index"), args=d.get("partial_json") or "")
        elif t == "message_delta":
            if isinstance(e.get("delta"), dict) and e["delta"].get("stop_reason"):
                self.finish_reason = e["delta"]["stop_reason"]
            self._use(e.get("usage"))

    def _body(self, obj):
        """A whole (non-streamed) reply."""
        if not isinstance(obj, dict):
            return
        if isinstance(obj.get("error"), (dict, str)):
            err = obj["error"]
            self.error = self.error or str(err.get("message") if isinstance(err, dict) else err)[:500]
        self._use(obj.get("usage"))
        tm = obj.get("timings")
        if isinstance(tm, dict) and "cached_tokens" not in self.usage and _int(tm.get("cache_n")) is not None:
            self.usage["cached_tokens"] = tm["cache_n"]
        if obj.get("type") == "message" or isinstance(obj.get("content"), list):   # Anthropic
            for i, b in enumerate(obj.get("content") or []):
                if not isinstance(b, dict):
                    continue
                if b.get("type") == "text":
                    self.content.append(b.get("text") or "")
                elif b.get("type") == "thinking":
                    self.reasoning.append(b.get("thinking") or "")
                elif b.get("type") == "tool_use":
                    inp = b.get("input")
                    self._call(i, b.get("id"), b.get("name"), inp if isinstance(inp, str) else _canon(inp or {}))
            if obj.get("stop_reason"):
                self.finish_reason = obj["stop_reason"]
            return
        for ch in obj.get("choices") or []:
            if isinstance(ch, dict):
                self._openai_choice(ch.get("message") if isinstance(ch.get("message"), dict) else ch.get("delta"))
                if ch.get("finish_reason"):
                    self.finish_reason = ch["finish_reason"]

    def feed(self, chunk, done=False):
        if self.done:
            return
        if chunk and len(self.raw) < MAX_BODY:
            self.raw += chunk
        if self.stream and chunk:
            self.buf += chunk
            lines = self.buf.split(b"\n")
            self.buf = lines.pop()
            for line in lines:
                self._line(line)
        if done and self.stream and self.buf:
            self._line(self.buf)
            self.buf = b""

    def _line(self, line):
        line = line.strip()
        if not line.startswith(b"data:"):
            return
        data = line[5:].strip()
        if not data or data == b"[DONE]":
            return
        try:
            e = json.loads(data)
        except ValueError:
            return
        self.events += 1
        self._event(e)

    # ---------------------------------------------------------------- record
    def record(self):
        if not self.events and self.raw:   # not an event stream (a JSON reply, or an upstream error body)
            try:
                self._body(json.loads(self.raw))
            except (ValueError, RecursionError):
                if (self.status or 0) >= 400 and not self.error:
                    self.error = self.raw[:500].decode("utf-8", "replace")
        status = self.status
        if self.error is None and isinstance(status, int) and status >= 400:
            self.error = f"HTTP {status}"
        calls = [{"id": c["id"], "name": c["name"], "arguments": c["arguments"]} for c in self.calls.values()]
        return {
            "v": 1,
            "id": "tr_" + uuid.uuid4().hex,
            "ts_start": round(self.t0, 3),
            "ts_end": round(time.time(), 3),
            "ttft_ms": self.ttft,
            "endpoint": self.endpoint,
            "api": "anthropic" if self.anthropic else "openai",
            "model": self.model,
            "route": {"remote": self.remote, "provider": self.provider},
            "client": {"user_agent": self.ua, "tag": self.tag},
            "stream": self.stream,
            "conv": self.conv,
            "messages_total": self.total,
            "messages_new": self.new,
            "messages_reset": self.reset,
            "tools": self.tools,
            "tools_sha": self.tools_sha,
            "params": self.params,
            "guard": self.guard,
            "status": status,
            "error": self.error,
            "response": {
                "content": "".join(self.content),
                "reasoning": "".join(self.reasoning) or None,
                "tool_calls": calls,
                "finish_reason": self.finish_reason,
                "salvaged": _salvaged(self.filter),
            },
            "usage": {"prompt_tokens": self.usage.get("prompt_tokens"),
                      "completion_tokens": self.usage.get("completion_tokens"),
                      "cached_tokens": self.usage.get("cached_tokens"),
                      "reasoning_tokens": self.usage.get("reasoning_tokens")},
        }


def _salvaged(f):
    """Whether a call_salvage filter (alone or chained) turned text into tool calls."""
    if f is None:
        return False
    if getattr(f, "converted", 0):
        return True
    return _salvaged(getattr(f, "a", None)) or _salvaged(getattr(f, "b", None))


# -------------------------------------------------------------------- hooks used by api_proxy.py
def start(endpoint, doc, headers, anthropic):
    """A Trace for this request, or None (recording off, or anything went wrong)."""
    if not DIR or not isinstance(doc, dict):
        return None
    try:
        return Trace(endpoint, doc, headers, anthropic)
    except Exception:  # noqa: BLE001  (never into the request path)
        return None


def route(tr, provider):
    if tr is not None:
        tr.remote, tr.provider = bool(provider), (provider or None)


def guard(tr, prepared):
    """Record what Context Guard did (a guard.proxy.Prepared); nothing when it was off."""
    try:
        if tr is not None and getattr(prepared, "level", "off") != "off":
            tr.guard = {"level": prepared.level, "notes": dict(prepared.notes or {})}
    except Exception:  # noqa: BLE001
        pass


def upstream(tr, doc, out_filter=None):
    """The request as it goes upstream (its params), and the reply filter that may rewrite the reply."""
    try:
        if tr is not None:
            if isinstance(doc, dict):
                tr.params = _params(doc)
            tr.filter = out_filter
    except Exception:  # noqa: BLE001
        pass


def error(tr, message):
    if tr is not None and tr.error is None:
        tr.error = str(message)[:500]


def feed(tr, chunk, done=False):
    if tr is not None:
        try:
            tr.feed(chunk, done)
        except Exception:  # noqa: BLE001
            pass


def finish(tr, status=None):
    """Queue the record. Called once, when the request ends."""
    if tr is None or tr.done:
        return
    try:
        tr.done = True
        tr.status = status
        rec = tr.record()
        _enqueue(rec, tr.t0)
    except Exception:  # noqa: BLE001
        pass


# -------------------------------------------------------------------- writer
def _enqueue(rec, t0):
    global _THREAD
    if _THREAD is None or not _THREAD.is_alive():
        with _THREAD_LOCK:
            if _THREAD is None or not _THREAD.is_alive():
                _THREAD = threading.Thread(target=_writer, name="shiel-trace-writer", daemon=True)
                _THREAD.start()
    try:
        _Q.put_nowait((DIR, t0, rec))
    except queue.Full:
        pass   # a trace is never worth a stalled request


def _write(folder, t0, rec):
    day = time.strftime("%Y-%m-%d", time.localtime(t0))
    os.makedirs(folder, exist_ok=True)
    line = json.dumps(rec, ensure_ascii=False, default=str) + "\n"
    with open(os.path.join(folder, f"traces-{day}.jsonl"), "a", encoding="utf-8") as f:
        f.write(line)


def _writer():
    while True:
        item = _Q.get()
        try:
            _write(*item)
        except Exception:  # noqa: BLE001  (disk full, folder gone: drop the record, keep running)
            pass
        finally:
            _Q.task_done()


def flush(timeout=5.0):
    """Wait until queued records are written (tests, shutdown)."""
    end = time.monotonic() + timeout
    while _Q.unfinished_tasks and time.monotonic() < end:
        time.sleep(0.01)
