#!/usr/bin/env python3
"""Model-name proxy in front of llama-server, for coding agents (e.g. api.example.com).

Coding agents let you pick a model by name but can't add llama-server's per-request
"lora" field. This proxy maps model names to LoRA settings, for example
  qwen4-35b-a3b              -> the model with the adapter off
  qwen4-35b-a3b-unfiltered   -> the same model with the unfiltered adapter on
and lists the extra names on GET /v1/models. A request that sets "lora" itself keeps it.
This works on the OpenAI API (/v1/chat/completions, /v1/completions). llama-server's Anthropic
API (/v1/messages) ignores per-request adapters, so names that need one are refused there.
Everything else (paths, headers, streaming) passes through untouched, except that the context guard
(shiel/guard) rewrites chat and Messages requests before they reach the model: special tokens in text
can't break out of their message, harness noise is cleaned up, long agent runs get task anchors, and an
over-full prompt is masked or summarized ("context_guard" in this file's config; see shiel/guard/__init__.py).

Response header: replies to /v1/chat/completions carry `X-Shiel-Context-Size: <tokens>` when the proxy knows
the model's context window: the window the guard budgets against (its "window" setting, else the model
server's per-slot n_ctx, probed in the background; see shiel/guard/proxy.py). It is sent even when the guard is
off for the request, and left out while the size is unknown. A value already sent by an upstream Shiel proxy
is kept. A broker reply whose SSE headers had to go out before a model was chosen (a model still loading)
has no header.

Keys: a request with llama-server's own key (admins) goes through as it is, and llama-server
checks it. A request with an account key (shiel/accounts/api_keys.py, made in the web UI's Settings) has it
swapped for llama-server's key here, and may only reach the model endpoints.
Token counts of each reply are recorded for the web UI's admin dashboard (shiel/ops/telemetry.py):
source "api" for requests that came through Cloudflare (the public API), "code" for local
ones (Qwen Code on this Mac), under the account whose key was used.

Other model servers (shiel/runtime/compat.py): for a model server that is not llama-server (vLLM, SGLang,
Ollama, LM Studio, mlx-lm...: Chat's single upstream, or a broker model with engine "external"), chat requests
are translated with compat.adapt_chat after the guard (thinking "off" becomes enable_thinking=false, llama-only
fields are dropped, a stream asks for usage). A request that turns a LoRA adapter on is refused there with 400
(such a server can't apply one per request). A 404/405 from such a server on /v1/messages becomes an Anthropic
not_found_error saying the server has no Messages API (Claude Code needs it). llama-server and Shiel's own
engines (Strata, Basalt, Radiance) get every request as before.

Tool calls written as text (shiel/runtime/call_salvage.py): for a model the broker started with Shiel's
Phi-4-mini chat template, a chat completion with tools whose reply ends in a bare
[{"name": ..., "arguments": {...}}] array (Phi often leaves out its <|tool_call|> token) gets that array
back as tool_calls, streamed or not, after the guard's own reply filter. The same filter removes a copy of
Shiel's "[Sent <time>]" note from Gemma 3 and Phi-4-mini replies.

A client that hangs up ends its reply: while a reply is relayed, a watcher (Handler._hangup_watch) closes the
model server's connection as soon as the client's socket closes, and llama-server cancels a request whose
connection closes, which also frees the broker's slot. Writing to a gone client would notice it too, but a
reply that sends nothing for minutes (a non-streamed one, or output the server holds back) never writes.

The Code agents' web search is served here too: POST /mcp is a small MCP server (shiel/code/code_web.py)
exposing Chat's web_search and fetch_url. It needs an account key or llama-server's key, is answered by the
proxy itself (nothing goes to llama-server, no tokens are counted), and account keys may use it.

Standard library only. Config: ~/.config/shiel/api-proxy.json (SHIEL_API_PROXY_CONFIG overrides)
  {"listen": "127.0.0.1", "port": 8081, "upstream": "http://127.0.0.1:8080",
   "api_key_path": "~/.config/shiel/api-key",   (optional) llama-server's key, for account keys
   "models": {
     "qwen4-35b-a3b": {"lora": [{"id": 0, "scale": 0.0}]},
     "qwen4-35b-a3b-unfiltered": {"model": "qwen4-35b-a3b", "lora": [{"id": 0, "scale": 1.0}]}}}
Adapter ids are the ones llama-server lists on GET /lora-adapters.

With the Model Broker, a model in models.json may declare several named LoRA adapters
(registry.lora_adapters). Adapter id 0 in a request then means "the Unfiltered adapter": the
proxy rewrites it to whichever adapter is active, at its configured strength. Admin picks the
active one with POST /api/runtime/models/lora {"model": id, "adapter": adapter id}; no reload.
POST /api/runtime/models/default {"model": id} points the shiel:default alias at a configured model
(persisted to models.json; loads nothing) and returns {"default": id, "ok": true}. The default also
rides on GET /api/runtime/models and on the status payload as "default".
"""
import copy
import http.client
import ipaddress
import json
import os
import secrets
import select
import socket
import ssl
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # runs with -I
from shiel.accounts import api_keys  # noqa: E402  (per-account keys)
import hostos  # noqa: E402  (config dir per OS)
from shiel.ops import telemetry  # noqa: E402  (token usage for the admin dashboard)
from shiel.code import code_web  # noqa: E402  (built-in web search MCP server for Code agents)
from shiel.guard import proxy as guard_proxy  # noqa: E402  (context guard)
from shiel.runtime import call_salvage  # noqa: E402  (Phi-4-mini: tool calls written as text)
from shiel.runtime import compat  # noqa: E402  (non-llama model servers: request translation)
from shiel.runtime import providers  # noqa: E402  (API keys for OpenAI, Anthropic... models: access rules)
from shiel.runtime import tracing  # noqa: E402  (opt-in trace recorder, SHIEL_TRACE_DIR)
from shiel.runtime import (  # noqa: E402  (multi-model broker & registry)
    BrokerError,
    LeaseTimeoutError,
    MemoryLimitError,
    ModelBroker,
    ModelNotFoundError,
    RegistryStore,
    discover_local_models,
)

CONFIG_PATH = hostos.env("API_PROXY_CONFIG") or hostos.config_path("api-proxy.json")
MAX_BODY = 64 * 1024 * 1024  # images arrive inline as base64
# Hop-by-hop headers, and ones this proxy sets itself.
SKIP_REQUEST = {"connection", "keep-alive", "proxy-connection", "transfer-encoding", "te", "trailer",
                "upgrade", "expect", "host", "content-length"}
SKIP_RESPONSE = SKIP_REQUEST | {"server", "date"}
CHAT_PATHS = ("/v1/chat/completions", "/chat/completions")
CLIENT_POLL_S = 0.5   # how often a relay checks that its client is still connected (Handler._hangup_watch)
CONTEXT_HEADER = "X-Shiel-Context-Size"   # context window in tokens, on /v1/chat/completions replies when known
MODEL_ENDPOINTS = {
    "/v1/chat/completions", "/chat/completions",
    "/v1/completions", "/completions",
    "/v1/messages", "/v1/messages/count_tokens",
    "/v1/responses",
    "/v1/embeddings",
}


def load_config(path=CONFIG_PATH):
    cfg = {"listen": "127.0.0.1", "port": 8081, "upstream": "http://127.0.0.1:8080", "models": {},
           "api_key_path": hostos.config_path("api-key")}
    if os.path.exists(path):
        with open(path) as f:
            cfg.update(json.load(f))
    return cfg


def lora_mode(path):
    """How a request on this path can carry a LoRA setting.
    llama-server's Anthropic endpoint ignores a per-request "lora" (checked against build 12977:
    scales 0, 1 and 2 give identical replies), so a name that needs an adapter is refused there
    rather than quietly answered by the base model."""
    if path == "/v1/messages":
        return "refuse"
    if path.startswith("/v1/messages/"):  # count_tokens: no reply, adapters don't matter
        return "drop"
    return "send"


def rewrite_request(body, models, mode="send"):
    """(body to send upstream, error or None): a configured name becomes its real model plus its LoRA setting."""
    if not isinstance(body, dict) or not isinstance(body.get("model"), str):
        return body, None
    name = body["model"]
    entry = models.get(name)
    if not isinstance(entry, dict):
        return body, None
    out = dict(body)
    if entry.get("model"):
        out["model"] = entry["model"]
    lora = entry.get("lora")
    if lora is not None and "lora" not in body:
        if mode == "send":
            out["lora"] = lora
        elif mode == "refuse" and any(isinstance(a, dict) and a.get("scale") for a in lora):
            return body, (f"{name} needs a LoRA adapter, which this server can't apply on the Anthropic API "
                          f"(/v1/messages). Use the OpenAI API (/v1/chat/completions) for {name}, "
                          f"or {out['model']} here.")
    return out, None


def _text(s):
    return {"type": "text", "text": s}


def _flat_text(blocks):
    """The text of a list of content blocks (a search_result's content), one per line."""
    if isinstance(blocks, str):
        return blocks
    if not isinstance(blocks, list):
        return ""
    return "\n".join(b["text"] for b in blocks if isinstance(b, dict) and isinstance(b.get("text"), str))


def _plain_block(b):
    """(replacement block or None to drop, True when it changed) for one content block."""
    t = b.get("type")
    if t == "text":
        if isinstance(b.get("text"), str):
            return b, False
        return {**b, "text": ""}, True
    if t in ("thinking", "tool_use", "tool_result"):
        return b, False
    if t == "image":
        src = b.get("source")
        if isinstance(src, dict) and src.get("type") == "base64":
            return b, False
        return _text("[Image omitted: only inline (base64) images are supported]"), True
    if t == "tool_reference":
        return _text(f"Tool loaded: {b.get('tool_name') or b.get('name') or '?'}"), True
    if t == "document":
        src = b.get("source") if isinstance(b.get("source"), dict) else {}
        title = b.get("title") if isinstance(b.get("title"), str) and b.get("title") else ""
        if src.get("type") == "text" and isinstance(src.get("data"), str):
            return _text(f"{title}\n{src['data']}" if title else src["data"]), True
        media = src.get("media_type") if isinstance(src.get("media_type"), str) else "application/pdf"
        kind = "PDF" if media == "application/pdf" else media
        return _text(f"[{kind} document omitted: this model can't read {kind} attachments. "
                     "Read it with the pages parameter or extract its text.]"), True
    if t == "search_result":
        parts = [p for p in (b.get("title"), b.get("source"), _flat_text(b.get("content"))) if isinstance(p, str) and p]
        return _text("\n".join(parts)), True
    return None, True


def sanitize_anthropic(doc):
    """Anthropic API: rewrites a /v1/messages body, in place, into what llama-server's chat templates take.
    They know only text and media parts: llama-server drops other block types without a word (a tool result
    the model then sees empty, or a whole message gone, which can leave a tool_use last: 400) and a few it
    fails on (`tool_reference`, `text` without text, a URL or file image: 400/500). So, in messages[].content
    and inside tool_result content: tool_reference, document and search_result become text; an image that
    isn't base64 becomes a note; server-side blocks (server_tool_use, *_tool_result, mcp_*, redacted_thinking,
    container_upload, ...) and any unknown type are dropped; text without a string gets "". A message or tool
    result this empties gets a placeholder (a system message is removed instead). The Qwen4 template takes
    reasoning effort low, high, xhigh or off only, so output_config.effort medium becomes high, max becomes
    xhigh and anything else is deleted. Returns how many things changed."""
    n = 0

    def clean(blocks, placeholder):
        nonlocal n
        out = []
        for b in blocks:
            if not isinstance(b, dict):
                n += 1
                continue
            nb, changed = _plain_block(b)
            n += changed
            if nb is None:
                continue
            if nb.get("type") == "tool_result" and isinstance(nb.get("content"), list) and nb["content"]:
                clean(nb["content"], True)
            out.append(nb)
        if not out and blocks and placeholder:
            out = [_text("(omitted)")]
        blocks[:] = out

    if not isinstance(doc, dict):
        return 0
    msgs = doc.get("messages")
    if isinstance(msgs, list):
        for m in list(msgs):
            if not (isinstance(m, dict) and isinstance(m.get("content"), list) and m["content"]):
                continue
            clean(m["content"], m.get("role") != "system")
            if not m["content"]:
                msgs.remove(m)
    oc = doc.get("output_config")
    if isinstance(oc, dict) and "effort" in oc:
        eff = oc["effort"]
        new = {"medium": "high", "max": "xhigh"}.get(eff, eff if eff in ("low", "high", "xhigh", "off") else None)
        if new != eff:
            n += 1
            if new is None:
                del oc["effort"]
                if not oc:
                    del doc["output_config"]
            else:
                oc["effort"] = new
    return n


def caller_key(headers):
    """The key a request carries: a bearer token, or x-api-key (Anthropic API)."""
    auth = headers.get("Authorization") or ""
    if auth[:7].lower() == "bearer ":
        return auth[7:].strip()
    return (headers.get("x-api-key") or "").strip() or None


def read_master_key(path):
    with open(os.path.expanduser(path)) as f:
        return f.readline().strip()


def add_aliases(listing, models):
    """Adds the configured names to llama-server's /v1/models reply ("data" for OpenAI clients,
    "models" for llama-server's own), each a copy of the model it stands for."""
    if not isinstance(listing, dict):
        return listing
    for key, name_field in (("data", "id"), ("models", "name")):
        items = listing.get(key)
        if not isinstance(items, list):
            continue
        known = {i.get(name_field) for i in items if isinstance(i, dict)}
        for name, entry in models.items():
            target = (entry or {}).get("model")
            base = next((i for i in items if isinstance(i, dict) and i.get(name_field) == target), None)
            if name in known or base is None:
                continue
            alias = copy.deepcopy(base)
            alias[name_field] = name
            if key == "models":
                alias["model"] = name
            items.append(alias)
    return listing


def _stat_sig(path):
    if not path:
        return None
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _try_read_master_key(cfg):
    key_path = (cfg or {}).get("api_key_path")
    if not key_path:
        return None
    try:
        val = read_master_key(key_path)
        return val or None
    except OSError:
        return None


def _constant_time_eq(a, b):
    if not isinstance(a, str) or not isinstance(b, str) or not a or not b:
        return False
    return secrets.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


def _is_loopback_addr(addr):
    if not addr:
        return False
    try:
        ip = ipaddress.ip_address(str(addr).split("%", 1)[0])
        mapped = getattr(ip, "ipv4_mapped", None)
        if mapped is not None:
            ip = mapped
        return ip.is_loopback
    except ValueError:
        return str(addr).strip().lower() in ("127.0.0.1", "::1", "localhost")


def _validate_loopback_url(url):
    """Validate that `url` is an http://127.0.0.1, http://localhost, or http://[::1] URL."""
    if not isinstance(url, str) or not url.strip():
        return None
    try:
        parsed = urllib.parse.urlsplit(url.strip())
        port = parsed.port
    except ValueError:
        return None
    if parsed.scheme.lower() != "http":
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    host = (parsed.hostname or "").strip().lower()
    if host not in ("127.0.0.1", "localhost", "::1"):
        return None
    if port is not None and not (1 <= port <= 65535):
        return None
    return parsed


def _open_http_connection(url, timeout=10):
    up = urllib.parse.urlsplit(url)
    if up.scheme.lower() == "https":
        conn = http.client.HTTPSConnection(up.hostname, up.port or 443, timeout=timeout)
    else:
        conn = http.client.HTTPConnection(up.hostname, up.port or 80, timeout=timeout)
    base_path = up.path.rstrip("/") if up.path and up.path != "/" else ""
    return conn, base_path


_ADMINS = {"stamp": None, "emails": frozenset()}
_ADMINS_LOCK = threading.Lock()
PROVIDER_HEADERS = ("content-type", "accept", "anthropic-version", "anthropic-beta")   # all that reaches a provider


def account_is_admin(email):
    """Whether an account key's owner is listed in webui.json's "admins". The proxy can't see the role
    database of built-in sign-in, so an admin who has only a role there counts as a plain account."""
    path = hostos.config_path("webui.json")
    with _ADMINS_LOCK:
        stamp = _stat_sig(path)
        if stamp != _ADMINS["stamp"]:
            try:
                with open(path, encoding="utf-8") as f:
                    raw = (json.load(f) or {}).get("admins")
            except (OSError, ValueError, AttributeError):
                raw = None
            _ADMINS.update(stamp=stamp, emails=frozenset(a.strip().lower() for a in raw or [] if isinstance(a, str)))
        return str(email or "").strip().lower() in _ADMINS["emails"]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "shiel-api-proxy"
    sys_version = ""
    _trace = None    # tracing.Trace of the request being served (SHIEL_TRACE_DIR), else None
    _status = None   # status line last sent, for the trace

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), fmt % args))

    def handle(self):
        try:
            super().handle()
        except (ConnectionResetError, BrokenPipeError):
            pass  # the client (cloudflared) dropped an idle keep-alive connection

    def do_GET(self):
        self._trace = None
        self._status = None
        try:
            self._proxy()
        finally:
            if self._trace is not None:
                tracing.finish(self._trace, self._status)

    def send_response(self, code, message=None):
        self._status = code
        super().send_response(code, message)

    do_HEAD = do_POST = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = do_GET

    def _error(self, status, message, anthropic=False, kind="invalid_request_error"):
        err = ({"type": "error", "error": {"type": kind, "message": message}} if anthropic
               else {"error": {"message": message, "code": status}})
        data = json.dumps(err).encode()
        tracing.error(self._trace, message)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _json_response(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        if status >= 400 and self._trace is not None:
            e = obj.get("error") if isinstance(obj, dict) else None
            tracing.error(self._trace, e.get("message") if isinstance(e, dict) else e)
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _engine_adapt(self, path, doc, endpoint, api_key):
        """(doc to send, error message or None) for the model server at endpoint (compat.py): unchanged
        unless it is an "openai" server; then a chat request is translated, and one that needs a LoRA
        adapter is refused."""
        if not isinstance(doc, dict) or not (path in CHAT_PATHS or path.startswith("/v1/messages")):
            return doc, None
        if compat.CACHE.get(endpoint, api_key)["kind"] != "openai":
            return doc, None
        if compat.wants_lora(doc):
            return doc, compat.LORA_UNSUPPORTED.format(model=doc.get("model") or "this model")
        return (compat.adapt_chat(doc), None) if path in CHAT_PATHS else (doc, None)

    def _provider_hidden(self, spec):
        """True when this request's account may not use a provider model: an account key (not the master key,
        not an admin listed in webui.json) and a provider whose access is "admins"."""
        if not getattr(spec, "provider", "") or not self._account or account_is_admin(self._account):
            return False
        return providers.default().access(spec.provider) != "everyone"

    @staticmethod
    def _messages_missing(path, endpoint, status):
        """True when an "openai" server answered /v1/messages with 404/405: it has no Messages API."""
        return (path.startswith("/v1/messages") and status in (404, 405)
                and compat.CACHE.peek(endpoint)["kind"] == "openai")

    def _maybe_reload(self):
        srv = self.server
        cfg_path = getattr(srv, "_cfg_path", None)
        if cfg_path:
            sig = _stat_sig(cfg_path)
            if sig != getattr(srv, "_cfg_sig", None):
                lock = getattr(srv, "_cfg_lock", None)
                if lock is not None:
                    lock.acquire()
                try:
                    sig = _stat_sig(cfg_path)
                    if sig != getattr(srv, "_cfg_sig", None):
                        try:
                            srv.cfg = load_config(cfg_path)
                            srv._cfg_sig = sig
                        except (OSError, ValueError):
                            pass
                finally:
                    if lock is not None:
                        lock.release()
        broker = getattr(srv, "broker", None)
        if broker is not None:
            try:
                broker.registry.reload()
            except Exception:
                pass

    def _proxy(self):
        self._maybe_reload()
        cfg = self.server.cfg
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return self._error(400, "Bad Content-Length.")
        if length < 0 or length > MAX_BODY:
            return self._error(413, "Request too large.")
        body = self.rfile.read(length) if length else b""
        path = urllib.parse.urlsplit(self.path).path
        anthropic = path.startswith("/v1/messages")
        self._meter = None
        self._account = None
        self._ctx_size = 0    # X-Shiel-Context-Size for this reply (chat completions only), 0 = unknown
        keys = getattr(self.server, "keys", None)
        key = caller_key(self.headers)
        master = _try_read_master_key(cfg)
        broker = getattr(self.server, "broker", None)

        if path == "/api/runtime" or path.startswith("/api/runtime/"):
            return self._handle_runtime(path, body, key, keys, master, cfg, broker)

        if path.rstrip("/") == code_web.PATH:
            return self._handle_mcp(body, key, keys, master)

        if keys and key and key.startswith(api_keys.PREFIX):
            self._account = keys.lookup(key)
            if not self._account:
                return self._error(401, "This API key isn't valid any more. Copy the current one from "
                                        "Settings → Coding agents.", anthropic=anthropic, kind="authentication_error")
            if not api_keys.account_route(self.command, path):
                return self._error(403, "This API key can only reach the model endpoints.",
                                   anthropic=anthropic, kind="permission_error")
            if master is None and broker is None:
                return self._error(502, "The model server's key is missing on the host.", anthropic=anthropic)

        if self.command == "POST" and getattr(self.server, "tele", None) and path.startswith("/v1/"):
            self._meter = {"t0": time.time(), "model": None, "path": path, "tokens": None}

        doc = None
        if body and self.command == "POST":
            try:
                doc = json.loads(body)
            except (ValueError, RecursionError):
                doc = None
            if doc is None and guard_proxy.fmt_for(path) and getattr(self.server, "guard", None) is not None:
                # The context guard can't check what it can't parse: don't pass it on unchecked.
                return self._error(400, "Request body must be a JSON object.", anthropic=anthropic)
            if self._meter and isinstance(doc, dict) and isinstance(doc.get("model"), str):
                self._meter["model"] = doc["model"][:100]
            if anthropic and sanitize_anthropic(doc):
                body = json.dumps(doc, ensure_ascii=False).encode()
            if tracing.DIR and self.command == "POST" and (path in CHAT_PATHS or path == "/v1/messages"):
                self._trace = tracing.start(path, doc, self.headers, anthropic)

        if broker is not None:
            return self._proxy_with_broker(path, body, doc, cfg, key, master, broker, anthropic)

        ofilter = None
        if body and self.command == "POST":
            new, err = rewrite_request(doc, cfg["models"], lora_mode(path))
            if err:
                return self._error(400, err, anthropic=anthropic)
            ghost = getattr(self.server, "guard", None)
            if ghost is not None and isinstance(new, dict):
                gp = ghost.prepare(path, new, self.headers, cfg, cfg["upstream"],
                                   master if self._account else (key or master))
                if gp.error:
                    return self._json_response(*gp.error)
                new, ofilter = gp.doc, gp.filter
                tracing.guard(self._trace, gp)
            new, err = self._engine_adapt(path, new, cfg["upstream"], master if self._account else (key or master))
            if err:
                return self._error(400, err, anthropic=anthropic)
            if new is not doc:
                body = json.dumps(new, ensure_ascii=False).encode()
            tracing.upstream(self._trace, new, ofilter)
            if ghost is not None:
                self._ctx_size = ghost.context_size(path, cfg, cfg["upstream"], master if self._account else (key or master))

        headers = {k: v for k, v in self.headers.items() if k.lower() not in SKIP_REQUEST}
        if self._account:
            headers = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "x-api-key")}
            headers["Authorization"] = f"Bearer {master}"
        if ofilter is not None:
            headers = {k: v for k, v in headers.items() if k.lower() != "x-shiel-guard"}
            headers["X-Shiel-Guard"] = "off"   # already guarded: a second Shiel proxy upstream leaves it
        if body or self.command in ("POST", "PUT", "PATCH"):
            headers["Content-Length"] = str(len(body))
        self._forward_http(cfg["upstream"], self.path, path, body, headers, ofilter=ofilter)

    def _handle_mcp(self, body, key, keys, master):
        """POST /mcp: the web search MCP server. An account key or the master key; nothing is forwarded."""
        ok = bool(key) and (_constant_time_eq(key, master) or bool(keys and key.startswith(api_keys.PREFIX)
                                                                   and keys.lookup(key)))
        if not ok:
            data = json.dumps({"error": {"message": "A valid API key is required.", "code": 401}}).encode()
            self.send_response(401)
            self.send_header("WWW-Authenticate", 'Bearer realm="shiel"')
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
            return
        if len(body) > 1 << 20:
            return self._error(413, "Request too large.")
        status, reply, extra = code_web.handle(body, self.command)
        data = json.dumps(reply, ensure_ascii=False).encode("utf-8") if reply is not None else b""
        self.send_response(status)
        for k, v in extra.items():
            self.send_header(k, v)
        if data:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if data and self.command != "HEAD":
            self.wfile.write(data)

    def _hangup_watch(self, conn):
        """Watch this request's client while conn (the model server's connection) is in use; when the client
        hangs up, shut conn down so the model stops generating (llama-server cancels a request whose connection
        closes). The relay only notices a gone client when it writes to it, and a reply that sends nothing for a
        while (a non-streamed one, or output the model server holds back) would otherwise run to the end of its
        context and keep the broker's slot. Peeks only: the client's bytes are never consumed. Returns stop(),
        which ends the watch and says whether it fired."""
        sock = self.connection
        if not isinstance(sock, socket.socket) or isinstance(sock, ssl.SSLSocket):
            return lambda: False   # peeking needs the plain socket
        done, fired = threading.Event(), threading.Event()

        def watch():
            while not done.is_set():
                try:
                    readable = select.select([sock], [], [], CLIENT_POLL_S)[0]
                    gone = bool(readable) and sock.recv(1, socket.MSG_PEEK) == b""
                except ConnectionError:
                    readable, gone = True, True   # reset: we wrote to it after it closed
                except (OSError, ValueError):
                    return   # can't tell: leave the reply alone
                if done.is_set():
                    return
                if gone:
                    fired.set()
                    try:
                        conn.sock.shutdown(socket.SHUT_RDWR)
                    except (OSError, AttributeError):
                        pass
                    return
                if readable:          # the client sent more (a pipelined request): don't spin on it
                    done.wait(CLIENT_POLL_S)

        threading.Thread(target=watch, name="client-hangup", daemon=True).start()

        def stop():
            done.set()
            return fired.is_set()
        return stop

    def _forward_http(self, endpoint_url, req_path, clean_path, body, headers, ofilter=None):
        conn, base_path = _open_http_connection(endpoint_url, timeout=10)
        target_path = (base_path + req_path) if base_path else req_path
        stop_watch = lambda: False  # noqa: E731
        try:
            conn.connect()
            conn.sock.settimeout(None)  # replies can take minutes; the client hanging up ends them (_hangup_watch)
            conn.request(self.command, target_path, body=body or None, headers=headers)
            stop_watch = self._hangup_watch(conn)
            resp = conn.getresponse()
        except OSError as e:
            gone = stop_watch()
            conn.close()
            if gone:
                self.close_connection = True
                return
            return self._error(502, f"The model server isn't answering ({e.__class__.__name__}).")
        try:
            if self._messages_missing(clean_path, endpoint_url, resp.status):
                resp.read()
                return self._json_response(*compat.anthropic_error(compat.MESSAGES_UNSUPPORTED))
            if self.command == "GET" and clean_path == "/v1/models" and resp.status == 200:
                data = resp.read()
                try:
                    data = json.dumps(add_aliases(json.loads(data), self.server.cfg["models"])).encode()
                except ValueError:
                    pass
                self._start(resp, length=len(data))
                self.wfile.write(data)
            else:
                self._relay(resp, ofilter)
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True  # closing upstream below makes llama-server stop the reply
        except (http.client.HTTPException, OSError, ValueError):
            if not stop_watch():
                raise
            self.close_connection = True  # the client left and _hangup_watch cut the reply short
        finally:
            stop_watch()
            conn.close()
            self._record_usage()

    def _proxy_with_broker(self, path, body, doc, cfg, key, master, broker, anthropic):
        if self.command in ("GET", "HEAD") and path in ("/health", "/v1/health"):
            return self._json_response(200, {"status": "ok"})

        if self.command in ("GET", "HEAD") and path == "/v1/models":
            if master is not None and not self._account and not _constant_time_eq(key, master):
                return self._error(401, "Invalid API Key.", anthropic=anthropic, kind="authentication_error")
            return self._handle_v1_models(broker, cfg, master)

        if self.command == "POST" and path in MODEL_ENDPOINTS:
            if master is not None and not self._account and not _constant_time_eq(key, master):
                return self._error(401, "Invalid API Key.", anthropic=anthropic, kind="authentication_error")
            if not isinstance(doc, dict):
                return self._error(400, "Request body must be a JSON object.", anthropic=anthropic)
            return self._handle_broker_model_post(path, doc, cfg, master, broker, anthropic)

        # Other endpoints (e.g. /slots, /props, /metrics) route to a loaded worker or fallback upstream.
        endpoint = cfg["upstream"]
        try:
            st = broker.status()
            loaded_ep = next(
                (m.get("endpoint_url") for m in st.get("models", [])
                 if m.get("state") == "loaded" and m.get("endpoint_url")),
                None,
            )
            if loaded_ep:
                endpoint = loaded_ep
        except Exception:
            pass

        headers = {k: v for k, v in self.headers.items() if k.lower() not in SKIP_REQUEST}
        if self._account and master:
            headers = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "x-api-key")}
            headers["Authorization"] = f"Bearer {master}"
        if body or self.command in ("POST", "PUT", "PATCH"):
            headers["Content-Length"] = str(len(body))
        self._forward_http(endpoint, self.path, path, body, headers)

    def _handle_v1_models(self, broker, cfg, master):
        st = broker.status()
        status_map = {m["model_id"]: m.get("state", "unloaded") for m in st.get("models", []) if m.get("model_id")}
        listing = broker.registry.openai_models_list(status_map=status_map)
        data_items = listing.get("data")
        if not isinstance(data_items, list):
            data_items = []
            listing["data"] = data_items
        seen_ids = {item.get("id") for item in data_items if isinstance(item, dict) and item.get("id")}

        # Merge live upstream /v1/models entries from currently loaded workers.
        seen_eps = set()
        for m in st.get("models", []):
            ep = m.get("endpoint_url")
            if m.get("state") != "loaded" or not ep or ep in seen_eps:
                continue
            seen_eps.add(ep)
            spec = broker.registry.get_model(m.get("model_id"))
            if spec is not None and spec.provider:
                continue   # a provider's own model list is not Shiel's: the admin chose which of its models to offer
            ep_key = (spec.api_key if spec and spec.api_key else master)
            try:
                conn, base_path = _open_http_connection(ep, timeout=2)
                try:
                    hdrs = {}
                    if ep_key:
                        hdrs["Authorization"] = f"Bearer {ep_key}"
                    conn.request("GET", f"{base_path}/v1/models", headers=hdrs)
                    resp = conn.getresponse()
                    raw = resp.read()
                    if resp.status == 200:
                        up_doc = json.loads(raw)
                        if isinstance(up_doc, dict):
                            for item in up_doc.get("data") or []:
                                if isinstance(item, dict) and item.get("id") and item["id"] not in seen_ids:
                                    seen_ids.add(item["id"])
                                    data_items.append(item)
                            if isinstance(up_doc.get("models"), list):
                                native = listing.setdefault("models", [])
                                known_native = {n.get("name") for n in native if isinstance(n, dict)}
                                for item in up_doc["models"]:
                                    if isinstance(item, dict) and item.get("name") and item["name"] not in known_native:
                                        known_native.add(item["name"])
                                        native.append(item)
                finally:
                    conn.close()
            except (OSError, ValueError):
                continue

        add_aliases(listing, cfg.get("models") or {})
        if self._account:   # an account sees only the provider models it may use
            listing["data"] = [it for it in listing["data"] if not (
                isinstance(it, dict) and isinstance(it.get("shiel"), dict) and it["shiel"].get("provider")
                and self._provider_hidden(broker.registry.get_model(it.get("id")) or broker.registry.resolve(it.get("id"))[0]))]
        return self._json_response(200, listing)

    def _write_sse_error_and_close(self, message, code=503, anthropic=False):
        tracing.error(self._trace, message)
        if anthropic:   # Anthropic's own stream error event, so clients like Claude Code read the message
            kind = "invalid_request_error" if code in (400, 413) else "overloaded_error" if code == 503 else "api_error"
            payload = ("event: error\ndata: " + json.dumps({"type": "error", "error": {"type": kind, "message": message}},
                                                           ensure_ascii=False) + "\n\n").encode("utf-8")
        else:
            payload = ("data: " + json.dumps({"error": {"message": message, "code": code}}, ensure_ascii=False)
                       + "\n\n").encode("utf-8")
        try:
            self.wfile.write(b"%x\r\n%s\r\n" % (len(payload), payload))
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, OSError):
            self.close_connection = True

    def _handle_broker_model_post(self, path, doc, cfg, master, broker, anthropic):
        mode = lora_mode(path)
        new_doc, err = rewrite_request(doc, cfg.get("models") or {}, mode)
        if err:
            return self._error(400, err, anthropic=anthropic)

        requested_model = new_doc.get("model") if isinstance(new_doc.get("model"), str) else ""
        spec_pre, lora_pre, resolved_pre = broker.registry.resolve(requested_model)
        if spec_pre is not None and self._provider_hidden(spec_pre):
            return self._error(403, "This model is for admins only.", anthropic=anthropic, kind="permission_error")
        if mode == "refuse" and "lora" not in new_doc and lora_pre:
            if any(isinstance(a, dict) and a.get("scale") for a in lora_pre):
                return self._error(
                    400,
                    (f"{requested_model} needs a LoRA adapter, which this server can't apply on the Anthropic API "
                     f"(/v1/messages). Use the OpenAI API (/v1/chat/completions) for {requested_model}, "
                     f"or {resolved_pre} here."),
                    anthropic=anthropic,
                )

        # Single-upstream fallback when main() runs without models.json.
        preserve_client_model = False
        turn_target = requested_model
        if (
            getattr(self.server, "_single_upstream_fallback", False)
            and not os.path.exists(broker.registry.config_path)
            and spec_pre is None
        ):
            fallback_id = broker.registry.default_model_id()
            if fallback_id:
                turn_target = fallback_id
                preserve_client_model = True
            else:
                ofilter = None
                ghost = getattr(self.server, "guard", None)
                if ghost is not None:
                    gp = ghost.prepare(path, new_doc, self.headers, cfg, cfg["upstream"], master)
                    if gp.error:
                        return self._json_response(*gp.error)
                    new_doc, ofilter = gp.doc, gp.filter
                    tracing.guard(self._trace, gp)
                    self._ctx_size = ghost.context_size(path, cfg, cfg["upstream"], master)
                new_doc, err = self._engine_adapt(path, new_doc, cfg["upstream"], master)
                if err:
                    return self._error(400, err, anthropic=anthropic)
                tracing.upstream(self._trace, new_doc, ofilter)
                fwd_body = json.dumps(new_doc, ensure_ascii=False).encode("utf-8")
                headers = {k: v for k, v in self.headers.items() if k.lower() not in SKIP_REQUEST}
                if ofilter is not None:
                    headers = {k: v for k, v in headers.items() if k.lower() != "x-shiel-guard"}
                    headers["X-Shiel-Guard"] = "off"
                if self._account and master:
                    headers = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "x-api-key")}
                    headers["Authorization"] = f"Bearer {master}"
                headers["Content-Length"] = str(len(fwd_body))
                return self._forward_http(cfg["upstream"], self.path, path, fwd_body, headers, ofilter=ofilter)

        chat_key = (
            self.headers.get("X-Shiel-Chat-Id")
            or self.headers.get("X-Shiel-Session-Id")
            or ""
        ).strip() or None
        # One chat reply's requests share a job id, so the reply keeps its model between tool rounds.
        job_id = (self.headers.get("X-Shiel-Job-Id") or "").strip()[:128] or None

        policy = broker.registry.policy()
        turn_timeout_s = float(cfg.get("acquire_timeout_s") or policy.get("acquire_timeout_s") or 300.0)
        keepalive_s = max(0.01, float(policy.get("keepalive_s", 5.0) or 5.0))
        is_stream = bool(new_doc.get("stream"))

        lease = None
        sse_started = False
        cancel_event = threading.Event()

        try:
            if is_stream:
                sse_lock = threading.Lock()
                last_ka = [time.monotonic()]
                last_msg = [f"Loading {requested_model or turn_target}"]
                done_event = threading.Event()
                box = {"lease": None, "exc": None}

                def _emit_keepalive(msg, *, force=False):
                    nonlocal sse_started
                    with sse_lock:
                        if cancel_event.is_set() or done_event.is_set():
                            return
                        now_t = time.monotonic()
                        if sse_started and not force and (now_t - last_ka[0]) < (keepalive_s * 0.8):
                            return
                        if force:
                            last_msg[0] = msg
                        try:
                            if not sse_started:
                                self.send_response(200)
                                self.send_header("Content-Type", "text/event-stream")
                                self.send_header("Cache-Control", "no-cache")
                                self.send_header("Transfer-Encoding", "chunked")
                                self.end_headers()
                                sse_started = True
                            payload = f": {msg}\n\n".encode("utf-8")
                            self.wfile.write(b"%x\r\n%s\r\n" % (len(payload), payload))
                            self.wfile.flush()
                            last_ka[0] = now_t
                        except (BrokenPipeError, ConnectionResetError, OSError):
                            cancel_event.set()
                            self.close_connection = True

                def _acquire_worker():
                    try:
                        box["lease"] = broker.acquire_turn(
                            turn_target,
                            timeout_s=turn_timeout_s,
                            on_wait=lambda m: _emit_keepalive(m, force=True),
                            chat_key=chat_key,
                            cancel_event=cancel_event,
                            job_id=job_id,
                        )
                    except Exception as exc:
                        box["exc"] = exc
                    finally:
                        done_event.set()

                acq_thread = threading.Thread(target=_acquire_worker, name="shiel-turn-acquire", daemon=True)
                acq_thread.start()
                while not done_event.wait(timeout=keepalive_s):
                    _emit_keepalive(last_msg[0])
                acq_thread.join()

                lease = box["lease"]
                if box["exc"] is not None:
                    raise box["exc"]
                if cancel_event.is_set():
                    return
            else:
                lease = broker.acquire_turn(
                    turn_target,
                    timeout_s=turn_timeout_s,
                    chat_key=chat_key,
                    job_id=job_id,
                )
        except ModelNotFoundError as exc:
            if sse_started:
                self._write_sse_error_and_close(str(exc), 404)
                return
            return self._error(404, str(exc), anthropic=anthropic)
        except (LeaseTimeoutError, MemoryLimitError, BrokerError) as exc:
            if sse_started:
                self._write_sse_error_and_close(str(exc), 503)
                return
            return self._error(503, str(exc), anthropic=anthropic, kind="overloaded_error" if anthropic else "server_error")

        try:
            endpoint = lease.endpoint_url or cfg["upstream"]
            engine = str(getattr(lease.spec, "engine", "") or "")
            remote = str(getattr(lease.spec, "provider", "") or "")   # a model at a provider: its key is added below
            tracing.route(self._trace, remote)
            if not remote:
                compat.CACHE.note(endpoint, engine)   # llama / Strata / Basalt / Radiance: sent as they are
            fwd_doc = dict(new_doc)
            if not preserve_client_model and lease.resolved_model:
                fwd_doc["model"] = (getattr(lease.spec, "served_model", "") if remote else "") or lease.resolved_model
            if mode == "send" and not remote and "lora" not in doc and "lora" not in fwd_doc:
                if lease.lora is not None:
                    fwd_doc["lora"] = lease.lora
                elif isinstance(getattr(lease.spec, "lora", None), dict) and lease.spec.lora.get("default_lora") is not None:
                    fwd_doc["lora"] = lease.spec.lora["default_lora"]
            if mode == "send" and not remote and "lora" in fwd_doc and callable(getattr(broker, "route_lora", None)):
                # Adapter id 0 means "the Unfiltered adapter": point it at the one picked in Admin.
                fwd_doc["lora"] = broker.route_lora(lease, fwd_doc["lora"])
            # The guard sees the request as it will be sent (resolved model, LoRA), so a summary it asks
            # for reuses this request's cached prefix.
            ofilter = None
            ghost = None if remote else getattr(self.server, "guard", None)   # tuned for small local models
            if remote and path in CHAT_PATHS:
                self._ctx_size = int(getattr(lease.spec, "ctx", 0) or 0)
            if ghost is not None:
                self._ctx_size = ghost.context_size(path, cfg, lease.endpoint_url or cfg["upstream"],
                                                    lease.api_key or master)

                def _guard_keepalive(msg):
                    # A summary can take a minute: keep a streaming client's connection alive meanwhile.
                    nonlocal sse_started
                    if not is_stream or cancel_event.is_set():
                        return
                    try:
                        if not sse_started:
                            self.send_response(200)
                            self.send_header("Content-Type", "text/event-stream")
                            self.send_header("Cache-Control", "no-cache")
                            if self._ctx_size:
                                self.send_header(CONTEXT_HEADER, str(self._ctx_size))
                            self.send_header("Transfer-Encoding", "chunked")
                            self.end_headers()
                            sse_started = True
                        payload = f": {msg}\n\n".encode("utf-8")
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(payload), payload))
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError, OSError):
                        cancel_event.set()
                        self.close_connection = True

                gp = ghost.prepare(path, fwd_doc, self.headers, cfg, lease.endpoint_url or cfg["upstream"],
                                   lease.api_key or master, _guard_keepalive)
                if cancel_event.is_set():
                    return
                if gp.error:
                    status, err_body = gp.error
                    if sse_started:
                        self._write_sse_error_and_close(err_body["error"]["message"] if anthropic
                                                        else err_body["error"].get("message", ""), status, anthropic)
                        return
                    return self._json_response(status, err_body)
                fwd_doc, ofilter = gp.doc, gp.filter
                tracing.guard(self._trace, gp)
            if remote:
                if path.startswith("/v1/messages") and remote != "anthropic":
                    if sse_started:
                        self._write_sse_error_and_close(compat.MESSAGES_UNSUPPORTED, 404, anthropic)
                        return
                    return self._json_response(*compat.anthropic_error(compat.MESSAGES_UNSUPPORTED))
                if path in CHAT_PATHS:
                    fwd_doc = compat.adapt_remote(fwd_doc, remote)
            elif engine == "external":
                fwd_doc, err = self._engine_adapt(path, fwd_doc, endpoint, lease.api_key or master)
                if err:
                    if sse_started:
                        self._write_sse_error_and_close(err, 400, anthropic)
                        return
                    return self._error(400, err, anthropic=anthropic)
            # Phi-4-mini often writes a call as a bare JSON array instead of <|tool_call|>[...]: make it a call.
            ofilter = call_salvage.chain(ofilter, call_salvage.for_request(lease.spec, path, fwd_doc))
            tracing.upstream(self._trace, fwd_doc, ofilter)
            fwd_body = json.dumps(fwd_doc, ensure_ascii=False).encode("utf-8")

            headers = {k: v for k, v in self.headers.items() if k.lower() not in SKIP_REQUEST}
            headers.setdefault("Content-Type", "application/json")
            if ghost is not None:
                headers = {k: v for k, v in headers.items() if k.lower() != "x-shiel-guard"}
                headers["X-Shiel-Guard"] = "off"   # already guarded: a second Shiel proxy upstream leaves it
            req_path = self.path
            if remote:
                # Only what the provider needs: no account tokens, Shiel headers or cookies leave this computer.
                headers = {k: v for k, v in headers.items() if k.lower() in PROVIDER_HEADERS}
                headers["Authorization"] = f"Bearer {lease.api_key}"
                headers["User-Agent"] = "shiel"
                if remote == "anthropic":
                    headers["x-api-key"] = lease.api_key
                    if not any(k.lower() == "anthropic-version" for k in headers):
                        headers["anthropic-version"] = providers.ANTHROPIC_VERSION
                if req_path.startswith("/v1/"):
                    req_path = req_path[3:]   # the provider's base URL already ends in its version
            elif self._account:
                headers = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "x-api-key")}
                up_key = lease.api_key or master
                if up_key:
                    headers["Authorization"] = f"Bearer {up_key}"
            elif lease.api_key:
                headers = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "x-api-key")}
                headers["Authorization"] = f"Bearer {lease.api_key}"
            headers["Content-Length"] = str(len(fwd_body))

            conn, base_path = _open_http_connection(endpoint, timeout=10)
            target_path = (base_path + req_path) if base_path else req_path
            stop_watch = lambda: False  # noqa: E731
            try:
                conn.connect()
                conn.sock.settimeout(None)
                conn.request(self.command, target_path, body=fwd_body, headers=headers)
                stop_watch = self._hangup_watch(conn)   # a client that leaves stops the model (and frees the slot)
                resp = conn.getresponse()
            except OSError as e:
                gone = stop_watch()
                conn.close()
                if gone:
                    self.close_connection = True
                    return
                msg = f"The model server isn't answering ({e.__class__.__name__})."
                if sse_started:
                    self._write_sse_error_and_close(msg, 502)
                    return
                return self._error(502, msg, anthropic=anthropic)

            try:
                if self._messages_missing(path, endpoint, resp.status):
                    resp.read()
                    if sse_started:
                        self._write_sse_error_and_close(compat.MESSAGES_UNSUPPORTED, 404, anthropic)
                        return
                    return self._json_response(*compat.anthropic_error(compat.MESSAGES_UNSUPPORTED))
                if sse_started:
                    if resp.status != 200:
                        raw_err = resp.read()
                        err_msg = f"Upstream returned HTTP {resp.status}."
                        try:
                            parsed_err = json.loads(raw_err)
                            if isinstance(parsed_err, dict):
                                eobj = parsed_err.get("error")
                                if isinstance(eobj, dict) and eobj.get("message"):
                                    err_msg = str(eobj["message"])
                                elif isinstance(eobj, str):
                                    err_msg = eobj
                        except ValueError:
                            pass
                        self._write_sse_error_and_close(err_msg, resp.status)
                        return
                    while chunk := resp.read1(65536):
                        if ofilter is not None:
                            chunk = ofilter.feed(chunk)
                        if chunk:
                            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                            self.wfile.flush()
                            self._watch(chunk)
                        if ofilter is not None and ofilter.stopped:
                            break   # the reply was looping: it ended cleanly; closing upstream stops the model
                    tail = ofilter.flush() if ofilter is not None else b""
                    if tail:
                        self.wfile.write(b"%x\r\n%s\r\n" % (len(tail), tail))
                        self._watch(tail)
                    self._watch(b"", done=True)
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                else:
                    self._relay(resp, ofilter)
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
            except (http.client.HTTPException, OSError, ValueError):
                if not stop_watch():
                    raise
                self.close_connection = True   # the client left and _hangup_watch cut the reply short
            finally:
                stop_watch()
                conn.close()
                self._record_usage()
        finally:
            if lease is not None:
                lease.release()

    def _handle_runtime(self, path, body, key, keys, master, cfg, broker):
        # Strictly refuse per-account qk- keys on all /api/runtime/* endpoints.
        if key and key.startswith(api_keys.PREFIX):
            return self._error(403, "Runtime control endpoints require the master API key.", kind="permission_error")

        if master is not None:
            if not _constant_time_eq(key, master):
                return self._error(401, "Invalid or missing master API key.", kind="authentication_error")
        else:
            # Test mode without master key: allow direct loopback connections only (never via Cloudflare).
            client_ip = self.client_address[0] if getattr(self, "client_address", None) else ""
            if (
                not _is_loopback_addr(client_ip)
                or self.headers.get("Cf-Ray")
                or self.headers.get("Cf-Connecting-Ip")
            ):
                return self._error(403, "Runtime control endpoints are loopback-only when no master key is set.",
                                   kind="permission_error")

        if self.command in ("GET", "HEAD") and path == "/api/runtime/guard":
            ghost = getattr(self.server, "guard", None)
            return self._json_response(200, ghost.stats() if ghost is not None else {"enabled": False})

        if broker is None:
            return self._error(503, "Model broker is not enabled.")

        doc = None
        if body:
            try:
                doc = json.loads(body)
            except ValueError:
                return self._error(400, "Invalid JSON body.")

        if self.command in ("GET", "HEAD") and path == "/api/runtime/status":
            return self._json_response(200, broker.status())

        if self.command in ("GET", "HEAD") and path == "/api/runtime/models":
            st = broker.status()
            specs = broker.registry.list_models()
            rt_by_id = {m["model_id"]: m for m in st.get("models", []) if m.get("model_id")}
            models_out = []
            for spec in specs:
                item = spec.to_dict()
                rt = rt_by_id.get(spec.id)
                if rt:
                    item["state"] = rt.get("state", "unloaded")
                    item["active_turns"] = rt.get("active_turns", 0)
                    item["endpoint_url"] = rt.get("endpoint_url", "")
                    item["runtime"] = rt
                else:
                    item["state"] = "unloaded"
                    item["active_turns"] = 0
                    item["endpoint_url"] = ""
                models_out.append(item)
            return self._json_response(200, {
                "models": models_out,
                "aliases": st.get("aliases", {}),
                "default": broker.registry.default_model_id(),
                "policy": st.get("policy", {}),
            })

        if self.command == "PUT" and path == "/api/runtime/models":
            if not isinstance(doc, dict):
                return self._error(400, "Expected JSON object.")
            payload = dict(doc)
            if "models" not in payload:
                payload["models"] = {s.id: s.to_dict() for s in broker.registry.list_models() if not s.provider}
            if "aliases" not in payload:
                payload["aliases"] = broker.registry.aliases()
            if "policy" not in payload:
                payload["policy"] = broker.registry.policy()
            try:
                broker.registry.save(payload)
            except (ValueError, TypeError) as exc:
                return self._error(400, f"Invalid models configuration: {exc}")
            except OSError as exc:
                return self._error(500, f"Failed to save models configuration: {exc}")
            return self._json_response(200, broker.status())

        if self.command == "POST" and path == "/api/runtime/models/lora":
            # {"model": id, "adapter": adapter id}: which LoRA the Unfiltered switch applies. No reload.
            if not isinstance(doc, dict) or not isinstance(doc.get("model"), str) or not isinstance(doc.get("adapter"), str):
                return self._error(400, "Expected {\"model\": …, \"adapter\": …}.")
            try:
                broker.registry.set_active_lora(doc["model"].strip(), doc["adapter"].strip())
            except KeyError as exc:
                return self._error(404, str(exc.args[0] if exc.args else exc))
            except (ValueError, OSError) as exc:
                return self._error(409 if isinstance(exc, ValueError) else 500, f"Couldn't switch the LoRA: {exc}")
            return self._json_response(200, broker.status())

        if self.command == "POST" and path == "/api/runtime/models/default":
            # {"model": id}: make it the broker's default (the shiel:default alias). Loads nothing.
            if not isinstance(doc, dict) or not isinstance(doc.get("model"), str) or not doc["model"].strip():
                return self._error(400, "Missing 'model' field.")
            try:
                new_default = broker.registry.set_default_model(doc["model"].strip())
            except KeyError as exc:
                return self._error(404, str(exc.args[0] if exc.args else exc))
            except (ValueError, OSError) as exc:
                return self._error(409 if isinstance(exc, ValueError) else 500, f"Couldn't set the default model: {exc}")
            return self._json_response(200, {"default": new_default, "ok": True})

        if self.command == "POST" and path == "/api/runtime/models/load":
            if not isinstance(doc, dict) or not isinstance(doc.get("model"), str) or not doc["model"].strip():
                return self._error(400, "Missing 'model' field.")
            try:
                timeout_s = float(doc.get("timeout_s", 120.0))
                res = broker.load_model(doc["model"].strip(), timeout_s=timeout_s)
                return self._json_response(200, res)
            except ModelNotFoundError as exc:
                return self._error(404, str(exc))
            except (LeaseTimeoutError, MemoryLimitError, BrokerError) as exc:
                return self._error(503, str(exc))

        if self.command == "POST" and path == "/api/runtime/models/unload":
            if not isinstance(doc, dict) or not isinstance(doc.get("model"), str) or not doc["model"].strip():
                return self._error(400, "Missing 'model' field.")
            try:
                wait_drain_s = float(doc.get("wait_drain_s", 30.0))
                ok = broker.unload_model(doc["model"].strip(), wait_drain_s=wait_drain_s)
                return self._json_response(200, {"ok": bool(ok)})
            except ModelNotFoundError as exc:
                return self._error(404, str(exc))
            except BrokerError as exc:
                return self._error(503, str(exc))

        if self.command == "POST" and path == "/api/runtime/models/sleep":
            if not isinstance(doc, dict) or not isinstance(doc.get("model"), str) or not doc["model"].strip():
                return self._error(400, "Missing 'model' field.")
            try:
                wait_drain_s = float(doc.get("wait_drain_s", 30.0))
                ok = broker.sleep_model(doc["model"].strip(), wait_drain_s=wait_drain_s)
                return self._json_response(200, {"ok": bool(ok)})
            except ModelNotFoundError as exc:
                return self._error(404, str(exc))
            except BrokerError as exc:
                return self._error(503, str(exc))

        if self.command == "POST" and path == "/api/runtime/jobs/release":
            job = doc.get("job") if isinstance(doc, dict) else None
            if not isinstance(job, str) or not job.strip():
                return self._error(400, "Expected {\"job\": \"<id>\"}.")
            return self._json_response(200, {"released": broker.release_job(job.strip())})

        if self.command == "POST" and path == "/api/runtime/models/discover":
            extra_dirs = doc.get("extra_dirs") if isinstance(doc, dict) else None
            if extra_dirs is not None and not isinstance(extra_dirs, list):
                return self._error(400, "'extra_dirs' must be a list.")
            specs = discover_local_models(extra_dirs=extra_dirs)
            return self._json_response(200, {"models": [s.to_dict() for s in specs]})

        if self.command == "POST" and path == "/api/runtime/gpu/acquire":
            if doc is None:
                doc = {}
            if not isinstance(doc, dict):
                return self._error(400, "Expected JSON object.")
            try:
                requester = str(doc.get("requester") or "external")
                peak_gb = float(doc.get("peak_gb") or 0.0)
                engine = str(doc.get("engine") or "comfy")
                timeout_s = float(doc.get("timeout_s") or 300.0)
                yield_policy = doc.get("yield_policy")
            except (TypeError, ValueError):
                return self._error(400, "Invalid GPU acquire parameters.")
            try:
                lease = broker.acquire_gpu(
                    requester,
                    peak_gb,
                    engine=engine,
                    timeout_s=timeout_s,
                    yield_policy=yield_policy,
                )
            except (LeaseTimeoutError, BrokerError) as exc:
                return self._error(503, str(exc))
            with self.server._gpu_leases_lock:
                self.server._gpu_leases[lease.lease_id] = lease
            return self._json_response(200, {
                "lease_id": lease.lease_id,
                "exclusive": lease.exclusive,
                "yielded_models": list(lease.yielded_models),
                "waited_s": lease.waited_s,
            })

        if self.command == "POST" and path == "/api/runtime/gpu/release":
            if not isinstance(doc, dict) or not isinstance(doc.get("lease_id"), str) or not doc["lease_id"].strip():
                return self._error(400, "Missing 'lease_id' field.")
            lease_id = doc["lease_id"].strip()
            still_resident = bool(doc.get("still_resident", False))
            reclaim_url = doc.get("reclaim_url")

            parsed_reclaim = None
            if reclaim_url is not None and str(reclaim_url).strip():
                parsed_reclaim = _validate_loopback_url(str(reclaim_url))
                if parsed_reclaim is None:
                    return self._error(400, "reclaim_url must be a loopback http://127.0.0.1 or http://localhost URL.")

            with self.server._gpu_leases_lock:
                lease = self.server._gpu_leases.pop(lease_id, None)
            if lease is None:
                return self._error(404, f"Unknown GPU lease {lease_id!r}.")

            reclaim_cb = None
            if still_resident and parsed_reclaim is not None:
                reclaim_str = parsed_reclaim.geturl()

                def _reclaim_cb():
                    u = urllib.parse.urlsplit(reclaim_str)
                    cur_master = _try_read_master_key(cfg)
                    hdrs = {"Content-Type": "application/json", "Content-Length": "2"}
                    if cur_master:
                        hdrs["Authorization"] = f"Bearer {cur_master}"
                    conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=10)
                    try:
                        target = u.path or "/"
                        if u.query:
                            target += "?" + u.query
                        conn.request("POST", target, body=b"{}", headers=hdrs)
                        resp = conn.getresponse()
                        resp.read()
                    finally:
                        conn.close()

                reclaim_cb = _reclaim_cb

            res = lease.release(still_resident=still_resident, reclaim_cb=reclaim_cb)
            return self._json_response(200, res)

        return self._error(404, f"Unknown runtime route: {self.command} {path}")

    # -- token usage
    def _watch(self, chunk, done=False):
        """Feeds the reply through, keeping the token counts it reports (a JSON reply, or SSE lines)."""
        if self._trace is not None:
            tracing.feed(self._trace, chunk, done)
        m = self._meter
        if not m:
            return
        if m.get("json") is not None:           # a whole JSON reply: parse it at the end
            if len(m["json"]) < 8 * 2**20:
                m["json"] += chunk
            if done:
                try:
                    self._keep(telemetry.tokens_from(json.loads(m["json"])))
                except ValueError:
                    pass
            return
        buf = m.get("buf", b"") + chunk
        lines = buf.split(b"\n")
        m["buf"] = b"" if done else lines.pop()[-65536:]
        for line in lines:
            if line.startswith(b"data:") and (b'"timings"' in line or b'"usage"' in line):
                try:
                    self._keep(telemetry.tokens_from(json.loads(line[5:])))
                except ValueError:
                    pass

    def _keep(self, tok):
        if not tok:
            return
        old = self._meter["tokens"]
        if old and not tok[0] and old[0]:   # Anthropic streams: input tokens first, output at the end
            tok = (old[0], old[1], tok[2])
        self._meter["tokens"] = tok

    def _record_usage(self):
        m = getattr(self, "_meter", None)
        if not m or not m["tokens"]:
            return
        via_cloudflare = bool(self.headers.get("Cf-Ray") or self.headers.get("Cf-Connecting-Ip"))
        self.server.tele.usage(self._account, "api" if via_cloudflare else "code", m["model"], *m["tokens"],
                               ms=(time.time() - m["t0"]) * 1000, ref=m["path"])

    def _start(self, resp, length=None, chunked=False):
        self.send_response(resp.status, resp.reason)
        have_ctx = False
        for k, v in resp.getheaders():
            if k.lower() not in SKIP_RESPONSE:
                self.send_header(k, v)
                have_ctx = have_ctx or k.lower() == CONTEXT_HEADER.lower()
        if getattr(self, "_ctx_size", 0) and resp.status == 200 and not have_ctx:
            self.send_header(CONTEXT_HEADER, str(self._ctx_size))   # an upstream Shiel proxy's own value wins
        if chunked:
            self.send_header("Transfer-Encoding", "chunked")
        elif length is not None:
            self.send_header("Content-Length", str(length))
        self.end_headers()

    def _relay(self, resp, ofilter=None):
        """Pass the upstream reply on. With a guard OutputFilter, model replies lose the guard's invisible
        separators (a JSON reply is read whole first, so its Content-Length stays right)."""
        no_body = self.command == "HEAD" or resp.status in (204, 304) or 100 <= resp.status < 200
        cl = resp.getheader("Content-Length")
        if no_body:
            self._start(resp, length=cl)
            return
        if ofilter is not None and resp.status == 200:
            if cl is not None:
                data = ofilter.feed(resp.read()) + ofilter.flush()
                if self._meter is not None and "json" in (resp.getheader("Content-Type") or ""):
                    self._meter["json"] = b""
                self._start(resp, length=len(data))
                self.wfile.write(data)
                self._watch(data)
                self._watch(b"", done=True)
                return
            self._start(resp, chunked=True)
            while chunk := resp.read1(65536):
                chunk = ofilter.feed(chunk)
                if chunk:
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                    self.wfile.flush()
                    self._watch(chunk)
                if ofilter.stopped:
                    break   # the reply was looping: it ended cleanly; the caller closes upstream
            tail = ofilter.flush()
            if tail:
                self.wfile.write(b"%x\r\n%s\r\n" % (len(tail), tail))
                self._watch(tail)
            self._watch(b"", done=True)
            self.wfile.write(b"0\r\n\r\n")
            return
        if self._meter is not None and resp.status != 200:
            self._meter = None
        if self._meter is not None and "json" in (resp.getheader("Content-Type") or ""):
            self._meter["json"] = b""
        if cl is not None:
            self._start(resp, length=cl)
            while chunk := resp.read1(65536):
                self.wfile.write(chunk)
                self._watch(chunk)
            self._watch(b"", done=True)
            return
        self._start(resp, chunked=True)  # streamed replies: pass each piece on as it arrives
        while chunk := resp.read1(65536):
            self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.flush()
            self._watch(chunk)
        self._watch(b"", done=True)
        self.wfile.write(b"0\r\n\r\n")


def make_server(host, port, cfg, broker=None, cfg_path=None):
    httpd = ThreadingHTTPServer((host, port), Handler)
    httpd.daemon_threads = True
    httpd.cfg = {"models": {}, **cfg}
    httpd.tele = None   # main() turns token recording on
    httpd.keys = None   # main() turns account keys on
    httpd.broker = broker
    httpd._cfg_path = cfg_path
    httpd._cfg_sig = _stat_sig(cfg_path) if cfg_path else None
    httpd._cfg_lock = threading.RLock()
    httpd._gpu_leases = {}
    httpd._gpu_leases_lock = threading.Lock()
    httpd._single_upstream_fallback = False
    httpd.guard = guard_proxy.GuardHost()   # in-memory summaries; main() keeps them on disk
    return httpd


def main():
    cfg_path = CONFIG_PATH
    cfg = load_config(cfg_path)
    key_path = os.path.expanduser(cfg["api_key_path"])
    try:
        read_master_key(key_path)
    except OSError:
        d = os.path.dirname(key_path) or "~/.config/shiel"
        sys.exit(f"Missing llama-server API key at {key_path}. "
                 f"Create one with: mkdir -p {d} && openssl rand -hex 32 > {key_path} && chmod 600 {key_path}")
    reg = RegistryStore(api_proxy_path=cfg_path)
    broker = ModelBroker(reg, start_reaper=True)
    httpd = make_server(cfg["listen"], cfg["port"], cfg, broker=broker, cfg_path=cfg_path)
    httpd._single_upstream_fallback = not os.path.exists(reg.config_path)
    httpd.tele = telemetry.get(cfg.get("telemetry_db"))
    httpd.guard = guard_proxy.GuardHost(guard_proxy.default_store_dir(), probe=True)
    httpd.keys = api_keys.KeyFile(os.path.expanduser(cfg["keys_path"]) if cfg.get("keys_path") else api_keys.PATH)
    models_desc = ", ".join(m.id for m in reg.list_models()) or ", ".join(cfg["models"]) or "no model names"
    print(f"shiel-api-proxy on http://{cfg['listen']}:{cfg['port']} -> {cfg['upstream']} "
          f"[{models_desc}]", flush=True)
    try:
        httpd.serve_forever()
    finally:
        broker.shutdown()


if __name__ == "__main__":
    main()
