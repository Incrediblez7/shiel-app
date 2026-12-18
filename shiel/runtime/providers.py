"""Model providers: API keys for OpenAI, Anthropic, Google Gemini, OpenRouter or any OpenAI-compatible service.

An admin pastes a key in Admin > System > Providers, picks which of the provider's models to offer, and those
models join the broker's models (engine "external", id "<provider id>/<model>") for Chat, Code and the API.
Keys stay on this computer: every request goes through the model proxy (api_proxy.py), which adds the key.
Design: docs/superpowers/specs/2026-12-16-model-providers-design.md.

File: ~/.config/shiel/providers.json (SHIEL_PROVIDERS overrides), mode 0600, written atomically (a temp file
renamed over it) by the admin routes, re-read by the model registry and the proxy when its mtime changes:

    {"version": 1,
     "providers": {
       "openai": {"label": "OpenAI", "preset": "openai", "base_url": "https://api.openai.com/v1",
                  "key": "sk-...", "models": ["gpt-5.1"], "access": "admins", "added": 1765900000}}}

  id        the preset id ("openai", "anthropic", "google", "openrouter") or "custom-<slug of the label>"
  models    names as the provider spells them; the registry id is "<id>/<name>" (so "openai/gpt-5.1",
            "openrouter/anthropic/claude-sonnet-4.5"). Ids use only letters, digits and . _ : / - and stay
            within 120 characters, which every id check in Shiel accepts.
  access    "admins" (default; the key is not spent by other accounts) or "everyone" (every account that may
            use Chat or the API)

Admin routes (server side, admin only; shiel/accounts/admin.py). Keys are never returned, only key_hint.
  GET    /api/admin/providers              {"providers": [public()...], "presets": [{id, label, base_url, key_url, custom}]}
  POST   /api/admin/providers              {preset, key, base_url?, label?}: lists the provider's models to check the
                                           key (15 s), saves it, answers {"provider": public(), "available": [names], "names": {name: display name}};
                                           a bad key is 400 with the provider's reason. An existing id gets the new key
                                           and keeps its models and access. "custom" ids come from the label.
  GET    /api/admin/providers/<id>/models  {"available": [names], "models": [enabled names], "names": {name: display name}} (live list)
  POST   /api/admin/providers/<id>         {models?, access?, label?} -> the provider's public()
  DELETE /api/admin/providers/<id>         removes the provider and its models
  public() is {id, label, base_url, preset, connected, key_hint ("…abcd"), models, access, added}.
  Audit entries: admin.provider_connect, admin.provider_update, admin.provider_remove (target: the label).

Standard library only. Never logs or returns a key.
"""
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import hostos

PATH = hostos.env("PROVIDERS") or hostos.config_path("providers.json")
VERSION = 1
CHECK_TIMEOUT_S = 15
ANTHROPIC_VERSION = "2023-06-01"
DEFAULT_CTX = 128000
MAX_MODELS = 300
ACCESS = ("admins", "everyone")

PRESETS = [
    {"id": "openai", "label": "OpenAI", "base_url": "https://api.openai.com/v1",
     "key_url": "https://platform.openai.com/api-keys", "custom": False},
    {"id": "anthropic", "label": "Anthropic", "base_url": "https://api.anthropic.com/v1",
     "key_url": "https://console.anthropic.com/settings/keys", "custom": False},
    {"id": "google", "label": "Google Gemini", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
     "key_url": "https://aistudio.google.com/apikey", "custom": False},
    {"id": "openrouter", "label": "OpenRouter", "base_url": "https://openrouter.ai/api/v1",
     "key_url": "https://openrouter.ai/keys", "custom": False},
    {"id": "custom", "label": "Other (OpenAI-compatible)", "base_url": "", "key_url": "", "custom": True},
]
_PRESET = {p["id"]: p for p in PRESETS}

_MODEL_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]*$")
_ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,40}$")
# Listings of OpenAI and Google carry models that don't chat; the picker leaves them out.
_NOT_CHAT = re.compile(r"embed|whisper|tts|dall-e|moderation|davinci|babbage|transcribe|realtime|audio|image|"
                       r"imagen|veo|sora|aqa|gemini-live|computer-use|search-preview", re.I)

# Context windows by substring of the lower-cased model name, first match wins; everything else DEFAULT_CTX.
CTX_TABLE = (
    ("gpt-4.1", 1000000), ("gpt-5", 400000), ("gpt-4o", 128000), ("o1", 200000), ("o3", 200000), ("o4", 200000),
    ("claude", 200000), ("gemini", 1000000),
)


class ProviderError(ValueError):
    """A problem to show the admin as is: plain words, never a key."""


def context_for(name):
    low = str(name or "").lower()
    for part, ctx in CTX_TABLE:
        if part in low:
            return ctx
    return DEFAULT_CTX


# Words whose capitals aren't a plain Title Case: brands and short forms in model names.
_CASE = {"gpt": "GPT", "deepseek": "DeepSeek", "openai": "OpenAI", "glm": "GLM", "xai": "xAI", "vl": "VL",
         "oss": "OSS", "ai": "AI", "tts": "TTS", "moe": "MoE", "r1": "R1", "v3": "V3", "it": "IT", "hd": "HD",
         "qwq": "QwQ", "minimax": "MiniMax", "chatgpt": "ChatGPT", "llava": "LLaVA", "phi": "Phi"}
_DATE = re.compile(r"[-_@](?:20\d{2}-?\d{2}-?\d{2}|\d{4})$")   # -20250514, -2024-08-06, -0125


def display_name(name):
    """A readable name for a provider's model id: "claude-opus-5-5" -> "Claude Opus 5.5",
    "gpt-4o-mini" -> "GPT-4o Mini", "gemini-2.5-pro" -> "Gemini 2.5 Pro", "meta-llama/llama-3.3-70b" ->
    "Llama 3.3 70B", "o3-mini" -> "o3 Mini". The id stays what is sent to the provider."""
    raw = str(name or "").strip()
    base = raw.rsplit("/", 1)[-1] or raw          # OpenRouter's "<org>/<model>"
    base = _DATE.sub("", base) or base
    tokens = [t for t in re.split(r"[-_:\s]+", base) if t]
    out = []
    for t in tokens:
        low = t.lower()
        if re.fullmatch(r"\d{1,2}", t) and out and re.fullmatch(r"\d+(\.\d+)*", out[-1].split("-")[-1]):
            out[-1] += "." + t                      # opus-5-5 -> Opus 5.5 (a version written with dashes)
        elif low in _CASE:
            out.append(_CASE[low])
        elif re.fullmatch(r"o\d+", low):
            out.append(low)                         # OpenAI's o-series stays lower case
        elif re.fullmatch(r"\d+(\.\d+)?[bkm]", low):
            out.append(low[:-1] + low[-1].upper())  # 70b -> 70B, 128k -> 128K
        elif re.fullmatch(r"a\d+b", low):
            out.append(low.upper())                 # a3b -> A3B
        elif re.fullmatch(r"[a-z]+\d[\w.]*", low) and not low[0].isdigit():
            out.append(t[0].upper() + t[1:])        # qwen3 -> Qwen3, gpt4 stays readable
        elif t.isdigit() or re.fullmatch(r"[\d.]+\w*", t):
            out.append(t)                           # 2.5, 4o, 6.2
        else:
            out.append(t[0].upper() + t[1:])
    # GPT keeps its version joined: "GPT 4o" -> "GPT-4o"
    joined = []
    for t in out:
        if joined and joined[-1] == "GPT" and re.match(r"\d", t):
            joined[-1] = f"GPT-{t}"
        else:
            joined.append(t)
    return " ".join(joined) or raw


def model_id(provider_id, name):
    return f"{provider_id}/{name}"


def key_hint(key):
    return "…" + key[-4:] if key else ""


def preset_of(provider_id, entry):
    p = str((entry or {}).get("preset") or "")
    if p in _PRESET:
        return p
    return provider_id if provider_id in _PRESET and not _PRESET[provider_id]["custom"] else "custom"


def public(provider_id, entry):
    """What the admin page may see of a provider: everything but the key."""
    key = entry.get("key") if isinstance(entry.get("key"), str) else ""
    return {
        "id": provider_id, "label": str(entry.get("label") or provider_id), "base_url": str(entry.get("base_url") or ""),
        "preset": preset_of(provider_id, entry), "connected": bool(key), "key_hint": key_hint(key),
        "models": [m for m in entry.get("models") or [] if isinstance(m, str)],
        "access": entry.get("access") if entry.get("access") in ACCESS else "admins",
        "added": int(entry.get("added") or 0),
    }


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", str(text or "").lower()).strip("-")[:30].strip("-")


def _clean_label(label, fallback):
    s = " ".join(str(label or "").split())[:60]
    return s or fallback


def _clean_base_url(url, custom):
    s = str(url or "").strip().rstrip("/")
    parts = urllib.parse.urlsplit(s)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.query or parts.fragment or parts.username:
        raise ProviderError("Enter the provider's web address, like https://api.example.com/v1.")
    return s


def clean_models(names, provider_id):
    """Model names as a list of unique strings, each a valid model name whose registry id fits 120 characters."""
    if not isinstance(names, list):
        raise ProviderError("Models must be a list of names.")
    out = []
    for n in names:
        if not isinstance(n, str):
            raise ProviderError("Models must be a list of names.")
        n = n.strip()
        if n.startswith(provider_id + "/"):
            n = n[len(provider_id) + 1:]
        if not _MODEL_NAME_RE.match(n) or len(model_id(provider_id, n)) > 120:
            raise ProviderError(f"{n[:60]!r} isn't a model name Shiel can use.")
        if n not in out:
            out.append(n)
    if len(out) > MAX_MODELS:
        raise ProviderError(f"Offer at most {MAX_MODELS} models from one provider.")
    return out


# ---------------------------------------------------------------- talking to the provider
def auth_headers(preset, key):
    h = {"Authorization": f"Bearer {key}"}
    if preset == "anthropic":
        h = {"x-api-key": key, "anthropic-version": ANTHROPIC_VERSION}
    return h


def _default_http(method, url, headers, timeout):
    """(status, body bytes) for a GET; HTTP errors are answers, anything else raises OSError."""
    req = urllib.request.Request(url, headers=dict(headers, **{"User-Agent": "shiel", "Accept": "application/json"}),
                                 method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(4 * 1024 * 1024)
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read(65536)
        except OSError:
            return e.code, b""
    except urllib.error.URLError as e:
        raise OSError(str(e.reason)) from None


def _reason(body, key):
    """The provider's own explanation from an error body, without the key."""
    try:
        doc = json.loads(body)
        err = doc.get("error") if isinstance(doc, dict) else None
        msg = err.get("message") if isinstance(err, dict) else err if isinstance(err, str) else None
        if msg is None and isinstance(doc, dict) and isinstance(doc.get("message"), str):
            msg = doc["message"]
    except (ValueError, AttributeError):
        msg = None
    if not isinstance(msg, str):
        return ""
    msg = " ".join(msg.split())
    if key:
        msg = msg.replace(key, "…")
    return msg[:200]


def list_models(preset, base_url, key, http=None):
    """The chat model names the key can use, from the provider's own listing. Raises ProviderError in plain words.

    `http(method, url, headers, timeout) -> (status, body)` is replaceable for tests."""
    http = http or _default_http
    host = urllib.parse.urlsplit(base_url).hostname or base_url
    url = base_url.rstrip("/") + "/models"
    if preset == "anthropic":
        url += "?limit=1000"
    try:
        status, body = http("GET", url, auth_headers(preset, key), CHECK_TIMEOUT_S)
    except (OSError, ValueError) as e:
        why = str(e)[:120].replace(key, "…") if key else str(e)[:120]
        raise ProviderError(f"Couldn't reach {host}: {why or 'no answer'}. Check the address and your internet connection.") from None
    if status in (401, 403):
        why = _reason(body, key)
        raise ProviderError("The provider rejected this key. Check that you copied all of it and that it is active."
                            + (f" It said: {why}" if why else ""))
    if status == 404:
        raise ProviderError(f"{host} has no model list at {url.split('?')[0]}. Check the web address.")
    if status == 429:
        raise ProviderError("The provider is limiting this key right now. Try again in a minute.")
    if status != 200:
        why = _reason(body, key)
        raise ProviderError(f"The provider answered with an error (HTTP {status})." + (f" It said: {why}" if why else ""))
    try:
        doc = json.loads(body)
    except ValueError:
        raise ProviderError(f"{host} didn't answer like an OpenAI-compatible service. Check the web address.") from None
    rows = doc.get("data") if isinstance(doc, dict) else doc
    if not isinstance(rows, list):
        rows = doc.get("models") if isinstance(doc, dict) and isinstance(doc.get("models"), list) else None
    if rows is None:
        raise ProviderError(f"{host} didn't answer like an OpenAI-compatible service. Check the web address.")
    names = []
    for row in rows:
        n = row.get("id") or row.get("name") if isinstance(row, dict) else row
        if not isinstance(n, str):
            continue
        n = n[len("models/"):] if n.startswith("models/") else n
        if not _MODEL_NAME_RE.match(n) or len(n) > 100:
            continue
        if preset in ("openai", "google") and _NOT_CHAT.search(n):
            continue
        if n not in names:
            names.append(n)
    return sorted(names)


# ---------------------------------------------------------------- the file
class ProviderFile:
    """providers.json: reads re-parse only when the file changed; writes are atomic and 0600."""

    def __init__(self, path=None):
        self.path = path or PATH
        self._lock = threading.Lock()
        self._stamp = None
        self._doc = {"version": VERSION, "providers": {}}

    @staticmethod
    def _parse(path):
        try:
            with open(path, encoding="utf-8") as f:
                doc = json.load(f)
        except (OSError, ValueError):
            return {"version": VERSION, "providers": {}}
        provs = doc.get("providers") if isinstance(doc, dict) else None
        clean = {}
        for pid, e in (provs or {}).items() if isinstance(provs, dict) else []:
            if isinstance(pid, str) and isinstance(e, dict):
                clean[pid] = dict(e)
        return {"version": VERSION, "providers": clean}

    def stamp(self):
        try:
            st = os.stat(self.path)
            return (st.st_mtime_ns, st.st_size, st.st_ino)
        except OSError:
            return None

    def read(self):
        """{id: entry} as saved (with keys: for the registry and the proxy, never for a response)."""
        with self._lock:
            stamp = self.stamp()
            if stamp != self._stamp or stamp is None:
                self._doc = self._parse(self.path) if stamp else {"version": VERSION, "providers": {}}
                self._stamp = stamp
            return {k: dict(v) for k, v in self._doc["providers"].items()}

    def _write(self, providers):
        os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
        tmp = f"{self.path}.{os.getpid()}.{threading.get_ident()}.tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                json.dump({"version": VERSION, "providers": providers}, f, indent=1, sort_keys=True)
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.path)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        self._stamp = None

    def mutate(self, fn):
        """fn(providers dict) edits it in place; returns whatever fn returns. Reads and writes under one lock."""
        with self._lock:
            providers = self._parse(self.path)["providers"] if self.stamp() else {}
            out = fn(providers)
            self._write(providers)
            return out

    # -- queries the proxy and the registry make
    def get(self, provider_id):
        return self.read().get(provider_id)

    def access(self, provider_id):
        e = self.read().get(provider_id) or {}
        return e.get("access") if e.get("access") in ACCESS else "admins"

    def models(self):
        """One dict per enabled model of a connected provider: what the registry needs to make its ModelSpec."""
        out = []
        for pid, e in sorted(self.read().items()):
            key, base = e.get("key"), e.get("base_url")
            if not isinstance(key, str) or not key or not isinstance(base, str) or not base:
                continue
            label = str(e.get("label") or pid)
            for n in e.get("models") or []:
                if isinstance(n, str) and _MODEL_NAME_RE.match(n) and len(model_id(pid, n)) <= 120:
                    out.append({"id": model_id(pid, n), "name": display_name(n), "provider": pid, "served_model": n,
                                "upstream_url": base, "api_key": key, "ctx": context_for(n)})
        return out

    # -- changes the admin routes make
    def connect(self, preset, key, base_url=None, label=None, http=None):
        """Check a key and save it. Returns (public provider, available names). Raises ProviderError."""
        preset = str(preset or "")
        if preset not in _PRESET:
            raise ProviderError("Choose a provider.")
        key = str(key or "").strip()
        if not key or len(key) > 500 or re.search(r"\s", key):
            raise ProviderError("Paste the provider's API key.")
        info = _PRESET[preset]
        if info["custom"]:
            base = _clean_base_url(base_url, True)
            label = _clean_label(label, urllib.parse.urlsplit(base).hostname or "Provider")
            pid = "custom-" + (slug(label) or "provider")
        else:
            base, label, pid = info["base_url"], info["label"], preset
        available = list_models(preset, base, key, http)

        def apply(providers):
            old = providers.get(pid) or {}
            providers[pid] = {"label": label if info["custom"] else str(old.get("label") or label),
                              "preset": preset, "base_url": base, "key": key,
                              "models": list(old.get("models") or []),
                              "access": old.get("access") if old.get("access") in ACCESS else "admins",
                              "added": int(old.get("added") or time.time())}
            return public(pid, providers[pid])
        return self.mutate(apply), available

    def available(self, provider_id, http=None):
        e = self.get(provider_id)
        if not e or not e.get("key"):
            return None
        return list_models(preset_of(provider_id, e), str(e.get("base_url") or ""), e["key"], http)

    def update(self, provider_id, models=None, access=None, label=None):
        """Change a provider's enabled models, access or label. Returns its public form, or None when unknown."""
        if models is not None:
            models = clean_models(models, provider_id)
        if access is not None and access not in ACCESS:
            raise ProviderError("Access is \"admins\" or \"everyone\".")
        if label is not None:
            label = _clean_label(label, "")
            if not label:
                raise ProviderError("Give the provider a name.")

        def apply(providers):
            e = providers.get(provider_id)
            if e is None:
                return None
            if models is not None:
                e["models"] = models
            if access is not None:
                e["access"] = access
            if label is not None:
                e["label"] = label
            return public(provider_id, e)
        return self.mutate(apply)

    def remove(self, provider_id):
        """Delete a provider. Returns its label, or None when unknown."""
        def apply(providers):
            e = providers.pop(provider_id, None)
            return None if e is None else str(e.get("label") or provider_id)
        return self.mutate(apply)

    def listing(self):
        return {"providers": [public(pid, e) for pid, e in sorted(self.read().items())], "presets": PRESETS}


_default = None
_default_lock = threading.Lock()


def default():
    """The ProviderFile at PATH (made on first use)."""
    global _default
    with _default_lock:
        if _default is None or _default.path != PATH:
            _default = ProviderFile(PATH)
        return _default


def provider_of(model_id_):
    """The provider id of a "<provider>/<model>" id that names a connected provider's model, else ""."""
    head = str(model_id_ or "").partition("/")[0]
    return head if head and head in default().read() else ""
