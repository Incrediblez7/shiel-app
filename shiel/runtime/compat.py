"""Model server compatibility: what kind of server an endpoint is, and chat requests rewritten for it.

Shiel's requests are written for llama-server. Other OpenAI-compatible servers (vLLM, SGLang, Ollama,
LM Studio, mlx-lm, TGI, `transformers serve`, reached as an "external" model or as Chat's own upstream)
refuse or ignore some of its fields. This module tells them apart and translates.

Kinds (Caps["kind"]):
  "llama"   llama-server: GET /props answers with default_generation_settings, or GET /v1/models lists
            a model owned_by "llamacpp". Requests go as they are.
  "native"  Shiel's own engine families (Strata, Basalt, Radiance): told by the broker (note()), or a
            server answering GET /v1/loras (Radiance). Requests go as they are.
  "openai"  any other server that answers GET /v1/models. Chat requests are translated (adapt_chat).
  ""        unknown: not reachable yet, or /props wanted a key it wasn't given. Requests go as they are.

Caps["n_ctx"] is the context window the server reports, or 0: llama-server's per-slot n_ctx from /props,
else the first of max_model_len (vLLM, SGLang), loaded_context_length / context_length /
max_context_length on the matching (else first) entry of GET /v1/models, then GET /api/v0/models
(LM Studio). Ollama reports none; set the guard's "window" setting for it.

adapt_chat(doc) for an "openai" server (a new dict; the input is never changed):
  - reasoning_effort "off" / "none" (top level or in chat_template_kwargs) becomes
    chat_template_kwargs.enable_thinking = false, which Qwen-style templates read; other levels stay.
  - llama-server-only fields are dropped: reasoning_budget_tokens, cache_prompt, id_slot, slot_id,
    n_probs, timings_per_token, return_progress, and "lora" (see wants_lora).
  - a streaming request asks for usage in its last chunk (stream_options.include_usage), so token
    counts work without llama-server's "timings".

adapt_remote(doc, provider) for a model at a provider (shiel/runtime/providers.py), which refuses unknown
fields: only OpenAI chat-completions parameters stay (REMOTE_FIELDS, plus a few OpenRouter ones); the rest
(lora, cache_prompt, chat_template_kwargs, top_k, min_p, samplers, reasoning_budget_tokens...) is dropped,
reasoning_effort "off" / "none" is dropped, a streaming request asks for usage, and for "openai"
max_tokens becomes max_completion_tokens (and gpt-5 / o-series models lose temperature and top_p, which
they refuse).

wants_lora(doc): the request turns a LoRA adapter on (a "lora" entry with a scale above 0). An "openai"
server can't apply one per request, so callers refuse it rather than answer with the base model.

Cache: one Caps per endpoint (and key), probed on first use with short timeouts. A known kind is kept
for KNOWN_TTL seconds, an unknown one for UNKNOWN_TTL. note(endpoint, engine) records what the broker
already knows (llama or a native family), so those endpoints are never probed or translated.

Standard library only.
"""
import copy
import http.client
import json
import re
import threading
import time
import urllib.parse

KNOWN_TTL = 300.0
UNKNOWN_TTL = 30.0
PROBE_TIMEOUT = 2.0

# Our own references: tests that swap http.client's classes for a fake model server mustn't feed the probe.
_HTTP = http.client.HTTPConnection
_HTTPS = http.client.HTTPSConnection

NATIVE_ENGINES = ("strata", "basalt", "radiance")
LLAMA_ONLY_FIELDS = ("reasoning_budget_tokens", "cache_prompt", "id_slot", "slot_id", "n_probs",
                     "timings_per_token", "return_progress", "lora")
OFF_LEVELS = ("off", "none")
_CTX_KEYS = ("max_model_len", "loaded_context_length", "context_length", "max_context_length")

MESSAGES_UNSUPPORTED = ("This model server doesn't offer the Anthropic Messages API (/v1/messages), which "
                        "Claude Code needs. Use Shiel Code, Qwen Code or OpenCode with this model, or serve "
                        "it with llama.cpp.")
LORA_UNSUPPORTED = ("This model server can't switch LoRA adapters per request, so {model} can't be served "
                    "here. Use the model without the adapter.")


def caps(kind="", n_ctx=0):
    return {"kind": kind, "n_ctx": int(n_ctx or 0)}


def _positive_int(v):
    return int(v) if isinstance(v, int) and not isinstance(v, bool) and v > 0 else 0


def context_from_models(body, model=None):
    """The context size a model listing reports (GET /v1/models or LM Studio's /api/v0/models), or 0.
    The entry whose id is `model` wins; else the first entry that has a size."""
    items = body.get("data") if isinstance(body, dict) else body
    if not isinstance(items, list):
        return 0
    entries = [e for e in items if isinstance(e, dict)]
    if model:
        entries = sorted(entries, key=lambda e: e.get("id") != model)
    for e in entries:
        for k in _CTX_KEYS:
            n = _positive_int(e.get(k))
            if n:
                return n
    return 0


def probe(get, model=None):
    """Caps for a server. get(path) -> (status, parsed JSON or None); status 0 when unreachable."""
    st, props = get("/props")
    if st == 200 and isinstance(props, dict) and isinstance(props.get("default_generation_settings"), dict):
        return caps("llama", _positive_int(props["default_generation_settings"].get("n_ctx")))
    if st in (0, 401, 403):
        return caps()      # down, or llama-server without our key: don't guess
    st, loras = get("/v1/loras")
    if st == 200 and (isinstance(loras, list) or (isinstance(loras, dict)
                                                  and isinstance(loras.get("data", loras.get("loras")), list))):
        return caps("native")
    st, models = get("/v1/models")
    if st != 200 or not isinstance(models, (dict, list)):
        return caps()
    n = context_from_models(models, model)
    items = models.get("data") if isinstance(models, dict) else models
    if any(isinstance(e, dict) and e.get("owned_by") == "llamacpp" for e in items or []):
        return caps("llama", n)    # llama-server whose /props we may not read
    if not n:
        st, lms = get("/api/v0/models")
        if st == 200:
            n = context_from_models(lms, model)
    return caps("openai", n)


def wants_lora(doc):
    lora = doc.get("lora") if isinstance(doc, dict) else None
    if not isinstance(lora, list):
        return False
    for a in lora:
        try:
            if isinstance(a, dict) and float(a.get("scale") or 0) > 0:
                return True
        except (TypeError, ValueError):
            continue
    return False


def adapt_chat(doc):
    """doc translated for an "openai" server (see the module docstring). Not a dict: returned as is."""
    if not isinstance(doc, dict):
        return doc
    out = copy.copy(doc)
    kwargs = dict(out.get("chat_template_kwargs") or {}) if isinstance(out.get("chat_template_kwargs"), dict) else {}
    off = False
    effort = out.get("reasoning_effort")
    if isinstance(effort, str) and effort.strip().lower() in OFF_LEVELS:
        out.pop("reasoning_effort")
        off = True
    inner = kwargs.get("reasoning_effort")
    if isinstance(inner, str) and inner.strip().lower() in OFF_LEVELS:
        kwargs.pop("reasoning_effort")
        off = True
    if off:
        kwargs.setdefault("enable_thinking", False)
    if kwargs:
        out["chat_template_kwargs"] = kwargs
    else:
        out.pop("chat_template_kwargs", None)
    for k in LLAMA_ONLY_FIELDS:
        out.pop(k, None)
    if out.get("stream") is True:
        so = out.get("stream_options")
        so = dict(so) if isinstance(so, dict) else {}
        so.setdefault("include_usage", True)
        out["stream_options"] = so
    return out


REMOTE_FIELDS = frozenset((
    "model", "messages", "stream", "stream_options", "max_tokens", "max_completion_tokens", "temperature", "top_p",
    "n", "stop", "seed", "frequency_penalty", "presence_penalty", "logit_bias", "logprobs", "top_logprobs",
    "tools", "tool_choice", "parallel_tool_calls", "functions", "function_call", "response_format",
    "reasoning_effort", "verbosity", "service_tier", "store", "metadata", "modalities", "audio", "prediction",
    "user", "web_search_options", "prompt_cache_key", "safety_identifier",
))
REMOTE_EXTRA = {"openrouter": frozenset(("reasoning", "include_reasoning", "provider", "transforms", "models",
                                         "route", "usage"))}
_FIXED_SAMPLING = re.compile(r"^(o\d|gpt-5)", re.I)


def adapt_remote(doc, provider=""):
    """doc translated for a provider's chat-completions endpoint (see the module docstring). Not a dict: returned as is."""
    if not isinstance(doc, dict):
        return doc
    allowed = REMOTE_FIELDS | REMOTE_EXTRA.get(provider, frozenset())
    out = {k: v for k, v in doc.items() if k in allowed}
    effort = out.get("reasoning_effort")
    if effort is None or (isinstance(effort, str) and effort.strip().lower() in OFF_LEVELS):
        out.pop("reasoning_effort", None)
    if isinstance(out.get("messages"), list):
        out["messages"] = [({k: v for k, v in m.items() if k != "reasoning_content"} if isinstance(m, dict)
                            and "reasoning_content" in m else m) for m in out["messages"]]
    if out.get("stream") is True:
        so = out.get("stream_options")
        so = dict(so) if isinstance(so, dict) else {}
        so.setdefault("include_usage", True)
        out["stream_options"] = so
    if provider == "openai":
        if "max_tokens" in out:
            mt = out.pop("max_tokens")
            out.setdefault("max_completion_tokens", mt)
        if _FIXED_SAMPLING.match(str(out.get("model") or "")):
            out.pop("temperature", None)
            out.pop("top_p", None)
    return out


def anthropic_error(message, status=404, kind="not_found_error"):
    """(status, body) in the Anthropic API's error shape."""
    return status, {"type": "error", "error": {"type": kind, "message": message}}


def _http_get(endpoint, api_key, timeout):
    """get(path) for probe(): GET endpoint + path, no system proxies, never raises."""
    u = urllib.parse.urlsplit(endpoint)
    base = u.path.rstrip("/")

    def get(path):
        p = base + path
        if base.endswith("/v1") and path.startswith("/v1/"):
            p = base + path[3:]
        try:
            conn = (_HTTPS if u.scheme == "https" else _HTTP)(u.hostname, u.port, timeout=timeout)
        except (OSError, ValueError):
            return 0, None
        try:
            headers = {"Authorization": f"Bearer {api_key}"} if api_key else {}
            conn.request("GET", p, headers=headers)
            r = conn.getresponse()
            raw = r.read(4 << 20)
            try:
                return r.status, json.loads(raw) if raw.strip() else None
            except ValueError:
                return r.status, None
        except (OSError, ValueError, http.client.HTTPException):
            return 0, None
        finally:
            conn.close()
    return get


class Cache:
    """Caps per endpoint. get() probes on first use (blocking, a few short GETs); peek() never does."""

    def __init__(self, getter=None, clock=time.monotonic):
        self._getter = getter or _http_get
        self._clock = clock
        self._lock = threading.Lock()
        self._entries = {}      # endpoint -> (caps, expires_at); expires_at None = never (noted)

    @staticmethod
    def _key(endpoint):
        return str(endpoint or "").rstrip("/")

    def note(self, endpoint, engine):
        """Record the engine family the broker runs at endpoint. "external" (or anything else) is left
        to probing."""
        engine = str(engine or "").strip().lower()
        kind = "llama" if engine == "llama" else "native" if engine in NATIVE_ENGINES else None
        if kind is None or not endpoint:
            return
        with self._lock:
            old = self._entries.get(self._key(endpoint))
            if old and old[0]["kind"] == kind:
                return
            self._entries[self._key(endpoint)] = (caps(kind, old[0]["n_ctx"] if old else 0), None)

    def peek(self, endpoint):
        with self._lock:
            hit = self._entries.get(self._key(endpoint))
        return hit[0] if hit else caps()

    def get(self, endpoint, api_key="", model=None, timeout=PROBE_TIMEOUT):
        key = self._key(endpoint)
        if not key:
            return caps()
        now = self._clock()
        with self._lock:
            hit = self._entries.get(key)
            if hit and (hit[1] is None or hit[1] > now):
                return hit[0]
        found = probe(self._getter(key, api_key, timeout), model)
        ttl = KNOWN_TTL if found["kind"] else UNKNOWN_TTL
        with self._lock:
            cur = self._entries.get(key)
            if cur and cur[1] is None:          # noted meanwhile: the broker knows better
                return cur[0]
            self._entries[key] = (found, now + ttl)
        return found

    def clear(self):
        with self._lock:
            self._entries.clear()


CACHE = Cache()
