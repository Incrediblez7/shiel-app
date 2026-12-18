"""Resumable, checksum-verified installer engine for Shiel's setup wizard.

Runs the action plan produced by `setup_plan.build_plan()`:
  - Downloads prebuilt llama.cpp binaries and Hugging Face GGUF models with HTTP Range resume
    and SHA-256 verification before atomic rename.
  - Writes ~/.config/shiel/webui.json, api-key, stack.json, llama-server.env, imagegen.json,
    api-proxy.json, and optional Qwen Code / SearXNG / Tailscale configs.
  - Installs and starts OS user services (launchd on macOS, systemd --user on Linux,
    Task Scheduler + launchers on Windows) — never runs sudo.
  - Emits real-time progress and logs over thread-safe SSE queues, with per-step retry.

Standard library only.
"""
import errno
import hashlib
import http.client
import json
import os
import plistlib
import queue
import re
import secrets
import socket
import shutil
import stat
import subprocess
import sys
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile

try:
    import engine_bench
except ImportError:
    engine_bench = None
try:
    import engine_scan
except ImportError:
    engine_scan = None
import gguf_header
import hostos
import lora_gguf
import setup_plan

HERE = os.path.dirname(os.path.abspath(__file__))
USER_AGENT = "Shiel-Setup/1.0"


def default_paths(app_dir=None, config_dir=None, home=None):
    """Resolve user-space directories (overrideable in tests)."""
    h = os.path.expanduser(home or "~")
    app = os.path.abspath(app_dir or HERE)
    cfg = os.path.abspath(config_dir or hostos.config_dir())
    if sys.platform == "darwin":
        logs = os.path.join(h, "Library", "Logs", "shiel")
    elif sys.platform == "win32":
        logs = os.path.join(os.environ.get("LOCALAPPDATA", os.path.join(h, "AppData", "Local")), "Shiel", "logs")
    else:
        logs = os.path.join(h, ".local", "state", "shiel", "logs")
    return {
        "home": h,
        "app_dir": app,
        "config_dir": cfg,
        "bin_dir": os.path.join(app, "bin"),
        "node_dir": os.path.join(app, "node"),
        "runtimes_dir": os.path.join(app, "runtimes"),
        "engines_dir": os.path.join(app, "engines"),
        "models_dir": os.path.join(app, "models"),
        "local_bin": os.path.join(h, ".local", "bin"),
        "logs_dir": logs,
        "launch_agents": os.path.join(h, "Library", "LaunchAgents"),
        "systemd_user": os.path.join(h, ".config", "systemd", "user"),
        "qwen_home": os.path.join(h, ".config", "qwen-code"),
        "qwen_prefix": os.path.join(h, ".local", "share", "qwen-code"),
        "comfy_dir": os.path.join(h, "ComfyUI"),
        "comfy_shared": os.path.join(h, "ComfyUI-Shared"),
    }


def _write_secret_file(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    if sys.platform != "win32":
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, 0o600)
    else:
        with open(tmp, "w", encoding="utf-8") as f:
            f.write(text)
    os.replace(tmp, path)


def _write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, indent=2, ensure_ascii=False)
        f.write("\n")
    os.replace(tmp, path)


# Written into folders the wizard installs (Qwen Code, ComfyUI); `shiel uninstall` (shiel/ops/uninstaller.py, same
# name) removes such a folder only when it holds this file. Kept here: Shiel Desktop bundles this module alone.
INSTALL_MARKER = ".installed-by-shiel"


def _mark_installed_by_shiel(*dirs):
    for d in dirs:
        try:
            with open(os.path.join(d, INSTALL_MARKER), "w", encoding="utf-8") as f:
                f.write("Installed by Shiel's setup wizard; `shiel uninstall` removes this folder.\n")
        except OSError:
            pass


def _read_json(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {} if default is None else default


def normalize_searx_url(url):
    """A SearXNG address the way shiel/chat/tools.py calls it (http or https, path ending in /search), or "" if it
    isn't one. "http://host:8888" and "http://host:8888/" both become "http://host:8888/search"."""
    try:
        parts = urllib.parse.urlsplit(str(url or "").strip())
    except ValueError:
        return ""
    if parts.scheme.lower() not in ("http", "https") or not parts.hostname:
        return ""
    path = parts.path.rstrip("/")
    if not path.endswith("/search"):
        path += "/search"
    return urllib.parse.urlunsplit((parts.scheme.lower(), parts.netloc, path, "", ""))


def merge_qwen_settings(path, model_id, base_url, env_key="SHIEL_MODEL_KEY"):
    """Points Qwen Code's settings.json at Shiel's model: an OpenAI-style provider entry (key read from the
    env_key variable, which deploy/shiel-code.sh exports), selected as the model, with the openai auth
    type. Merges into an existing file: other keys and providers stay; an entry with the same id is
    updated in place. A file that doesn't parse is left for the user to fix (RuntimeError)."""
    doc = {}
    if os.path.exists(path):
        try:
            with open(path, encoding="utf-8") as f:
                doc = json.load(f)
        except (OSError, ValueError) as e:
            raise RuntimeError(f"{path} isn't valid JSON ({e}); fix or remove it, then retry") from None
        if not isinstance(doc, dict):
            raise RuntimeError(f"{path} isn't a JSON object; fix or remove it, then retry")
    base = str(base_url or "").rstrip("/")
    entry = {"id": model_id, "name": "Shiel", "baseUrl": base if base.endswith("/v1") else base + "/v1",
             "envKey": env_key}
    sec = doc["security"] if isinstance(doc.get("security"), dict) else {}
    auth = sec["auth"] if isinstance(sec.get("auth"), dict) else {}
    doc["security"] = dict(sec, auth=dict(auth, selectedType="openai"))
    mp = doc["modelProviders"] if isinstance(doc.get("modelProviders"), dict) else {}
    olist = [e for e in mp.get("openai") or [] if isinstance(e, dict)] if isinstance(mp.get("openai"), list) else []
    i = next((n for n, e in enumerate(olist) if e.get("id") == model_id), None)
    if i is None:
        olist.append(entry)
    else:
        olist[i] = dict(olist[i], **entry)
    doc["modelProviders"] = dict(mp, openai=olist)
    model = doc["model"] if isinstance(doc.get("model"), dict) else {}
    doc["model"] = dict(model, name=model_id)
    _write_json(path, doc)
    return doc


def _http_json(url, headers=None, timeout=20, catalog=None):
    if catalog and not setup_plan.check_allowed_url(url, catalog):
        raise ValueError(f"Refusing request to non-allowlisted host: {url}")
    hdrs = {"User-Agent": USER_AGENT, "Accept": "application/json", **(headers or {})}
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8", errors="replace"))


# ------------------------------------------------------------------ Automatic retry & plain-language errors

GB = 1024 ** 3
DISK_MARGIN_BYTES = GB
RETRY_ATTEMPTS = 6
RETRY_DELAYS = (2, 4, 8, 16, 32)


def _sleep(seconds):
    """Wait between retries. Tests patch this."""
    time.sleep(seconds)


_retry_ctx = threading.local()   # .notify(msg) is set per install thread to show "Trying again in..." notes


class SetupError(RuntimeError):
    """A step failure with a known kind ("network" | "disk" | "port" | "engine" | "busy" | "other")."""
    kind = "other"

    def __init__(self, message, kind=None, need_gb=None, plain=None):
        super().__init__(message)
        if kind:
            self.kind = kind
        self.need_gb = need_gb
        self.plain = plain   # shown instead of the generic text for this kind (e.g. the exact apt command)


class DiskSpaceError(SetupError):
    kind = "disk"


class DownloadInterrupted(ConnectionError):
    """The connection closed before the whole file arrived. The .part file is kept to resume."""


def _is_rate_limited(exc):
    if not isinstance(exc, urllib.error.HTTPError):
        return False
    try:
        hdrs = exc.headers or {}
        if str(hdrs.get("X-RateLimit-Remaining", "")).strip() == "0" or hdrs.get("Retry-After"):
            return True
    except Exception:
        pass
    return "rate limit" in str(exc).lower()


def _is_busy_http(exc):
    return isinstance(exc, urllib.error.HTTPError) and (
        exc.code == 429 or exc.code >= 500 or (exc.code == 403 and _is_rate_limited(exc)))


def is_retryable(exc):
    """True for dropped connections, timeouts, HTTP 429/5xx and rate limits; never for 404, other 403,
    disk errors or checksum mismatches."""
    if isinstance(exc, SetupError):
        return False
    if isinstance(exc, urllib.error.HTTPError):
        return _is_busy_http(exc)
    if isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException)):
        return True
    if isinstance(exc, OSError):
        return getattr(exc, "errno", None) not in (errno.ENOSPC, errno.EACCES, errno.EPERM, errno.ENOENT, errno.EROFS)
    return False


def with_retries(fn, attempts=RETRY_ATTEMPTS, delays=RETRY_DELAYS, notify=None, log=None):
    """Call `fn()`, retrying retryable failures with 2, 4, 8, 16, 32 s backoff (6 attempts)."""
    notify = notify or getattr(_retry_ctx, "notify", None)
    log = log or getattr(_retry_ctx, "log", None)
    for attempt in range(1, attempts + 1):
        try:
            return fn()
        except Exception as e:
            if attempt >= attempts or not is_retryable(e):
                raise
            delay = delays[min(attempt - 1, len(delays) - 1)]
            busy = _is_busy_http(e)
            lead = "The download site is busy." if busy else "Connection lost."
            msg = f"{lead} Trying again in {delay} s ({attempt + 1} of {attempts})"
            if notify:
                try:
                    notify(msg)
                except Exception:
                    pass
            if log:
                try:
                    log(f"  {msg}: {e}")
                except Exception:
                    pass
            _sleep(delay)
            if notify:
                try:
                    notify("")
                except Exception:
                    pass


def _http_json_retry(url, headers=None, timeout=20, catalog=None):
    """_http_json with automatic retry; used for the lookups an install makes."""
    return with_retries(lambda: _http_json(url, headers=headers, timeout=timeout, catalog=catalog))


def _http_text(url, catalog=None, timeout=20):
    return with_retries(lambda: engine_bench._http_text(url, catalog=catalog, timeout=timeout))


_http_json._shiel_real = True
_http_json_retry._shiel_real = True


def _chain(exc):
    seen = []
    while exc is not None and exc not in seen and len(seen) < 8:
        seen.append(exc)
        exc = exc.__cause__ or exc.__context__
    return seen


def _rc_ok(r):
    rc = getattr(r, "returncode", 0)
    return not isinstance(rc, int) or rc == 0


def _cmd_text(*results):
    for r in results:
        if not _rc_ok(r):
            out = getattr(r, "stderr", "") or getattr(r, "stdout", "") or ""
            if isinstance(out, bytes):
                out = out.decode("utf-8", "replace")
            return (str(out).strip()[-200:] or f"exit code {getattr(r, 'returncode', '?')}")
    return ""


def _port_in_use(host, port, timeout=1.0):
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def _answers_json(url, timeout=3.0):
    """True when `url` answers with JSON (Shiel's web app and the model server both do)."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(url, timeout=timeout) as r:
            json.loads(r.read(1024 * 1024).decode("utf-8", errors="replace"))
            return True
    except urllib.error.HTTPError as e:
        return e.code in (401, 403)   # protected, but a real app
    except Exception:
        return False


# ------------------------------------------------------------------ port choice

DEFAULT_WEB_PORT = 8090
DEFAULT_MODEL_PORT = 8080
PORT_SPAN = 10                         # 8090..8099 for the web app, 8080..8089 for the model server
RESERVED_PORTS = (8081, 8188, 8888, 4170)   # the model API proxy, ComfyUI, SearXNG, Qwen Code


def _can_bind(host, port):
    """True when `host:port` can be bound right now (the address Shiel will actually listen on)."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    s = socket.socket(family, socket.SOCK_STREAM)
    try:
        if os.name != "nt":   # on Windows SO_REUSEADDR would let a second program share a live port
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind((host, int(port)))
        return True
    except OSError:
        return False
    finally:
        s.close()


def pick_free_port(preferred, *, host="127.0.0.1", span=PORT_SPAN, skip=(), can_bind=None, is_ours=None):
    """The first usable port in `preferred .. preferred+span-1`, or None when every one is taken.

    `preferred` is used even when busy if `is_ours(port)` says Shiel itself holds it (a re-run or a
    restart). Ports in `skip` belong to other Shiel services and are never picked."""
    can_bind = can_bind or _can_bind
    for port in range(int(preferred), min(int(preferred) + int(span), 65536)):
        if port in skip:
            continue
        if can_bind(host, port):
            return port
        if port == int(preferred) and is_ours and is_ours(port):
            return port
    return None


def _loopback_port(url, default):
    try:
        sp = urllib.parse.urlsplit(url or "")
        if sp.hostname in ("127.0.0.1", "localhost", "::1") and sp.port:
            return sp.port
    except ValueError:
        pass
    return default


def model_port(stack):
    """The port Shiel's own model server listens on: the port in stack.json's upstream URL, else 8080."""
    return _loopback_port((stack or {}).get("upstream"), DEFAULT_MODEL_PORT)


def resolve_ports(config_dir, managed, *, can_bind=None, web_is_ours=None, model_is_ours=None,
                  web_base=None, model_base=None, span=PORT_SPAN):
    """Pick the web app and model server ports, moving to the next free one when the usual is busy.

    Starts from the ports already in webui.json / stack.json (so a re-run keeps them), else 8090 and
    8080. Returns {"web", "model" (None unless `managed`), "notes": [plain sentences]}.
    Raises SetupError(kind="port") when none in a range is free."""
    cfg = _read_json(os.path.join(config_dir, "webui.json"), {})
    stack = _read_json(os.path.join(config_dir, "stack.json"), {})
    try:
        web_pref = int(web_base or cfg.get("port") or DEFAULT_WEB_PORT)
    except (TypeError, ValueError):
        web_pref = DEFAULT_WEB_PORT
    model_pref = int(model_base or model_port(stack))
    notes = []
    web = pick_free_port(web_pref, span=span, skip=RESERVED_PORTS, can_bind=can_bind, is_ours=web_is_ours)
    if web is None:
        raise SetupError(f"Every port from {web_pref} to {web_pref + span - 1} (Shiel's web app) is used by another program",
                         kind="port")
    if web != web_pref:
        notes.append(f"Port {web_pref} was busy, so Shiel uses {web}.")
    model = None
    if managed:
        model = pick_free_port(model_pref, span=span, skip=RESERVED_PORTS + (web,), can_bind=can_bind,
                               is_ours=model_is_ours)
        if model is None:
            raise SetupError(f"Every port from {model_pref} to {model_pref + span - 1} (the model server) is used by another program",
                             kind="port")
        if model != model_pref:
            notes.append(f"Port {model_pref} was busy, so the assistant uses {model}.")
    return {"web": web, "model": model, "notes": notes}


def friendly_error(exc, item=None):
    """Return (errKind, plain message, raw detail) for a failed step.

    The plain message is free of jargon and ends with one obvious next step."""
    raw = (str(exc) or exc.__class__.__name__).strip()
    chain = _chain(exc)
    kind, need, plain = "other", None, None
    for e in chain:
        if isinstance(e, SetupError):
            kind, need, plain = e.kind, e.need_gb, getattr(e, "plain", None)
            break
        if isinstance(e, OSError) and getattr(e, "errno", None) == errno.ENOSPC:
            kind = "disk"
            break
        if _is_busy_http(e):
            kind = "busy"
            break
        if isinstance(e, urllib.error.HTTPError):
            continue   # a real answer such as 404: not a connection problem
        if isinstance(e, (urllib.error.URLError, TimeoutError, ConnectionError, http.client.HTTPException)):
            kind = "network"
            break
    else:
        low = raw.lower()
        if "rate limit" in low:
            kind = "busy"
        elif any(w in low for w in ("timed out", "connection", "name or service", "network is unreachable", "temporary failure")):
            kind = "network"
    if kind == "network":
        msg = ("The download stopped because the internet connection dropped. Check your Wi-Fi, then press "
               "Try again. It picks up where it stopped.")
    elif kind == "busy":
        msg = "The download site is busy right now. Wait a minute, then press Try again."
    elif kind == "disk":
        if need:
            msg = f"This computer is out of free space. Free up about {need:g} GB, then press Try again."
        else:
            msg = "This computer is out of free space. Free up some space, then press Try again."
    elif kind == "port":
        msg = "Another app is using what Shiel needs to start. Restart your computer, then press Try again."
    elif kind == "engine":
        msg = ("Shiel's AI engine didn't start on this computer. Press Try again. If it fails again, "
               "choose a smaller model.")
    else:
        msg = "This step didn't finish. Press Try again."
    if plain:
        msg = plain
    return kind, msg, raw


# ------------------------------------------------------------------ GitHub & Hugging Face resolution

class CudaRuntimeUnavailable(RuntimeError):
    """A CUDA llama.cpp build has no CUDA runtime libraries to go with it."""


def match_release_asset(assets, patterns):
    """Find the first release asset matching any regex in `patterns` (priority order)."""
    for pat in patterns:
        rx = re.compile(pat, re.I)
        for a in assets or []:
            name = a.get("name") or ""
            if rx.search(name):
                return a
    return None


def resolve_llama_release(target, catalog, fetch_json=_http_json):
    """Look up the newest ggml-org/llama.cpp GitHub release asset for `target` (plus companion cudart)."""
    lc = catalog["llama_cpp"]
    repo = lc["repo"]
    t_info = lc["targets"].get(target)
    if not t_info:
        raise RuntimeError(f"Unsupported llama.cpp target: {target}")
    try:
        rel = engine_bench.resolve_github_release(
            repo,
            t_info["patterns"],
            catalog,
            fetch_json,
            fallback_tag=lc.get("fallback_tag", "b13043"),
            extra_patterns=t_info.get("cudart_patterns"),
            fetch_text=_http_text if getattr(fetch_json, "_shiel_real", False) else None,
        )
    except Exception as e:
        raise RuntimeError(f"Could not find a prebuilt llama.cpp archive for {target}: {e}") from e
    if "extra" in rel:
        rel["cudart"] = rel.pop("extra")
    return rel


def parse_node_shasums(text, filename):
    """Extract the expected SHA-256 hex digest for `filename` from Node.js SHASUMS256.txt."""
    for line in (text or "").splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[1].lstrip("*") == filename and len(parts[0]) == 64:
            return parts[0].lower()
    return None


def resolve_node_release(os_kind, arch, catalog, fetch_text=None):
    """Return `{version, name, url, sha256}` for official standalone Node.js LTS."""
    nc = (catalog or {}).get("node") or {}
    ver = nc.get("version", "22.14.0")
    base = (nc.get("base_url") or f"https://nodejs.org/dist/v{ver}").rstrip("/")
    targets = nc.get("targets") or {}
    key = f"{os_kind}-{arch}"
    # Prefer .tar.gz on macOS or when lzma module is unavailable.
    if os_kind == "linux":
        try:
            import lzma  # noqa: F401, PLC0415
            name = targets.get(key) or targets.get(key + "-gz")
        except ImportError:
            name = targets.get(key + "-gz") or targets.get(key)
    else:
        name = targets.get(key)
    if not name:
        raise RuntimeError(f"No bundled Node.js archive configured for {key}")
    url = f"{base}/{name}"
    sha = None
    sums_url = f"{base}/SHASUMS256.txt"
    if fetch_text:
        try:
            sha = parse_node_shasums(fetch_text(sums_url), name)
        except Exception:
            sha = None
    else:
        try:
            if not catalog or setup_plan.check_allowed_url(sums_url, catalog):
                req = urllib.request.Request(sums_url, headers={"User-Agent": USER_AGENT})
                with urllib.request.urlopen(req, timeout=20) as r:
                    sha = parse_node_shasums(r.read().decode("utf-8", errors="replace"), name)
        except Exception:
            sha = None
    return {"version": ver, "name": name, "url": url, "sha256": sha}


def select_gguf_files(tree_entries, quant):
    """From HF `/api/models/<repo>/tree/main` entries, pick GGUF file(s) matching `quant`.

    Handles both single-file GGUFs and split GGUFs (`*-00001-of-00002.gguf`).
    """
    ggufs = [
        e for e in (tree_entries or [])
        if e.get("type") == "file"
        and str(e.get("path") or "").lower().endswith(".gguf")
        and "mmproj" not in str(e.get("path") or "").lower()
    ]
    q_norm = re.escape(quant).replace("_", "[_-]?")
    rx = re.compile(rf"(?:^|[-_.]){q_norm}(?:[-_.]|\.gguf$)", re.I)
    matched = [e for e in ggufs if rx.search(os.path.basename(e["path"]))]
    if not matched:
        # Fallback: loose substring match (e.g., Q4_K_M -> q4_k)
        short = quant.split("_")[0].lower()
        matched = [e for e in ggufs if short in os.path.basename(e["path"]).lower()]
    if not matched:
        return []

    # Check if matched contains split shards vs single files
    split_rx = re.compile(r"^(.*)-(\d{5})-of-(\d{5})\.gguf$", re.I)
    singles = [e for e in matched if not split_rx.match(os.path.basename(e["path"]))]
    if singles:
        # Prefer exact case-insensitive quant token, smallest path depth
        singles.sort(key=lambda e: (e["path"].count("/"), len(e["path"])))
        chosen = [singles[0]]
    else:
        # Group split shards by stem and take the first complete stem
        groups = {}
        for e in matched:
            m = split_rx.match(os.path.basename(e["path"]))
            if m:
                groups.setdefault(m.group(1), []).append(e)
        best_stem = sorted(groups.keys(), key=len)[0]
        chosen = sorted(groups[best_stem], key=lambda e: e["path"])

    out = []
    for e in chosen:
        lfs = e.get("lfs") or {}
        out.append({
            "path": e["path"],
            "size": int(lfs.get("size") or e.get("size") or 0),
            "sha256": lfs.get("oid") if len(str(lfs.get("oid") or "")) == 64 else None,
        })
    return out


def select_mmproj_file(tree_entries):
    """Pick the best mmproj GGUF file (preferring F16/BF16) from HF tree entries."""
    cands = [
        e for e in (tree_entries or [])
        if e.get("type") == "file"
        and str(e.get("path") or "").lower().endswith(".gguf")
        and "mmproj" in str(e.get("path") or "").lower()
    ]
    if not cands:
        return None
    def rank(e):
        p = e["path"].lower()
        return (0 if "f16" in p or "bf16" in p else 1, p.count("/"), len(p))
    cands.sort(key=rank)
    e = cands[0]
    lfs = e.get("lfs") or {}
    return {
        "path": e["path"],
        "size": int(lfs.get("size") or e.get("size") or 0),
        "sha256": lfs.get("oid") if len(str(lfs.get("oid") or "")) == 64 else None,
    }


# GGUF header reads for exact memory fit. Cached per (repo, file) for the life of the process.
_GGUF_CACHE = {}
_GGUF_CACHE_LOCK = threading.Lock()
GGUF_HEADER_STEPS = (64 * 1024, 512 * 1024, 2 * 1024 * 1024)
GGUF_HEADER_BUDGET_S = 3.0


def _http_range(url, start, end, headers=None, timeout=3.0, catalog=None):
    """GET bytes [start, end] of `url` (inclusive). Returns at most end-start+1 bytes."""
    if catalog and not setup_plan.check_allowed_url(url, catalog):
        raise ValueError(f"Refusing request to non-allowlisted host: {url}")
    hdrs = {"User-Agent": USER_AGENT, "Range": f"bytes={start}-{end}", **(headers or {})}
    opener = urllib.request.build_opener(_AllowedRedirectHandler(catalog))
    with opener.open(urllib.request.Request(url, headers=hdrs), timeout=timeout) as r:
        status = getattr(r, "status", 200)
        if status == 200 and start > 0:
            # Range ignored: discard the prefix we already have.
            r.read(start)
        return r.read(end - start + 1)


def fetch_gguf_facts(repo, path, catalog, token="", file_bytes=0, bpw=None, fetch_range=None,
                     budget_s=GGUF_HEADER_BUDGET_S):
    """Read the GGUF metadata at the start of `repo`/`path` on Hugging Face and derive fit facts.

    Fetches a 64 KB prefix and grows it (512 KB, 2 MB) only if the metadata runs longer,
    stopping at the tokenizer section. Returns `gguf_header.model_facts()` output, or None on
    any failure or when the time budget runs out. Results are cached in-process.
    """
    path = gguf_header.first_shard(path)
    key = (repo.lower(), path)
    with _GGUF_CACHE_LOCK:
        if key in _GGUF_CACHE:
            return _GGUF_CACHE[key]
    fetch_range = fetch_range or _http_range
    url = f"https://huggingface.co/{repo}/resolve/main/{urllib.parse.quote(path)}"
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    deadline = time.monotonic() + budget_s
    buf = b""
    facts = None
    try:
        for size in GGUF_HEADER_STEPS:
            left = deadline - time.monotonic()
            if left <= 0.05:
                break
            if len(buf) < size:
                more = fetch_range(url, len(buf), size - 1, headers=headers, timeout=min(3.0, left), catalog=catalog)
                if not more:
                    break
                buf += more
            try:
                res = gguf_header.parse_metadata(buf, stop=gguf_header.default_stop)
            except gguf_header.NeedMore:
                if len(buf) < size:   # server returned less than asked: the file is that short
                    break
                continue
            facts = gguf_header.model_facts(res["kv"], file_bytes=file_bytes, bpw=bpw)
            break
    except Exception:
        facts = None
    if facts is not None:
        with _GGUF_CACHE_LOCK:
            _GGUF_CACHE[key] = facts
    return facts


def _local_gguf_info(path, catalog):
    """A GGUF file already on disk, described like an HF repo listing (one quant), or None.

    Lets the wizard's existing "hf_repo" check read exact fit facts for a local-only pick
    (e.g. an Ollama blob) without a new endpoint. Only absolute paths to existing files
    are considered, and only the GGUF metadata (at most 2 MB) is read.
    """
    p = str(path or "").strip()
    if not p or not (os.path.isabs(p) or re.match(r"^[A-Za-z]:[\\/]", p)):
        return None
    p = os.path.normpath(p)
    if not os.path.isfile(p):
        return None
    try:
        with open(p, "rb") as f:
            if f.read(4) != gguf_header.MAGIC:
                return None
    except OSError:
        return None
    quant = setup_plan.quant_from_name(p) or ""
    bpw = next((x.get("bpw") for x in catalog.get("quants") or [] if x["q"] == quant), None) or 4.85
    facts = gguf_header.read_local_facts(p, bpw=bpw)
    size = (gguf_header._split_total(p) if gguf_header.is_split_shard(p) else 0) or os.path.getsize(p)
    q = quant or "LOCAL"
    return {
        "repo": "", "local": True, "path": p, "vision": False, "mmproj": None,
        "quants": {q: {"files": [{"path": os.path.basename(p), "size": size, "sha256": None}],
                       "gb": round(size / (1024 ** 3), 2), "bytes": size}},
        "gguf": dict(facts, headerFrom=p, headerQuant=q) if facts else None,
    }


def list_hf_repo_quants(repo, catalog, token="", fetch_json=_http_json, fetch_range=None, read_header=True):
    """Inspect a Hugging Face GGUF repository and summarize available quants & vision support.

    With `read_header`, also reads one GGUF file's metadata (64 KB range request, 3 s budget)
    and returns its exact memory facts under "gguf" (None if that fails).
    """
    local = _local_gguf_info(repo, catalog)
    if local is not None:
        return local
    repo = repo.strip().strip("/")
    if repo.startswith("https://huggingface.co/"):
        repo = repo[len("https://huggingface.co/"):].strip("/")
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    url = f"https://huggingface.co/api/models/{repo}/tree/main?recursive=true"
    entries = fetch_json(url, headers=headers, catalog=catalog)
    quants = {}
    for q in [x["q"] for x in catalog.get("quants") or []]:
        files = select_gguf_files(entries, q)
        if files:
            total = sum(f["size"] for f in files)
            quants[q] = {"files": files, "gb": round(total / (1024 ** 3), 2), "bytes": total}
    mmproj = select_mmproj_file(entries)
    gguf = None
    if read_header and quants:
        # Architecture metadata is the same in every quant; read the usual one if present.
        q = "Q4_K_M" if "Q4_K_M" in quants else next(iter(quants))
        bpw = next((x.get("bpw") for x in catalog.get("quants") or [] if x["q"] == q), None)
        first = quants[q]["files"][0]
        gguf = fetch_gguf_facts(repo, first["path"], catalog, token=token,
                                file_bytes=quants[q]["bytes"], bpw=bpw, fetch_range=fetch_range)
        if gguf is not None:
            gguf = dict(gguf, headerFrom=first["path"], headerQuant=q)
    return {"repo": repo, "quants": quants, "vision": mmproj is not None, "mmproj": mmproj, "gguf": gguf}


def resolve_hf_download(repos, quant, catalog, token="", want_mmproj=False, fetch_json=_http_json):
    """Try `repos` in order until one yields matching GGUF file(s) (or mmproj)."""
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    last_err = None
    for repo in repos:
        if not repo:
            continue
        url = f"https://huggingface.co/api/models/{repo}/tree/main?recursive=true"
        try:
            entries = fetch_json(url, headers=headers, catalog=catalog)
        except Exception as e:
            last_err = e
            continue
        if want_mmproj:
            mm = select_mmproj_file(entries)
            if mm:
                mm["repo"] = repo
                mm["url"] = f"https://huggingface.co/{repo}/resolve/main/{urllib.parse.quote(mm['path'])}"
                return [mm]
        else:
            files = select_gguf_files(entries, quant)
            if files:
                for f in files:
                    f["repo"] = repo
                    f["url"] = f"https://huggingface.co/{repo}/resolve/main/{urllib.parse.quote(f['path'])}"
                return files
    raise RuntimeError(f"Could not find {'mmproj' if want_mmproj else quant} GGUF in {', '.join(r for r in repos if r)}: {last_err or 'no matching file'}")


# ------------------------------------------------------------------ Resumable download & safe extraction

def _sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


class _AllowedRedirectHandler(urllib.request.HTTPRedirectHandler):
    def __init__(self, catalog):
        super().__init__()
        self.catalog = catalog

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if self.catalog and not setup_plan.check_allowed_url(newurl, self.catalog):
            raise urllib.error.HTTPError(newurl, 403, f"Redirect to non-allowlisted host: {newurl}", headers, fp)
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        # Drop Authorization header when redirecting to a different host (e.g. HF -> CDN)
        if new_req is not None:
            orig_host = urllib.parse.urlsplit(req.full_url).hostname
            dest_host = urllib.parse.urlsplit(newurl).hostname
            if orig_host != dest_host and "Authorization" in new_req.headers:
                del new_req.headers["Authorization"]
        return new_req


def _free_bytes(path):
    d = path
    while d and not os.path.isdir(d):
        parent = os.path.dirname(d)
        if parent == d:
            break
        d = parent
    return shutil.disk_usage(d or ".").free


def download_file(url, dest, expected_sha256=None, token="", on_progress=None, catalog=None, timeout=60):
    """Download `url` to `dest` with HTTP Range resume, SHA-256 verification and automatic retry.

    A dropped connection (including one that closes early) keeps the `.part` file and is retried
    up to 6 times, each time resuming from what is already on disk."""
    return with_retries(lambda: _download_once(url, dest, expected_sha256, token, on_progress, catalog, timeout))


def _download_once(url, dest, expected_sha256=None, token="", on_progress=None, catalog=None, timeout=60):
    if catalog and not setup_plan.check_allowed_url(url, catalog):
        raise ValueError(f"Refusing download from non-allowlisted host: {url}")
    os.makedirs(os.path.dirname(dest), exist_ok=True)

    # Already complete and verified?
    if os.path.isfile(dest) and os.path.getsize(dest) > 0:
        if not expected_sha256 or _sha256_file(dest).lower() == expected_sha256.lower():
            if on_progress:
                on_progress(1.0)
            return dest

    part = dest + ".part"
    offset = os.path.getsize(part) if os.path.isfile(part) else 0
    headers = {"User-Agent": USER_AGENT}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if offset > 0:
        headers["Range"] = f"bytes={offset}-"

    opener = urllib.request.build_opener(_AllowedRedirectHandler(catalog))
    req = urllib.request.Request(url, headers=headers)
    try:
        resp = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        if e.code == 416 and offset > 0:
            # Server says range not satisfiable -> file may already be complete
            if expected_sha256 and _sha256_file(part).lower() != expected_sha256.lower():
                os.remove(part)
                return _download_once(url, dest, expected_sha256=expected_sha256, token=token,
                                      on_progress=on_progress, catalog=catalog, timeout=timeout)
            os.replace(part, dest)
            if on_progress:
                on_progress(1.0)
            return dest
        raise

    with resp:
        status = getattr(resp, "status", 200)
        if status == 206:
            mode = "ab"
            total = offset + int(resp.headers.get("Content-Length") or 0)
        else:
            mode = "wb"
            offset = 0
            total = int(resp.headers.get("Content-Length") or 0)

        done = offset
        if total > 0:
            remaining = max(0, total - done)
            try:
                free = _free_bytes(os.path.dirname(dest))
            except OSError:
                free = None
            if free is not None and free < remaining + DISK_MARGIN_BYTES:
                need = (remaining + DISK_MARGIN_BYTES - free) / GB
                raise DiskSpaceError(
                    f"Not enough free disk space for {os.path.basename(dest)}: need {remaining / GB:.1f} GB "
                    f"plus 1 GB spare, {free / GB:.1f} GB free", need_gb=round(max(0.1, need), 1))
        try:
            with open(part, mode) as f:
                while True:
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    f.write(chunk)
                    done += len(chunk)
                    if on_progress and total > 0:
                        on_progress(min(0.99, done / total))
        except OSError as e:
            if getattr(e, "errno", None) == errno.ENOSPC:
                raise DiskSpaceError(f"Disk full while writing {os.path.basename(dest)}: {e}",
                                     need_gb=round(max(0.1, (max(0, total - done) + DISK_MARGIN_BYTES) / GB), 1)) from e
            raise

    if total > 0 and done < total:
        # http.client does not raise when the server closes early: keep the .part and let the retry resume
        raise DownloadInterrupted(
            f"Connection closed early: received {done} of {total} bytes of {os.path.basename(dest)}")

    if expected_sha256:
        actual = _sha256_file(part)
        if actual.lower() != expected_sha256.lower():
            os.remove(part)
            raise RuntimeError(f"Checksum mismatch for {os.path.basename(dest)} (expected {expected_sha256[:12]}…, got {actual[:12]}…)")

    os.replace(part, dest)
    if on_progress:
        on_progress(1.0)
    return dest


def extract_archive(archive_path, dest_dir):
    """Safely extract a .zip or .tar.gz archive into `dest_dir`, blocking path traversal."""
    os.makedirs(dest_dir, exist_ok=True)
    real_dest = os.path.realpath(dest_dir)
    extracted = []

    if archive_path.endswith(".zip"):
        with zipfile.ZipFile(archive_path, "r") as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                target = os.path.realpath(os.path.join(dest_dir, info.filename))
                if not target.startswith(real_dest + os.sep):
                    raise RuntimeError(f"Blocked unsafe zip path: {info.filename}")
                os.makedirs(os.path.dirname(target), exist_ok=True)
                with zf.open(info) as src, open(target, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                extracted.append(target)
    else:
        # Links come after the regular files so their targets exist. Linux release tarballs (llama.cpp,
        # the CUDA runtime, Node.js) ship `libfoo.so.1 -> libfoo.so.1.2.3` and `bin/npm -> ../lib/...`;
        # the binaries load the short names, so dropping links leaves them unable to start.
        links = []
        with tarfile.open(archive_path, "r:*") as tf:
            for member in tf.getmembers():
                if not (member.isfile() or member.issym() or member.islnk()):
                    continue
                # Resolve the parent only: a link member's own path must not be followed.
                target = os.path.join(os.path.realpath(os.path.dirname(os.path.join(dest_dir, member.name))),
                                      os.path.basename(member.name))
                if not target.startswith(real_dest + os.sep):
                    raise RuntimeError(f"Blocked unsafe tar path: {member.name}")
                if not member.isfile():
                    links.append((member, target))
                    continue
                os.makedirs(os.path.dirname(target), exist_ok=True)
                src = tf.extractfile(member)
                if src is not None:
                    with src, open(target, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                    if member.mode & 0o111 and sys.platform != "win32":
                        os.chmod(target, 0o755)
                    extracted.append(target)
        for member, target in links:
            if member.issym():
                if os.path.isabs(member.linkname):
                    raise RuntimeError(f"Blocked absolute tar link: {member.name} -> {member.linkname}")
                pointee = os.path.realpath(os.path.join(os.path.dirname(target), member.linkname))
            else:   # hard link: linkname is the archive path of the file it shares data with
                pointee = os.path.realpath(os.path.join(dest_dir, member.linkname))
            if not pointee.startswith(real_dest + os.sep):
                raise RuntimeError(f"Blocked unsafe tar link: {member.name} -> {member.linkname}")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if os.path.lexists(target):
                os.remove(target)
            try:
                if not member.issym():
                    raise OSError("hard link")
                os.symlink(member.linkname, target)
            except OSError:   # hard links, and Windows without symlink rights: a plain copy
                if not os.path.isfile(pointee):
                    continue
                shutil.copy2(pointee, target)
            extracted.append(target)
    return extracted


def place_file(src, dst):
    """Copy `src` to `dst`, keeping a symlink whose target sits beside it (`libllama.so.1 ->
    libllama.so.1.1.1`) as a symlink, so flattening an archive into one folder keeps the names a
    binary loads without copying each library three times. Anything else is copied as a file."""
    if os.path.lexists(dst):
        os.remove(dst)
    if os.path.islink(src) and os.sep not in os.readlink(src) and "/" not in os.readlink(src):
        try:
            os.symlink(os.readlink(src), dst)
            return
        except OSError:
            pass
    shutil.copy2(src, dst)


# ------------------------------------------------------------------ Service generators (pure, testable)

def llama_spec_type(exe, paths, run=subprocess.run):
    """"ngram-mod" when this llama-server build has it, else "".

    It guesses the next tokens from text already in the chat, so rewriting code or quoting a file comes out
    much faster. It needs no draft model and the output is checked token by token. Builds without it exit on
    the flag, so ask the binary first.
    """
    env = dict(os.environ)
    if engine_bench and sys.platform.startswith("linux"):
        ld = engine_bench._merge_ld_library_path(paths, extra_dirs=[os.path.dirname(exe)])
        if ld:
            env["LD_LIBRARY_PATH"] = ld
    try:
        out = run([exe, "--help"], capture_output=True, text=True, errors="replace", timeout=30, env=env)
    except (OSError, subprocess.SubprocessError):
        return ""
    return "ngram-mod" if "ngram-mod" in f"{out.stdout}{out.stderr}" else ""


def llama_server_args(stack, paths):
    """Build the command-line argv for managed llama-server."""
    exe = stack.get("llama_bin") or os.path.join(paths["bin_dir"], "llama-server.exe" if sys.platform == "win32" else "llama-server")
    run = stack.get("llama_run") or {}
    args = [
        exe,
        "-m", stack["model_path"],
        "--alias", stack["model_id"],
        "--host", "127.0.0.1",
        "--port", str(model_port(stack)),
        "--api-key-file", os.path.join(paths["config_dir"], "api-key"),
        "--jinja",
        "-fa", "on",
        "-ngl", str(run.get("ngl", 999)),
        "-c", str(run.get("ctx", 65536)),
        "-np", str(run.get("parallel", 2)),
    ]
    if stack.get("mmproj_path"):
        args.extend(["--mmproj", stack["mmproj_path"]])
    if stack.get("lora_path"):
        args.extend(["--lora-scaled", f"{stack['lora_path']}:0"])
    if int(run.get("n_cpu_moe") or 0) > 0:
        args.extend(["--n-cpu-moe", str(int(run["n_cpu_moe"]))])
    kv_type = setup_plan.normalize_kv_type(run.get("kv_type")) or setup_plan.DEFAULT_KV_TYPE
    args.extend(["-ctk", kv_type, "-ctv", kv_type])
    if stack.get("spec_type"):
        args.extend(["--spec-type", stack["spec_type"]])
    return args


def engine_server_spec(stack, paths):
    """Return `{argv, env, working_dir, ...}` for the active managed inference engine (llama, Strata, Basalt, Radiance)."""
    eng = stack.get("engine")
    if isinstance(eng, dict) and eng.get("family"):
        return engine_bench.engine_launch_spec(eng, stack, paths, host="127.0.0.1", port=model_port(stack))
    argv = llama_server_args(stack, paths)
    env = {}
    if sys.platform.startswith("linux"):
        ld = engine_bench._merge_ld_library_path(paths, extra_dirs=[paths["bin_dir"]])
        if ld:
            env["LD_LIBRARY_PATH"] = ld
    return {"argv": argv, "env": env, "working_dir": paths["app_dir"]}


def render_launchd_plist(label, argv, log_path, working_dir=None, env=None):
    """Return XML bytes for a macOS launchd user agent plist."""
    payload = {
        "Label": label,
        "ProgramArguments": list(argv),
        "RunAtLoad": True,
        "KeepAlive": True,
        "StandardOutPath": log_path,
        "StandardErrorPath": log_path,
    }
    if working_dir:
        payload["WorkingDirectory"] = working_dir
    if env:
        payload["EnvironmentVariables"] = dict(env)
    return plistlib.dumps(payload, fmt=plistlib.FMT_XML)


_SYSTEMD_PLAIN_ARG = re.compile(r"[A-Za-z0-9_@+=:,./%$-]+")


def systemd_exec_line(argv):
    """ExecStart= text for `argv`: every argument quoted the way systemd reads it. systemd expands
    `%` specifiers and `$` variables itself, so a literal `%` or `$` in a path is doubled."""
    parts = []
    for a in argv:
        a = str(a).replace("%", "%%").replace("$", "$$")
        if _SYSTEMD_PLAIN_ARG.fullmatch(a):
            parts.append(a)
        else:
            parts.append('"' + a.replace("\\", "\\\\").replace('"', '\\"') + '"')
    return " ".join(parts)


def render_systemd_unit(description, exec_start, working_dir, after=None, env=None, log_path=None):
    """Return text for a Linux systemd *user* service unit.

    `exec_start` is a ready line or an argv list (quoted by systemd_exec_line). `after` names another
    unit to start behind (e.g. "shiel-server.service"); never network-online.target, which a user
    manager does not have. With `log_path`, output is appended there (systemd 240+) so the setup
    wizard and `shiel logs` can read it, as on macOS."""
    if not isinstance(exec_start, str):
        exec_start = systemd_exec_line(exec_start)
    env_lines = "".join(
        'Environment="{}={}"\n'.format(k, str(v).replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%"))
        for k, v in (env or {}).items())
    log_lines = ""
    if log_path and not re.search(r"\s", log_path):
        log_lines = f"StandardOutput=append:{log_path}\nStandardError=append:{log_path}\n"
    after_line = f"After={after}\n" if after else ""
    return (
        f"[Unit]\n"
        f"Description={description}\n"
        f"{after_line}\n"
        f"[Service]\n"
        f"WorkingDirectory={working_dir}\n"
        f"{env_lines}"
        f"ExecStart={exec_start}\n"
        f"{log_lines}"
        f"Restart=always\n"
        f"RestartSec=5\n\n"
        f"[Install]\n"
        f"WantedBy=default.target\n"
    )


def systemd_user_env(environ=None, uid=None, isdir=None):
    """Environment for `systemctl --user`. It needs XDG_RUNTIME_DIR to find the user bus; a login
    over plain SSH or `su` often lacks it even though /run/user/<uid> exists."""
    env = dict(os.environ if environ is None else environ)
    if not env.get("XDG_RUNTIME_DIR"):
        run = f"/run/user/{os.getuid() if uid is None else uid}"
        if (isdir or os.path.isdir)(run):
            env["XDG_RUNTIME_DIR"] = run
    return env


def systemd_user_hint(text):
    """A plain sentence for a failed `systemctl --user` call, or "" when the failure isn't a missing user manager."""
    low = (text or "").lower()
    if any(w in low for w in ("failed to connect to bus", "no medium found", "dbus_session_bus_address",
                              "xdg_runtime_dir", "not been booted with systemd",
                              "system has not been booted")):
        return ("there is no systemd user session here (a container, or an SSH login without a desktop "
                "session). Log in on this computer's desktop, or run `loginctl enable-linger $USER` "
                "and log in again")
    return ""


# Shared libraries a llama.cpp build needs from the host, and the Ubuntu/Debian package holding each.
_APT_PACKAGE_FOR_LIB = {
    "libgomp.so.1": "libgomp1",
    "libstdc++.so.6": "libstdc++6",
    "libvulkan.so.1": "libvulkan1",
    "libcurl.so.4": "libcurl4t64",
    "libssl.so.3": "libssl3t64",
    "libcrypto.so.3": "libssl3t64",
    "libnuma.so.1": "libnuma1",            # the bundled ROCm runtime (libhsa-runtime64)
    "libdrm.so.2": "libdrm2",
    "libdrm_amdgpu.so.1": "libdrm-amdgpu1",
    "libelf.so.1": "libelf1t64",
}


def missing_library_error(output):
    """A plain message when `output` (from running a binary) says a shared library is missing, else "".
    Names the apt command for the libraries we know; Shiel never runs sudo itself."""
    libs = re.findall(r"error while loading shared libraries: ([^\s:]+)", output or "")
    if not libs:
        return ""
    lib = libs[0]
    pkg = _APT_PACKAGE_FOR_LIB.get(lib)
    if pkg:
        return (f"Shiel's AI engine needs a system library that this computer doesn't have ({lib}). "
                f"Run: sudo apt install -y {pkg}   Then press Try again.")
    return (f"Shiel's AI engine needs a system library that this computer doesn't have ({lib}). "
            "Install the package that provides it with your package manager, then press Try again.")


def _python_bin(app_dir):
    for rel in ("venv/bin/python", "venv/Scripts/python.exe"):
        cand = os.path.join(app_dir, rel)
        if os.path.isfile(cand):
            return cand
    return sys.executable


# ------------------------------------------------------------------ Shiel runtime (bootstrap) handoff
#
# The wizard can open before Shiel's own venv exists (Shiel Desktop runs setup_server.py on any
# Python 3.11+ while `install.sh --bootstrap-only` / `install.ps1 -BootstrapOnly` runs in the
# background). install.sh/install.ps1 own a portable mkdir lock next to the app dir; we only ever
# observe it, and run the bootstrap script ourselves (which takes the same lock) when needed.

BOOTSTRAP_LOCK_GRACE_S = 15   # a lock dir without a PID file is considered stale after this


def bootstrap_lock_paths(app_dir):
    """(lock_dir, status_file, log_file) — must match LOCK_BASE in install.sh / install.ps1 and setup.rs."""
    app_dir = os.path.abspath(app_dir).rstrip("/\\") or app_dir
    base = os.path.join(os.path.dirname(app_dir), "." + os.path.basename(app_dir) + ".bootstrap")
    return base + ".lock", base + ".status", base + ".log"


def _pid_alive(pid):
    if pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes  # noqa: PLC0415
        k32 = ctypes.windll.kernel32
        h = k32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
        if not h:
            return False
        try:
            code = ctypes.c_ulong()
            if not k32.GetExitCodeProcess(h, ctypes.byref(code)):
                return False
            return code.value == 259  # STILL_ACTIVE
        finally:
            k32.CloseHandle(h)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def bootstrap_in_progress(app_dir, now=None):
    """True while a live install.sh/install.ps1 holds the bootstrap lock for `app_dir`."""
    lock_dir, _, _ = bootstrap_lock_paths(app_dir)
    if not os.path.isdir(lock_dir):
        return False
    try:
        with open(os.path.join(lock_dir, "pid"), encoding="utf-8") as f:
            raw = f.read().strip()
    except OSError:
        raw = ""
    if raw:
        try:
            return _pid_alive(int(raw))
        except ValueError:
            return False
    try:
        age = (now or time.time()) - os.path.getmtime(lock_dir)
    except OSError:
        return False
    return age <= BOOTSTRAP_LOCK_GRACE_S


def read_bootstrap_status(app_dir):
    _, status_file, _ = bootstrap_lock_paths(app_dir)
    try:
        with open(status_file, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def runtime_ready(app_dir):
    """The full Shiel runtime (repo + private venv) is installed and no bootstrap is mid-flight."""
    if not os.path.isfile(os.path.join(app_dir, "server.py")):
        return False
    if not any(os.path.isfile(os.path.join(app_dir, r)) for r in ("venv/bin/python", "venv/Scripts/python.exe")):
        return False
    if bootstrap_in_progress(app_dir):
        return False
    status = read_bootstrap_status(app_dir)
    # Legacy installs have no status file; "running" without a live lock means a crashed bootstrap.
    return not (status.startswith("fail") or status.startswith("running"))


def find_bootstrap_script(app_dir, extra_dirs=()):
    """Locate install.sh (POSIX) / install.ps1 (Windows): $SHIEL_BOOTSTRAP_SCRIPT, bundle, app dir."""
    name = "install.ps1" if sys.platform == "win32" else "install.sh"
    env = os.environ.get("SHIEL_BOOTSTRAP_SCRIPT", "").strip()
    if env and os.path.isfile(env):
        return env
    for d in (*extra_dirs, HERE, os.path.dirname(HERE), app_dir):
        cand = os.path.join(d, name)
        if os.path.isfile(cand):
            return cand
    return None


def bootstrap_command(script, app_dir):
    if script.endswith(".ps1"):
        return ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script,
                "-BootstrapOnly", "-AppDir", app_dir]
    return ["bash", script, "--bootstrap-only", "--app-dir", app_dir]


_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")


def prepare_runtime(app_dir, script, log, popen=None, poll_s=0.5, wait_timeout_s=3 * 3600):
    """Ensure Shiel's repo + venv exist at `app_dir` before steps that need them.

    1. If another process (Shiel Desktop) holds the bootstrap lock, wait for it, relaying its
       "==>" progress lines from the shared log file.
    2. If the runtime is then ready, return. Otherwise (never ran, failed, or crashed) run the
       bootstrap script ourselves and raise with its last output lines if it fails.
    """
    _, _, log_file = bootstrap_lock_paths(app_dir)
    if bootstrap_in_progress(app_dir):
        log("Waiting for Shiel Desktop to finish preparing the Shiel runtime…")
        deadline = time.time() + wait_timeout_s
        pos = 0
        while bootstrap_in_progress(app_dir):
            try:
                with open(log_file, encoding="utf-8", errors="replace") as f:
                    f.seek(pos)
                    chunk = f.read()
                    pos = f.tell()
                for ln in chunk.splitlines():
                    ln = _ANSI_RE.sub("", ln).strip()
                    if ln.startswith("==>"):
                        log("  " + ln[3:].strip())
            except OSError:
                pass
            if time.time() > deadline:
                raise RuntimeError("Timed out waiting for the Shiel runtime to finish installing.")
            time.sleep(poll_s)
    if runtime_ready(app_dir):
        log("  Shiel runtime is ready.")
        return
    prev = read_bootstrap_status(app_dir)
    if prev.startswith("fail"):
        log(f"  Earlier runtime preparation failed ({prev}); trying again.")
    if not script:
        raise RuntimeError("Shiel's bootstrap script (install.sh / install.ps1) was not found next to the wizard.")
    cmd = bootstrap_command(script, app_dir)
    log(f"  Running {os.path.basename(script)} (bootstrap only) for {app_dir}")
    popen = popen or subprocess.Popen
    proc = popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, errors="replace")
    tail = []
    with proc.stdout:
        for raw in proc.stdout:
            ln = _ANSI_RE.sub("", raw).strip()
            if not ln:
                continue
            tail = (tail + [ln])[-8:]
            log("  " + ln)
    rc = proc.wait()
    if rc != 0 or not runtime_ready(app_dir):
        last = next((t for t in reversed(tail) if t), "")
        # install.sh words its own failures for people ("Error: ... Run: sudo apt install -y ..."): show that line.
        plain = last[len("Error:"):].strip() if last.startswith("Error:") else None
        raise SetupError(f"Preparing the Shiel runtime failed (exit {rc})" + (f": {last}" if last else "."),
                         plain=plain)


# ------------------------------------------------------------------ Install runner

LLAMA_MARKER = ".shiel-llama-complete"


PORT_AWARE_KINDS = frozenset({"tailscale_serve", "write_config", "install_services", "health_check",
                              "code_install", "claude_install", "claude_setup"})

DRAWTHINGS_POLL_S = 1.0   # how often a "Download <image model>" step looks at the Draw Things models folder


def drawthings_models_dir(home):
    """The folder draw-things-cli downloads into when it isn't given --models-dir: DRAWTHINGS_MODELS_DIR, else
    Draw Things' own (setup offers Draw Things on macOS only)."""
    env = os.environ.get("DRAWTHINGS_MODELS_DIR")
    if env:
        return os.path.expanduser(env)
    return os.path.join(home, "Library", "Containers", "com.liuliu.draw-things", "Data", "Documents", "Models")


def _folder_bytes(path):
    """Bytes in the files directly inside `path`; 0 before it exists."""
    total = 0
    try:
        entries = list(os.scandir(path))
    except FileNotFoundError:
        return 0
    for e in entries:
        try:
            if e.is_file(follow_symlinks=False):
                total += e.stat(follow_symlinks=False).st_size
        except FileNotFoundError:   # a .partial renamed to its final name between scandir and stat
            continue
    return total


class InstallJob:
    """Executes a `setup_plan.build_plan()` action list in a background thread with SSE updates."""

    def __init__(self, plan, probe, catalog, paths=None, run_cmd=None, fetch_json=None, downloader=None,
                 runtime=None, bench_fn=None, fetch_text=None):
        """`runtime`: when the Shiel repo/venv may not exist yet, a dict {"script": path-or-None,
        optional "prepare": callable(app_dir, script, log)} — prepends a "Prepare Shiel runtime" step
        that waits for (or runs) the bootstrap before any step that needs the venv."""
        self.runtime = runtime
        self.plan = plan
        self.probe = probe
        self.catalog = catalog
        self.paths = paths or default_paths()
        self.run_cmd = run_cmd or subprocess.run
        self.fetch_json = fetch_json or _http_json_retry
        self.downloader = downloader or download_file
        self.bench_fn = bench_fn
        self.fetch_text = fetch_text

        self.lock = threading.Lock()
        self.items = [
            {
                "id": a["id"],
                "kind": a["kind"],
                "what": a["what"],
                "detail": a["detail"],
                "gb": float(a.get("gb") or 0.0),
                "params": a.get("params") or {},
                "state": "wait",
                "p": 0.0,
                "err": "",
                "errDetail": "",
                "errKind": "",
                "note": "",
                "tries": 0,
            }
            for a in plan["actions"]
        ]
        if runtime is not None:
            self.items.insert(0, {
                "id": "runtime", "kind": "runtime", "what": "Prepare Shiel runtime",
                "detail": "Shiel's private Python environment (no admin needed)", "gb": 0.0,
                "params": {}, "state": "wait", "p": 0.0, "err": "", "errDetail": "", "errKind": "",
                "note": "", "tries": 0,
            })
        self.log = []
        self.state_ctx = {}   # shared artifacts produced by earlier steps (llama_bin, model_path, mmproj_path...)
        self.subs = []
        self._running = False
        self._thread = None

    def _stamp(self):
        return time.strftime("%H:%M:%S")

    def _emit(self, event):
        with self.lock:
            subs = list(self.subs)
        for q in subs:
            try:
                q.put_nowait(event)
            except queue.Full:
                pass

    def _log(self, msg):
        line = f"[{self._stamp()}] {msg}"
        with self.lock:
            self.log.append(line)
        self._emit({"type": "log", "line": line})

    def _update_item(self, idx, **patch):
        with self.lock:
            self.items[idx].update(patch)
            item = {k: v for k, v in self.items[idx].items() if k != "params"}
        self._emit({"type": "item", "index": idx, "item": item})

    def snapshot(self):
        with self.lock:
            return {
                "running": self._running,
                "items": [{k: v for k, v in x.items() if k != "params"} for x in self.items],
                "log": list(self.log),
                "access_url": self.plan.get("access_url", "http://127.0.0.1:8090"),
                "ports": {k: v for k, v in (self.state_ctx.get("ports") or {}).items() if k in ("web", "model")},
                "port_notice": " ".join((self.state_ctx.get("ports") or {}).get("notes") or []),
                "done": all(x["state"] == "done" for x in self.items),
                "failed": any(x["state"] == "fail" for x in self.items),
            }

    def subscribe(self):
        q = queue.Queue(maxsize=256)
        with self.lock:
            self.subs.append(q)
        return q

    def unsubscribe(self, q):
        with self.lock:
            if q in self.subs:
                self.subs.remove(q)

    def start(self, from_index=0):
        with self.lock:
            if self._running:
                return False
            self._running = True
        self._thread = threading.Thread(target=self._run_from, args=(from_index,), daemon=True, name="shiel-install")
        self._thread.start()
        return True

    def retry(self, index):
        with self.lock:
            if self._running or index < 0 or index >= len(self.items):
                return False
            self.items[index]["state"] = "wait"
            self.items[index].update(err="", errDetail="", errKind="", note="")
            self.items[index].pop("errNeedGb", None)
            self._running = True
        self._thread = threading.Thread(target=self._run_from, args=(index,), daemon=True, name="shiel-retry")
        self._thread.start()
        return True

    def _run_from(self, start_idx):
        try:
            for i in range(start_idx, len(self.items)):
                if self.items[i]["state"] == "done":
                    continue
                item = self.items[i]
                with self.lock:
                    item.pop("errNeedGb", None)
                self._update_item(i, state="run", err="", errDetail="", errKind="", note="", tries=item["tries"] + 1)
                self._log(f"{item['what']}: {item['detail']}")
                _retry_ctx.notify = lambda msg, i=i: self._update_item(i, note=msg)
                _retry_ctx.log = self._log
                try:
                    self._execute(i, item)
                    self._update_item(i, state="done", p=1.0)
                    self._log("  done")
                except Exception as e:
                    kind, plain, raw = friendly_error(e, item)
                    patch = {"state": "fail", "err": plain, "errDetail": raw, "errKind": kind, "note": ""}
                    need = next((x.need_gb for x in _chain(e) if isinstance(x, SetupError) and x.need_gb), None)
                    if kind == "disk" and need:
                        patch["errNeedGb"] = float(need)
                    self._update_item(i, **patch)
                    self._log(f"error: {raw}")
                    return
                finally:
                    _retry_ctx.notify = None
                    _retry_ctx.log = None
        finally:
            with self.lock:
                self._running = False
            self._emit({"type": "snapshot", "snapshot": self.snapshot()})

    # ------------------------------------------------------------------ step handlers

    def _execute(self, idx, item):
        kind = item["kind"]
        if kind == "noop":
            return
        if kind in PORT_AWARE_KINDS or "upstream" in item["params"]:
            self._ensure_ports()
        p = item["params"]   # after _ensure_ports, which rewrites addresses in place
        handler = getattr(self, f"_do_{kind}", None)
        if not handler:
            raise RuntimeError(f"Unknown install step: {kind}")
        handler(idx, p)

    def _ensure_ports(self):
        """Once per install, before any step that uses a port: pick free ports and put them into the
        remaining steps (addresses, tailscale serve, the saved config)."""
        if "ports" in self.state_ctx:
            return
        config_dir = self.paths["config_dir"]
        managed = any(it["kind"] == "health_check" and it["params"].get("managed_llama") for it in self.items)

        def ours(path):
            return lambda port: _answers_json(f"http://127.0.0.1:{port}{path}")

        ports = resolve_ports(config_dir, managed, web_is_ours=ours("/api/config"), model_is_ours=ours("/v1/models"))
        with self.lock:
            self.state_ctx["ports"] = ports
            urls = {}
            if ports["web"] != DEFAULT_WEB_PORT:
                urls["http://127.0.0.1:8090"] = f"http://127.0.0.1:{ports['web']}"
            if ports["model"] and ports["model"] != DEFAULT_MODEL_PORT:
                urls["http://127.0.0.1:8080"] = f"http://127.0.0.1:{ports['model']}"

            def swap(v):
                if isinstance(v, str):
                    for old, new in urls.items():
                        if v == old or v.startswith(old + "/"):
                            return new + v[len(old):]
                    return v
                if isinstance(v, dict):
                    return {k: swap(x) for k, x in v.items()}
                if isinstance(v, list):
                    return [swap(x) for x in v]
                return v

            for it in self.items:
                it["params"] = swap(it["params"])
                if it["kind"] == "tailscale_serve":
                    it["params"]["port"] = ports["web"]
                if it["kind"] == "health_check":
                    it["detail"] = f"Checks Shiel on http://127.0.0.1:{ports['web']}"
            self.plan["access_url"] = swap(self.plan.get("access_url", ""))
        for note in ports["notes"]:
            self._log(note)

    def _do_runtime(self, idx, p):
        rt = self.runtime or {}
        prepare = rt.get("prepare") or prepare_runtime
        script = rt.get("script") or find_bootstrap_script(self.paths["app_dir"])
        prepare(self.paths["app_dir"], script, self._log)

    def _plan_choices(self):
        """The choices this plan was built from (the save step carries them)."""
        for a in self.items:
            if a["kind"] == "write_config":
                return (a.get("params") or {}).get("choices") or {}
        return {}

    def _log_engine_notes(self):
        """Once per run: why engines already on this computer were not used (too old, wrong backend, excluded)."""
        if self.state_ctx.get("engine_notes_logged"):
            return
        self.state_ctx["engine_notes_logged"] = True
        for n in self.plan.get("engine_notes") or []:
            self._log("  " + n)

    def _adopt_found_engine(self, found):
        """Engine meta for an engine found on this computer, checked again now; None when it no longer works."""
        if not engine_scan:
            return None
        return engine_scan.adopt_found(found, self.probe, self.paths, catalog=self.catalog, run_cmd=self.run_cmd,
                                       log=self._log, choices=self._plan_choices())

    def _do_llama_download(self, idx, p):
        self._log_engine_notes()
        if p.get("found"):
            meta = self._adopt_found_engine(p["found"])
            if meta:
                self.state_ctx["llama_bin"] = meta["bin"]
                self.state_ctx["active_engine"] = meta
                return
            self._log("  the llama.cpp already on this computer can't be used now, so Shiel downloads its own")
        bin_dir = self.paths["bin_dir"]
        os.makedirs(bin_dir, exist_ok=True)
        exe_name = "llama-server.exe" if sys.platform == "win32" else "llama-server"
        bench_name = "llama-bench.exe" if sys.platform == "win32" else "llama-bench"
        exe_path = os.path.join(bin_dir, exe_name)
        marker = os.path.join(bin_dir, LLAMA_MARKER)
        if os.path.isfile(exe_path) and os.access(exe_path, os.X_OK) and self._llama_extract_complete(bin_dir, marker):
            self.state_ctx["llama_bin"] = exe_path
            self._log(f"  already installed at {exe_path}")
            return
        if os.path.isfile(marker):
            os.remove(marker)

        target = p["target"]
        fallback = ((self.catalog.get("llama_cpp") or {}).get("targets", {}).get(target) or {}).get("fallback_target")
        rel = resolve_llama_release(target, self.catalog, fetch_json=self.fetch_json)
        try:
            self._install_llama_release(idx, rel, bin_dir, exe_name, bench_name, strict_cudart=bool(fallback))
        except CudaRuntimeUnavailable as e:
            if not fallback:
                raise
            # No CUDA runtime to bundle: llama-server.exe would not start. Use the fallback build instead.
            self._log(f"  CUDA runtime unavailable ({e}); using the {fallback} build instead")
            self._update_item(idx, note="The NVIDIA runtime was not available, so Shiel is using the build that "
                                        "works on any graphics card. It is a little slower.")
            self._remove_cuda_files(bin_dir)
            rel = resolve_llama_release(fallback, self.catalog, fetch_json=self.fetch_json)
            self._install_llama_release(idx, rel, bin_dir, exe_name, bench_name, strict_cudart=False)

    @staticmethod
    def _remove_cuda_files(bin_dir):
        """Delete CUDA libraries from an install that is being redone with a build that has none."""
        try:
            names = os.listdir(bin_dir)
        except OSError:
            return
        for n in names:
            low = n.lower()
            if low.endswith(".dll") and low.startswith(("ggml-cuda", "cudart", "cublas", "nvrtc")):
                try:
                    os.remove(os.path.join(bin_dir, n))
                except OSError:
                    pass

    def _install_llama_release(self, idx, rel, bin_dir, exe_name, bench_name, strict_cudart=False):
        """Download and unpack one llama.cpp release (plus its CUDA runtime) into `bin_dir`.
        With `strict_cudart`, a CUDA build whose runtime cannot be fetched raises CudaRuntimeUnavailable."""
        marker = os.path.join(bin_dir, LLAMA_MARKER)
        if strict_cudart and "cuda" in (rel.get("name") or "").lower() and not rel.get("cudart"):
            raise CudaRuntimeUnavailable("no matching cudart asset in the release")
        self._log(f"  release {rel['tag']} ({rel['name']})")
        archive = os.path.join(bin_dir, rel["name"])
        self.downloader(
            rel["url"], archive,
            expected_sha256=rel.get("sha256"),
            on_progress=lambda frac: self._update_item(idx, p=round(frac * 0.7, 3)),
            catalog=self.catalog,
        )
        stage = os.path.join(bin_dir, "_extract")
        if os.path.isdir(stage):
            shutil.rmtree(stage)
        extracted = extract_archive(archive, stage)
        found_exe = None
        for fpath in extracted:
            base = os.path.basename(fpath)
            dst = os.path.join(bin_dir, base)
            if base in (exe_name, bench_name) or base.endswith((".dylib", ".so", ".dll", ".metallib")) or ".so." in base:
                place_file(fpath, dst)
                if base in (exe_name, bench_name) and sys.platform != "win32":
                    os.chmod(dst, 0o755)
                if base == exe_name:
                    found_exe = dst
        shutil.rmtree(stage, ignore_errors=True)
        try:
            os.remove(archive)
        except OSError:
            pass
        if not found_exe or not os.path.isfile(found_exe):
            raise RuntimeError("llama-server binary not found inside downloaded archive")
        try:
            self._check_llama_runs(found_exe, bin_dir)
        except SetupError:
            # Without the binary, Try again downloads afresh instead of taking this folder for a
            # finished install from before the marker existed (_llama_extract_complete).
            try:
                os.remove(found_exe)
            except OSError:
                pass
            raise

        # Bundle companion CUDA runtime libraries when present (no host CUDA Toolkit required).
        cudart = rel.get("cudart")
        if cudart:
            self._log(f"  bundling CUDA runtime: {cudart['name']}")
            rt_archive = os.path.join(bin_dir, cudart["name"])
            rt_stage = os.path.join(bin_dir, "_cudart")
            try:
                self.downloader(
                    cudart["url"], rt_archive,
                    expected_sha256=cudart.get("sha256"),
                    on_progress=lambda frac: self._update_item(idx, p=round(0.7 + frac * 0.25, 3)),
                    catalog=self.catalog,
                )
                if os.path.isdir(rt_stage):
                    shutil.rmtree(rt_stage)
                rt_files = extract_archive(rt_archive, rt_stage)
                if strict_cudart and not any(os.path.basename(f).lower().startswith("cudart") for f in rt_files):
                    raise RuntimeError("the runtime archive has no cudart library")
                cuda_lib = os.path.join(self.paths["runtimes_dir"], "cuda", "lib")
                engine_bench._copy_shared_libs(rt_files, cuda_lib)
                engine_bench._copy_shared_libs(rt_files, bin_dir)
            except Exception as e:
                if not strict_cudart:
                    raise
                shutil.rmtree(rt_stage, ignore_errors=True)
                try:
                    os.remove(rt_archive)
                except OSError:
                    pass
                raise CudaRuntimeUnavailable(str(e)) from e
            shutil.rmtree(rt_stage, ignore_errors=True)
            try:
                os.remove(rt_archive)
            except OSError:
                pass

        with open(marker, "w", encoding="utf-8") as mf:
            mf.write(f"{rel.get('tag', '')}\n")
        self.state_ctx["llama_bin"] = found_exe

    def _check_llama_runs(self, exe, bin_dir):
        """On Linux, run `llama-server --version` once so a missing system library (libgomp1 on a bare
        Ubuntu) or a build for the wrong CPU is reported here, with the fix, not later as a model
        server that never answers."""
        if not sys.platform.startswith("linux"):
            return
        env = dict(os.environ)
        env["LD_LIBRARY_PATH"] = os.pathsep.join(x for x in (bin_dir, env.get("LD_LIBRARY_PATH", "")) if x)
        try:
            r = self.run_cmd([exe, "--version"], capture_output=True, text=True, check=False, timeout=30, env=env)
        except OSError as e:
            if getattr(e, "errno", None) == errno.ENOEXEC:
                raise SetupError(f"The llama.cpp build can't run on this processor ({e})", kind="engine",
                                 plain="The AI engine Shiel downloaded doesn't run on this processor. "
                                       "Please report this with your computer's model.") from e
            return
        except subprocess.SubprocessError:
            return
        out = f"{getattr(r, 'stderr', '') or ''}\n{getattr(r, 'stdout', '') or ''}"
        if not isinstance(out, str):
            return
        msg = missing_library_error(out)
        if msg:
            raise SetupError(out.strip()[-300:], kind="engine", plain=msg)

    @staticmethod
    def _llama_extract_complete(bin_dir, marker):
        """True when an earlier install finished. Folders from before the marker existed count as
        finished unless an extract folder or archive is still lying around (an interrupted install)."""
        if os.path.isfile(marker):
            return True
        if os.path.isdir(os.path.join(bin_dir, "_extract")) or os.path.isdir(os.path.join(bin_dir, "_cudart")):
            return False
        if any(n.endswith((".zip", ".tar.gz", ".tgz", ".part")) for n in os.listdir(bin_dir)):
            return False
        try:
            with open(marker, "w", encoding="utf-8") as mf:
                mf.write("legacy\n")
        except OSError:
            pass
        return True

    def _do_node_install(self, idx, p):
        """Bundle official standalone Node.js 22 LTS into `<app_dir>/node` (no sudo)."""
        node_dir = self.paths["node_dir"]
        node_exe = os.path.join(node_dir, "bin", "node")
        if os.path.isfile(node_exe) and os.access(node_exe, os.X_OK):
            self.state_ctx["node_bin"] = node_exe
            self._log(f"  bundled Node.js already installed at {node_exe}")
            return
        os_kind = p.get("os_kind", self.probe.get("osKind", "linux"))
        arch = p.get("arch", self.probe.get("arch", "x64"))
        rel = resolve_node_release(os_kind, arch, self.catalog, fetch_text=self.fetch_text)
        self._log(f"  Node.js v{rel['version']} ({rel['name']})")
        os.makedirs(self.paths["app_dir"], exist_ok=True)
        archive = os.path.join(self.paths["app_dir"], rel["name"])
        self.downloader(
            rel["url"], archive,
            expected_sha256=rel.get("sha256"),
            on_progress=lambda frac: self._update_item(idx, p=round(frac * 0.85, 3)),
            catalog=self.catalog,
        )
        stage = os.path.join(self.paths["app_dir"], "_node_extract")
        if os.path.isdir(stage):
            shutil.rmtree(stage)
        extract_archive(archive, stage)
        try:
            os.remove(archive)
        except OSError:
            pass
        top_dirs = [os.path.join(stage, d) for d in os.listdir(stage) if os.path.isdir(os.path.join(stage, d))]
        src = top_dirs[0] if len(top_dirs) == 1 else stage
        if os.path.isdir(node_dir):
            shutil.rmtree(node_dir)
        shutil.move(src, node_dir)
        shutil.rmtree(stage, ignore_errors=True)
        if not os.path.isfile(node_exe):
            raise RuntimeError(f"Bundled Node.js archive did not contain bin/node ({rel['name']})")
        if sys.platform != "win32":
            for b in ("node", "npm", "npx"):
                bp = os.path.join(node_dir, "bin", b)
                if os.path.isfile(bp):
                    os.chmod(bp, 0o755)
        self.state_ctx["node_bin"] = node_exe
        self._log(f"  Node.js v{rel['version']} ready at {node_exe}")

    def _do_rocm_runtime_install(self, idx, p):
        """Bundle user-space ROCm libraries via pip/uv (`rocm[libraries]`) into `<app_dir>/runtimes/rocm`."""
        rt_dir = os.path.join(self.paths["runtimes_dir"], "rocm")
        os.makedirs(os.path.dirname(rt_dir), exist_ok=True)
        uv = shutil.which("uv") or os.path.join(self.paths["local_bin"], "uv")
        has_uv = os.path.isfile(uv) or bool(shutil.which("uv"))
        vpy = os.path.join(rt_dir, "bin", "python")
        if not os.path.isfile(vpy):
            try:
                if has_uv:
                    self.run_cmd([uv, "venv", "--python", "3.12", rt_dir], check=True, capture_output=True)
                else:
                    self.run_cmd([sys.executable, "-m", "venv", rt_dir], check=True, capture_output=True)
            except (subprocess.SubprocessError, OSError) as e:
                # No private Python for the libraries (Ubuntu without python3-venv, offline): not fatal.
                self._log(f"  warning: could not create the ROCm runtime folder ({e}); Vulkan backend remains available")
                return
        self._update_item(idx, p=0.25)
        rocm_idx = (self.catalog.get("comfyui", {}).get("torch_index") or {}).get(
            "rocm_sdk_index", "https://repo.amd.com/rocm/whl-multi-arch/"
        )
        gfx = str(p.get("gfx_target") or "").strip().lower()
        pkg = f"rocm[libraries,device-{gfx}]" if re.fullmatch(r"gfx[0-9a-f]{3,4}", gfx) else "rocm[libraries]"
        pip_cmd = [uv, "pip", "install", "--python", vpy] if has_uv else [vpy, "-m", "pip", "install"]
        self._log(f"  installing {pkg} from {rocm_idx}")
        r = self.run_cmd(pip_cmd + ["--index-url", rocm_idx, pkg], capture_output=True, text=True, check=False)
        if getattr(r, "returncode", 1) != 0 and pkg != "rocm[libraries]":
            self._log(f"  retrying with multi-arch rocm[libraries] (no wheel for {gfx})")
            r = self.run_cmd(pip_cmd + ["--index-url", rocm_idx, "rocm[libraries]"], capture_output=True, text=True, check=False)
        if getattr(r, "returncode", 1) != 0:
            err = (getattr(r, "stderr", "") or getattr(r, "stdout", "") or "rocm[libraries] install failed").strip()[-300:]
            self._log(f"  warning: bundled ROCm libraries did not install ({err}); Vulkan backend remains available")
            return
        self.state_ctx["rocm_runtime_dir"] = rt_dir

    def _do_engine_install(self, idx, p):
        """Install one inference engine candidate into `<app_dir>/engines/<id>/`."""
        eid = p["engine_id"]
        has_bench = any(it["kind"] == "engine_benchmark" for it in self.items)
        self._log_engine_notes()
        if (p.get("engine") or {}).get("source") == "found":
            meta = self._adopt_found_engine(p["engine"])
            if meta:
                self._register_installed_engine(meta, has_bench)
                return
            # it vanished or stopped working since the scan: fall back to the download it stood in for
            fb = p["engine"].get("fallback")
            if not fb:
                raise SetupError(f"The engine at {p['engine'].get('path')} is missing or no longer works.", kind="engine",
                                 plain=f"The engine at {p['engine'].get('path')} is missing or no longer works. "
                                       "Run setup again to let Shiel use its own copy.")
            self._log(f"  using Shiel's own {fb.get('name', fb['id'])} instead")
            eid = fb["id"]
            p = dict(p, engine_id=eid, engine=fb)
        # The ROCm build ships no ROCm libraries. Without the bundled ones (or a new enough system ROCm)
        # it can't start, so don't download 300 MB to find that out.
        if eid == "llama-rocm" and (p.get("engine") or {}).get("needs_rocm_bundle") \
                and not self.state_ctx.get("rocm_runtime_dir") and has_bench \
                and any(it["kind"] == "engine_install" and it["id"] != f"engine-{eid}" for it in self.items):
            self._log("  skipping llama-rocm (the ROCm libraries did not install; Vulkan is used instead)")
            self.state_ctx.setdefault("engine_install_errors", {})[eid] = "the ROCm libraries did not install"
            return
        try:
            meta = engine_bench.install_engine(
                eid,
                self.probe,
                self.catalog,
                self.paths,
                fetch_json=self.fetch_json,
                downloader=self.downloader,
                extract_archive=extract_archive,
                run_cmd=self.run_cmd,
                log=self._log,
                on_progress=lambda frac: self._update_item(idx, p=frac),
                engine_params=p.get("engine") or {},
                lib_error=missing_library_error,
            )
        except Exception as e:
            # In multi-engine auto-benchmarking, a secondary engine failing to install (e.g. Docker
            # daemon unavailable for Radiance, or transient download error) shouldn't block setup
            # as long as other engines remain.
            other_engines = [it for it in self.items if it["kind"] == "engine_install" and it["id"] != f"engine-{eid}"]
            if has_bench and other_engines:
                self._log(f"  skipping {eid} (install failed: {e})")
                self.state_ctx.setdefault("engine_install_errors", {})[eid] = str(e)
                if isinstance(e, engine_bench.GpuBackendError):
                    self.state_ctx.setdefault("engine_gpu_errors", []).append(str(e))
                return
            if isinstance(e, engine_bench.GpuBackendError):
                raise SetupError(str(e), kind="engine", plain=str(e)) from e
            raise

        self._register_installed_engine(meta, has_bench)

    def _register_installed_engine(self, meta, has_bench):
        installed = self.state_ctx.setdefault("installed_engines", [])
        installed[:] = [e for e in installed if e["id"] != meta["id"]]
        installed.append(meta)
        if not has_bench:
            self.state_ctx["active_engine"] = meta
            if meta.get("family") == "llama":
                self.state_ctx["llama_bin"] = meta["bin"]

    def _do_engine_model_prep(self, idx, p):
        """Download an engine's optimal native model pack, or convert the downloaded GGUF into its format."""
        fam = p["family"]
        mplan = p.get("model_plan") or {}
        installed = self.state_ctx.get("installed_engines") or []
        matching = [e for e in installed if e.get("family") == fam]
        has_bench = any(it["kind"] == "engine_benchmark" for it in self.items)
        if not matching:
            if has_bench:
                self._log(f"  skipping {fam} model prep (engine not installed)")
                return
            eng_meta = {"family": fam, "dir": os.path.join(self.paths["engines_dir"], fam)}
        else:
            eng_meta = matching[0]
        try:
            prep = engine_bench.prepare_engine_model(
                eng_meta,
                mplan,
                p["model_id"],
                self.paths,
                gguf_path=self.state_ctx.get("model_path", ""),
                mmproj_path=self.state_ctx.get("mmproj_path", ""),
                hf_token=p.get("hf_token", ""),
                catalog=self.catalog,
                fetch_json=self.fetch_json,
                downloader=self.downloader,
                run_cmd=self.run_cmd,
                log=self._log,
                on_progress=lambda frac: self._update_item(idx, p=frac),
            )
        except Exception as e:
            other_engines = [e for e in installed if e.get("family") != fam]
            if has_bench and other_engines:
                self._log(f"  skipping {fam} (model prep failed: {e})")
                # Remove engines of this family from benchmark candidates so they don't fail later.
                installed[:] = [e for e in installed if e.get("family") != fam]
                return
            raise
        for eng in matching:
            eng["model_path"] = prep["model_path"]
            eng["model_dir"] = prep["dir"]
            eng["model_format"] = prep["format"]
            eng["model_strategy"] = prep["strategy"]
            if prep.get("ple_path"):
                eng["ple_path"] = prep["ple_path"]
            if prep.get("vision_path"):
                eng["vision_path"] = prep["vision_path"]
            if prep.get("mtp_path"):
                eng["mtp_path"] = prep["mtp_path"]
        self.state_ctx.setdefault("engine_models", {})[fam] = prep
        if not has_bench:
            self.state_ctx["model_path"] = prep["model_path"]

    def _do_engine_benchmark(self, idx, p):
        """Benchmark all installed candidate engines on the selected model, keep the fastest, delete the rest."""
        candidates = list(self.state_ctx.get("installed_engines") or [])
        if not candidates:
            errs = self.state_ctx.get("engine_install_errors") or {}
            gpu_errs = self.state_ctx.get("engine_gpu_errors") or []
            if gpu_errs:
                raise SetupError(gpu_errs[0], kind="engine", plain=gpu_errs[0])
            raise RuntimeError(f"No inference engines installed successfully to benchmark ({errs})")

        profile = p.get("profile") or "balanced"
        stack_preview = {
            "model_id": p.get("model_id") or self.plan.get("model_id") or "default",
            "model_path": self.state_ctx.get("model_path", ""),
            "mmproj_path": self.state_ctx.get("mmproj_path", ""),
            "lora_path": self.state_ctx.get("lora_path", ""),
            "lora_info": self.state_ctx.get("lora_info") or {},
            "llama_run": p.get("llama_run") or {},
        }
        if len(candidates) == 1:
            winner = candidates[0]
            self._log(f"  only one candidate installed ({winner['name']}); keeping it without benchmark")
            report = {
                "profile": profile,
                "winner": winner["id"],
                "winner_name": winner["name"],
                "winner_backend": winner.get("backend", ""),
                "results": [{"id": winner["id"], "name": winner["name"], "backend": winner.get("backend", ""), "ok": True, "score": 1.0}],
            }
        else:
            report = engine_bench.benchmark_engines(
                candidates,
                stack_preview,
                self.paths,
                profile=profile,
                log=self._log,
                on_progress=lambda frac: self._update_item(idx, p=round(frac * 0.9, 3)),
                bench_one=self.bench_fn,
                run_cmd=self.run_cmd,
            )
            winner = next(c for c in candidates if c["id"] == report["winner"])

        unused_ggufs = list(self.state_ctx.get("downloaded_gguf_paths") or [])
        prune = engine_bench.prune_losing_engines(
            winner["id"],
            candidates,
            self.paths,
            keep_rocm_runtime=bool(p.get("keep_rocm_runtime")),
            unused_gguf_paths=unused_ggufs,
            run_cmd=self.run_cmd,
            log=self._log,
        )
        report["pruned"] = prune["removed"]
        report["freed_bytes"] = prune["freed_bytes"]
        self.state_ctx["active_engine"] = winner
        self.state_ctx["benchmark"] = report
        if winner.get("model_path"):
            self.state_ctx["model_path"] = winner["model_path"]
        if winner.get("family") == "llama":
            self.state_ctx["llama_bin"] = winner["bin"]
        # Keep the winning engine's prepared LoRA format and remove losing formats.
        lora_by_fam = self.state_ctx.get("lora_by_family") or {}
        win_fam = winner.get("family", "llama")
        if lora_by_fam:
            win_lora = lora_by_fam.get(win_fam)
            if win_lora:
                self.state_ctx["lora_path"] = win_lora["path"]
                self.state_ctx["lora_info"] = win_lora
            for fam, info in list(lora_by_fam.items()):
                if fam == win_fam:
                    continue
                lp = info.get("path")
                if lp and win_lora and os.path.realpath(lp) == os.path.realpath(win_lora.get("path") or ""):
                    continue
                if lp and os.path.isdir(lp):
                    shutil.rmtree(lp, ignore_errors=True)
                elif lp and os.path.isfile(lp):
                    try:
                        os.remove(lp)
                    except OSError:
                        pass

    def _use_local_file(self, p, what):
        """If the plan points at a GGUF already on disk, use it in place (no copy, no symlink)."""
        lp = os.path.expanduser(str(p.get("local_path") or ""))
        if not lp:
            return None
        if os.path.isfile(lp) and os.path.getsize(lp) > 0:
            self._log(f"  using existing {what}: {lp}")
            return lp
        if not p.get("repo"):
            raise RuntimeError(f"The {what} file is no longer at {lp}")
        self._log(f"  existing {what} not found at {lp}; downloading instead")
        return None

    def _do_model_download(self, idx, p):
        lp = self._use_local_file(p, "model")
        if lp:
            self.state_ctx["model_path"] = lp
            return
        repos = [p["repo"], *(p.get("fallback_repos") or [])]
        files = resolve_hf_download(repos, p["quant"], self.catalog, token=p.get("hf_token", ""), fetch_json=self.fetch_json)
        models_dir = os.path.join(self.paths["models_dir"], p["model_id"])
        os.makedirs(models_dir, exist_ok=True)
        total_bytes = sum(f["size"] for f in files) or 1
        done_bytes = 0
        downloaded = []
        for f in files:
            dest = os.path.join(models_dir, os.path.basename(f["path"]))
            self._log(f"  fetching {os.path.basename(f['path'])} from {f['repo']}")
            fsize = f["size"] or 1

            def prog(frac, base=done_bytes, sz=fsize):
                self._update_item(idx, p=round(min(0.99, (base + frac * sz) / total_bytes), 3))

            self.downloader(
                f["url"], dest,
                expected_sha256=f.get("sha256"),
                token=p.get("hf_token", ""),
                on_progress=prog,
                catalog=self.catalog,
            )
            done_bytes += fsize
            downloaded.append(dest)
        self.state_ctx["model_path"] = downloaded[0]
        self.state_ctx.setdefault("downloaded_gguf_paths", []).extend(downloaded)

    def _do_mmproj_download(self, idx, p):
        lp = self._use_local_file(p, "image reader")
        if lp:
            self.state_ctx["mmproj_path"] = lp
            return
        repos = [p["repo"], *(p.get("fallback_repos") or [])]
        try:
            files = resolve_hf_download(repos, "", self.catalog, token=p.get("hf_token", ""), want_mmproj=True, fetch_json=self.fetch_json)
        except RuntimeError:
            self._log("  no mmproj file published for this repo; continuing text-only")
            return
        f = files[0]
        models_dir = os.path.join(self.paths["models_dir"], p["model_id"])
        dest = os.path.join(models_dir, os.path.basename(f["path"]))
        self.downloader(
            f["url"], dest,
            expected_sha256=f.get("sha256"),
            token=p.get("hf_token", ""),
            on_progress=lambda frac: self._update_item(idx, p=round(frac, 3)),
            catalog=self.catalog,
        )
        self.state_ctx["mmproj_path"] = dest
        self.state_ctx.setdefault("downloaded_gguf_paths", []).append(dest)

    def _do_lora_download(self, idx, p):
        """Download the catalog's Unfiltered LoRA and prepare it for every target engine family.

        - `llama`: GGUF adapter (`unfiltered.gguf`, converted from PEFT safetensors via `lora_gguf.py`)
        - `radiance`: PEFT directory (`lora-radiance/`, converted from GGUF if source was GGUF-only)
        - `strata` / `basalt`: PEFT directory + engine capability manifest
        Temporary raw download files are cleaned up after preparation."""
        repo, path = str(p.get("repo") or "").strip(), str(p.get("file") or "").strip().lstrip("/")
        if not repo or not path or ".." in path.split("/"):
            raise RuntimeError("This model has no Unfiltered adapter to download")
        models_dir = os.path.join(self.paths["models_dir"], p["model_id"])
        os.makedirs(models_dir, exist_ok=True)
        is_peft = path.endswith(".safetensors")
        families = list(p.get("engine_families") or [])
        if not families:
            active = self.state_ctx.get("active_engine")
            families = [active["family"]] if (active and active.get("family")) else ["llama"]
        base = f"https://huggingface.co/{repo}/resolve/main/"

        def fetch(name, dest, sha, scale):
            self._log(f"  fetching {os.path.basename(name)} from {repo}")
            self.downloader(
                base + urllib.parse.quote(name), dest,
                expected_sha256=sha or None,
                token=p.get("hf_token", ""),
                on_progress=lambda frac: self._update_item(idx, p=round(frac * scale, 3)),
                catalog=self.catalog,
            )

        meta = p.get("gguf") if isinstance(p.get("gguf"), dict) else None
        model_gguf = self.state_ctx.get("model_path") if str(self.state_ctx.get("model_path") or "").endswith(".gguf") else None

        if not is_peft:
            dest = os.path.join(models_dir, os.path.basename(path))
            fetch(path, dest, p.get("sha256"), 0.8 if len(families) > 1 or families != ["llama"] else 1.0)
            lora_by_fam = {}
            for fam in families:
                if fam == "llama":
                    lora_by_fam["llama"] = {
                        "engine_family": "llama", "format": "gguf", "path": dest,
                        "adapter_name": "unfiltered", "protocol": "llama", "runtime_toggle": True,
                    }
                else:
                    self._log(f"  converting GGUF adapter for {fam}")
                    lora_by_fam[fam] = lora_gguf.prepare_adapter_for_engine(
                        dest, models_dir, fam, meta=meta, model_gguf=model_gguf,
                    )
            if "llama" not in families and os.path.isfile(dest):
                try:
                    os.remove(dest)
                except OSError:
                    pass
            primary_fam = families[0]
            self.state_ctx["lora_by_family"] = lora_by_fam
            self.state_ctx["lora_path"] = lora_by_fam[primary_fam]["path"]
            self.state_ctx["lora_info"] = lora_by_fam[primary_fam]
            self._update_item(idx, p=1.0)
            return

        cfg = str(p.get("config") or "").strip().lstrip("/")
        if "llama" in families and (not cfg or ".." in cfg.split("/") or (not (meta and meta.get("architecture")) and not model_gguf)):
            raise RuntimeError("This adapter is a PEFT file but the catalog does not say how to convert it")
        if cfg and ".." in cfg.split("/"):
            raise RuntimeError("This adapter config path is invalid")

        src = os.path.join(models_dir, "adapter_model.safetensors")
        cfg_dest = os.path.join(models_dir, "adapter_config.json")
        fetch(path, src, p.get("sha256"), 0.7)
        if cfg:
            fetch(cfg, cfg_dest, None, 0.0)

        lora_by_fam = {}
        try:
            for fam in families:
                self._log(f"  preparing Unfiltered adapter for {fam}")
                info = lora_gguf.prepare_adapter_for_engine(
                    src, models_dir, fam,
                    config_path=cfg_dest if cfg else None,
                    meta=meta,
                    model_gguf=model_gguf,
                )
                lora_by_fam[fam] = info
                if info.get("note"):
                    self._log(f"  note ({fam}): {info['note']}")
                elif info.get("tensors"):
                    self._log(f"  wrote {os.path.basename(info['path'])} ({info['tensors']} tensors)")
        except (lora_gguf.ConvertError, OSError, KeyError, ValueError) as e:
            raise RuntimeError(f"Could not convert the Unfiltered adapter: {e}") from e
        finally:
            for f in (src, cfg_dest):
                try:
                    os.remove(f)
                except OSError:
                    pass

        primary_fam = families[0]
        self.state_ctx["lora_by_family"] = lora_by_fam
        self.state_ctx["lora_path"] = lora_by_fam[primary_fam]["path"]
        self.state_ctx["lora_info"] = lora_by_fam[primary_fam]
        self._update_item(idx, p=1.0)

    def _do_api_key(self, idx, p):
        key_path = os.path.join(self.paths["config_dir"], "api-key")
        if p.get("mode") == "generate":
            if os.path.isfile(key_path) and os.path.getsize(key_path) > 0:
                self._log("  reusing existing api-key")
                return
            _write_secret_file(key_path, secrets.token_hex(32) + "\n")
        else:
            _write_secret_file(key_path, str(p.get("value") or "none").strip() + "\n")

    def _do_verify_upstream(self, idx, p):
        url = p["url"].rstrip("/") + "/v1/models"
        headers = {"Authorization": f"Bearer {p['api_key']}"} if p.get("api_key") else {}
        req = urllib.request.Request(url, headers=headers)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=5) as r:
            if r.status >= 400:
                raise RuntimeError(f"Model server returned HTTP {r.status}")

    def _do_drawthings_install(self, idx, p):
        ver = p.get("version", "v26.1128.0")
        repo = self.catalog["draw_things"]["repo"]
        asset = self.catalog["draw_things"]["asset"]
        url = f"https://github.com/{repo}/releases/download/{ver}/{asset}"
        dest = os.path.join(self.paths["local_bin"], asset)
        self.downloader(
            url, dest,
            on_progress=lambda frac: self._update_item(idx, p=round(frac, 3)),
            catalog=self.catalog,
        )
        if sys.platform != "win32":
            os.chmod(dest, 0o755)
        self.state_ctx["drawthings_cli"] = dest

    def _do_drawthings_model(self, idx, p):
        cli = self.state_ctx.get("drawthings_cli") or shutil.which("draw-things-cli") or os.path.join(self.paths["local_bin"], "draw-things-cli")
        # `models ensure` reports no progress, so watch its models folder grow against the step's size (catalog
        # `dl`: decimal GB, the model and its dependencies). Files already there don't count; the step is only
        # finished once the CLI exits.
        folder = drawthings_models_dir(self.paths["home"])
        with self.lock:
            total = self.items[idx]["gb"] * 1e9
        start = _folder_bytes(folder)
        stop = threading.Event()

        def watch():
            last = None
            while not stop.wait(DRAWTHINGS_POLL_S):
                frac = round(min(0.95, max(0.0, (_folder_bytes(folder) - start) / total)), 3)
                if frac != last:
                    self._update_item(idx, p=frac)
                    last = frac

        watcher = threading.Thread(target=watch, daemon=True, name="shiel-dt-progress") if total > 0 else None
        if watcher:
            watcher.start()
        try:
            res = self.run_cmd([cli, "models", "ensure", "--model", p["dt_model"]], capture_output=True, text=True, check=False)
        finally:
            stop.set()
            if watcher:
                watcher.join()
        if res.returncode != 0:
            raise RuntimeError((res.stderr or res.stdout or "draw-things-cli failed").strip()[:300])

    def _do_comfy_install(self, idx, p):
        cdir = self.paths["comfy_dir"]
        shared = os.path.join(self.paths["comfy_shared"], "models")
        for sub in ("checkpoints", "vae", "loras", "diffusion_models", "text_encoders"):
            os.makedirs(os.path.join(shared, sub), exist_ok=True)
        cloned = not os.path.isdir(cdir)   # a ComfyUI the user already had is never marked as Shiel's
        if cloned:
            git = shutil.which("git")
            if not git:
                raise RuntimeError("git is required to install ComfyUI")
            r = self.run_cmd([git, "clone", "--depth", "1", "https://github.com/comfyanonymous/ComfyUI.git", cdir], capture_output=True, text=True, check=False)
            if r.returncode != 0:
                raise RuntimeError(r.stderr.strip() or "git clone ComfyUI failed")
        self._update_item(idx, p=0.35)
        uv = shutil.which("uv") or os.path.join(self.paths["local_bin"], "uv")
        vpy = os.path.join(cdir, "venv", "Scripts" if sys.platform == "win32" else "bin", "python.exe" if sys.platform == "win32" else "python")
        if not os.path.isfile(vpy):
            if os.path.isfile(uv) or shutil.which("uv"):
                self.run_cmd([uv, "venv", os.path.join(cdir, "venv")], check=True, capture_output=True)
            else:
                self.run_cmd([sys.executable, "-m", "venv", os.path.join(cdir, "venv")], check=True, capture_output=True)
        self._update_item(idx, p=0.55)
        accel = p.get("accel", "cpu")
        t_idx_map = self.catalog.get("comfyui", {}).get("torch_index") or {}
        torch_idx = t_idx_map.get(accel, "")
        pip_cmd = [uv, "pip", "install", "--python", vpy] if (os.path.isfile(uv) or shutil.which("uv")) else [vpy, "-m", "pip", "install"]
        # Mirror ComfyUI/TheRock Linux bundling: on AMD without /opt/rocm, bundle user-space ROCm libs
        # inside ComfyUI's venv before installing ROCm PyTorch.
        if accel == "rocm" and not p.get("rocm_found"):
            rocm_sdk_idx = t_idx_map.get("rocm_sdk_index", "https://repo.amd.com/rocm/whl-multi-arch/")
            gfx = str(p.get("gfx_target") or "").strip().lower()
            rocm_pkg = f"rocm[libraries,device-{gfx}]" if re.fullmatch(r"gfx[0-9a-f]{3,4}", gfx) else "rocm[libraries]"
            self._log(f"  bundling {rocm_pkg} in ComfyUI venv (no /opt/rocm needed)")
            rr = self.run_cmd(pip_cmd + ["--index-url", rocm_sdk_idx, rocm_pkg], capture_output=True, text=True, check=False)
            if getattr(rr, "returncode", 0) != 0 and rocm_pkg != "rocm[libraries]":
                self.run_cmd(pip_cmd + ["--index-url", rocm_sdk_idx, "rocm[libraries]"], capture_output=True, text=True, check=False)
        tcmd = pip_cmd + ["torch", "torchvision", "torchaudio"] + (["--index-url", torch_idx] if torch_idx else [])
        r = self.run_cmd(tcmd, capture_output=True, text=True, check=False)
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip()[-300:] or "PyTorch install failed")
        self._update_item(idx, p=0.8)
        reqs_path = os.path.join(cdir, "requirements.txt")
        install_reqs = reqs_path
        tmp_reqs = None
        # Filter out bare torch/torchvision/torchaudio lines so pip doesn't overwrite ROCm/CUDA PyTorch.
        if accel in ("cuda", "rocm") and os.path.isfile(reqs_path):
            try:
                with open(reqs_path, encoding="utf-8") as rf:
                    filtered = [ln for ln in rf if not re.match(r"^\s*(torch|torchvision|torchaudio)\b", ln, re.I)]
                tmp_reqs = os.path.join(cdir, ".shiel-comfy-reqs.txt")
                with open(tmp_reqs, "w", encoding="utf-8") as wf:
                    wf.writelines(filtered)
                install_reqs = tmp_reqs
            except OSError:
                tmp_reqs = None
        try:
            r = self.run_cmd(pip_cmd + ["-r", install_reqs], capture_output=True, text=True, check=False)
        finally:
            if tmp_reqs and os.path.isfile(tmp_reqs):
                try:
                    os.remove(tmp_reqs)
                except OSError:
                    pass
        if r.returncode != 0:
            raise RuntimeError(r.stderr.strip()[-300:] or "ComfyUI requirements install failed")
        self._write_comfy_extra_paths(cdir, shared)
        if cloned:
            _mark_installed_by_shiel(cdir)   # `shiel uninstall` removes ComfyUI only when Shiel cloned it

    def _do_comfy_link(self, idx, p):
        cdir = os.path.expanduser(p["dir"])
        shared = os.path.join(self.paths["comfy_shared"], "models")
        os.makedirs(shared, exist_ok=True)
        self._write_comfy_extra_paths(cdir, shared)

    def _write_comfy_extra_paths(self, comfy_dir, shared_models):
        yaml_path = os.path.join(comfy_dir, "extra_model_paths.yaml")
        mode, lead = "w", ""
        if os.path.exists(yaml_path):
            with open(yaml_path, encoding="utf-8", errors="replace") as f:
                text = f.read()
            if re.search(r"(?m)^shiel:", text):
                return
            # keep the user's own entries and add Shiel's shared folder, where setup downloads the models
            mode, lead = "a", ("\n" if text and not text.endswith("\n") else "")
        with open(yaml_path, mode, encoding="utf-8") as f:
            f.write(
                lead +
                f"shiel:\n"
                f"  base_path: {shared_models}\n"
                f"  checkpoints: checkpoints\n"
                f"  vae: vae\n"
                f"  loras: loras\n"
                f"  diffusion_models: diffusion_models\n"
                f"  text_encoders: text_encoders\n"
            )

    def _do_comfy_model_note(self, idx, p):
        """Plans saved before comfy_model_download existed: just the folders."""
        shared = os.path.join(self.paths["comfy_shared"], "models")
        for sub in ("checkpoints", "vae", "loras", "diffusion_models", "text_encoders"):
            os.makedirs(os.path.join(shared, sub), exist_ok=True)

    def _civitai_key(self, p):
        key = (p.get("civitai_key") or "").strip()
        if key:
            return key
        try:   # the key Settings → Image saved (imagegen.CIVITAI_KEY_PATH), from an earlier setup
            with open(os.path.join(self.paths["config_dir"], "civitai-api-key"), encoding="utf-8") as f:
                return f.readline().strip()
        except OSError:
            return ""

    def _do_comfy_model_download(self, idx, p):
        """Fetches an image model's ComfyUI files (checkpoint or diffusion model, text encoder, VAE) into
        ~/ComfyUI-Shared/models/<sub>/<name>, the names imagegen.BUILTIN_MODELS expects. A file already there
        with the catalog's size is kept."""
        shared = os.path.join(self.paths["comfy_shared"], "models")
        for sub in ("checkpoints", "vae", "loras", "diffusion_models", "text_encoders"):
            os.makedirs(os.path.join(shared, sub), exist_ok=True)
        name = p.get("name") or p.get("id") or "the image model"
        downloads = list(p.get("downloads") or [])
        todo = []
        for d in downloads:
            rel = str(d["dest"]).replace("\\", "/")
            parts = rel.split("/")
            if len(parts) != 2 or not all(parts) or ".." in parts:
                raise RuntimeError(f"Bad destination for {name}: {rel}")
            dest = os.path.join(shared, *parts)
            size = int(d.get("bytes") or 0)
            if os.path.isfile(dest) and size and os.path.getsize(dest) == size:
                self._log(f"  {rel} already there")
                continue
            todo.append((d, rel, dest, size))
        hf_token = (p.get("hf_token") or "").strip()
        if any(d.get("auth") == "hf" for d, *_ in todo):
            page = p.get("license_page") or "its Hugging Face page"
            if not p.get("license_accepted", True):
                raise RuntimeError(f"{name} needs its license accepted. Tick it on the Images step, accept it "
                                   f"at {page} too, then run setup again.")
            if len(hf_token) < 8:
                raise RuntimeError(f"{name} is gated on Hugging Face and no token was given. Accept the license at "
                                   f"{page} signed in, create a read token at https://huggingface.co/settings/tokens, "
                                   f"paste it on the Images step, then run setup again.")
        civitai_key = self._civitai_key(p) if any(d.get("auth") == "civitai" for d, *_ in todo) else ""

        total = sum(max(s, 1) for *_, s in todo) or 1
        done = 0
        for d, rel, dest, size in todo:
            auth = d.get("auth")
            token = hf_token if auth == "hf" else civitai_key if auth == "civitai" else ""
            if os.path.isfile(dest) and size:
                # same name, wrong size: an interrupted copy or another build; imagegen would load it and fail
                self._log(f"  replacing {rel} ({os.path.getsize(dest)} bytes, expected {size})")
                os.remove(dest)
            self._log(f"  fetching {rel} from {urllib.parse.urlsplit(d['url']).hostname}")

            def prog(frac, base=done, sz=max(size, 1)):
                self._update_item(idx, p=round(min(0.99, (base + frac * sz) / total), 3))

            try:
                self.downloader(d["url"], dest, expected_sha256=d.get("sha256"), token=token,
                                on_progress=prog, catalog=self.catalog)
            except urllib.error.HTTPError as e:
                raise RuntimeError(self._comfy_auth_hint(name, rel, auth, e.code, p, bool(token))) from e
            except RuntimeError as e:
                if auth == "civitai" and "Checksum mismatch" in str(e):
                    raise RuntimeError(f"{rel}: Civitai sent something other than the model (it may want you "
                                       f"signed in). Add a Civitai API key in Settings → Image "
                                       f"(civitai.com → Account settings → API keys), then retry.") from e
                raise
            if size and os.path.getsize(dest) != size:
                raise RuntimeError(f"{rel} is {os.path.getsize(dest)} bytes, expected {size}; delete it and retry.")
            done += max(size, 1)

    @staticmethod
    def _comfy_auth_hint(name, rel, auth, code, p, had_token):
        if auth == "hf" and code in (401, 403):
            page = p.get("license_page") or "its Hugging Face page"
            return (f"Hugging Face refused {rel} ({code}). Accept the license at {page} while signed in to the "
                    f"account your token belongs to (access can take a few minutes), check the token can read "
                    f"gated repos, then retry.")
        if auth == "civitai" and code in (401, 403):
            return (f"Civitai refused {rel} ({code}). " +
                    ("Check your Civitai API key in Settings → Image" if had_token else
                     "Add a Civitai API key in Settings → Image (civitai.com → Account settings → API keys)") +
                    ", then retry.")
        return f"Download of {rel} for {name} failed: HTTP {code}"

    def _find_npm(self):
        search_dirs = [os.path.join(self.paths["node_dir"], "bin"), *hostos.node_dirs(app_dir=self.paths["app_dir"])]
        for d in search_dirs:
            cand = os.path.join(d, "npm")
            if os.path.isfile(cand) and os.access(cand, os.X_OK):
                return cand
        return shutil.which("npm")

    def _do_code_install(self, idx, p):
        npm = self._find_npm()
        if not npm:
            raise RuntimeError("npm not found on PATH; install Node.js 20+ first")
        prefix = self.paths["qwen_prefix"]
        os.makedirs(prefix, exist_ok=True)
        pkg = self.catalog["qwen_code"]["package"]
        npm_dir = os.path.dirname(os.path.abspath(npm))
        run_env = {**os.environ, "PATH": npm_dir + os.pathsep + os.environ.get("PATH", "")}
        r = self.run_cmd([npm, "install", "--prefix", prefix, pkg], capture_output=True, text=True, check=False, env=run_env)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or r.stdout or "npm install failed").strip()[-300:])
        qhome = self.paths["qwen_home"]
        fresh_home = not os.path.isdir(qhome)   # an existing Qwen Code setup stays on `shiel uninstall`
        os.makedirs(qhome, exist_ok=True)
        tok = os.path.join(qhome, "server-token")
        if not os.path.isfile(tok):
            _write_secret_file(tok, secrets.token_hex(32) + "\n")
        # No default project folder: people add their own work folders (or GitHub repos) in Code mode.
        model_id = p.get("model_id") or "qwen4-35b-a3b"
        merge_qwen_settings(os.path.join(qhome, "settings.json"), model_id, p.get("upstream") or "http://127.0.0.1:8080")
        self._log(f"  Qwen Code points at {model_id}")
        # subagent roles + parallel budget, as codemode.setup_subagents writes them at each web UI start
        # (no upstream: the model server may not be running yet, so the default budget until then)
        # The desktop app's bundled wizard ships without shiel/code/code_subagents.py: the web UI writes them then.
        webui = _read_json(os.path.join(self.paths["config_dir"], "webui.json"), {})
        try:
            from shiel.code import code_subagents
            code_subagents.install(qhome, webui, None, [model_id, model_id + "-unfiltered"])
        except ImportError:
            pass
        except (OSError, ValueError) as e:
            self._log(f"  subagent roles not written: {e}")
        _mark_installed_by_shiel(prefix, *([qhome] if fresh_home else []))

    def _do_claude_setup(self, idx, p):
        qhome = self.paths["qwen_home"]
        os.makedirs(qhome, exist_ok=True)
        prov = p.get("provider", "proxy")
        self._log(f"  Claude Code configured ({'Anthropic API' if prov == 'anthropic' else p.get('model_id') or 'local model'})")

    def _do_claude_install(self, idx, p):
        existing = shutil.which("claude") or next(
            (cand for cand in (
                os.path.join(self.paths["local_bin"], "claude"),
                "/opt/homebrew/bin/claude",
                "/usr/local/bin/claude",
            ) if os.path.isfile(cand) and os.access(cand, os.X_OK)),
            None,
        )
        if not existing:
            os_kind = p.get("os_kind", self.probe.get("osKind", "linux"))
            if os_kind == "windows":
                raise RuntimeError("Install Claude Code for Windows, then retry.")
            url = ((self.catalog.get("claude_code") or {}).get("install_url") or "https://claude.ai/install.sh")
            if self.catalog and not setup_plan.check_allowed_url(url, self.catalog):
                raise ValueError(f"Refusing non-allowlisted Claude install URL: {url}")
            req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(req, timeout=30) as r:
                script = r.read().decode("utf-8", errors="replace")
            r = self.run_cmd(["bash", "-s"], input=script, capture_output=True, text=True, check=False)
            if r.returncode != 0:
                raise RuntimeError((r.stderr or r.stdout or "Claude Code installer failed").strip()[-300:])
        self._do_claude_setup(idx, p)

    def _do_searxng_docker(self, idx, p):
        docker = shutil.which("docker")
        if not docker:
            raise RuntimeError("Docker not found on PATH")
        sdir = os.path.join(self.paths["config_dir"], "searxng")
        os.makedirs(sdir, exist_ok=True)
        with open(os.path.join(sdir, "settings.yml"), "w", encoding="utf-8") as f:
            f.write(
                "use_default_settings: true\n"
                "server:\n"
                f"  secret_key: \"{secrets.token_hex(32)}\"\n"
                "search:\n"
                "  formats:\n"
                "    - html\n"
                "    - json\n"
            )
        self.run_cmd([docker, "rm", "-f", "shiel-searxng"], capture_output=True, check=False)
        r = self.run_cmd([
            docker, "run", "-d", "--name", "shiel-searxng", "--restart", "unless-stopped",
            "-p", f"127.0.0.1:{p.get('port', 8888)}:8080",
            "-v", f"{sdir}:/etc/searxng:rw",
            "searxng/searxng:latest",
        ], capture_output=True, text=True, check=False)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or r.stdout or "docker run searxng failed").strip()[-300:])

    def _do_tailscale_serve(self, idx, p):
        ts = shutil.which("tailscale") or "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
        r = self.run_cmd([ts, "serve", "--bg", f"http://127.0.0.1:{p.get('port', 8090)}"], capture_output=True, text=True, check=False)
        if r.returncode != 0:
            raise RuntimeError((r.stderr or r.stdout or "tailscale serve failed").strip()[-300:])

    def _do_write_config(self, idx, p):
        cfg_dir = self.paths["config_dir"]
        os.makedirs(cfg_dir, exist_ok=True)
        c = p["choices"]

        webui_path = os.path.join(cfg_dir, "webui.json")
        webui = _read_json(webui_path, {})
        webui.update({
            "listen": "127.0.0.1",
            "port": int(self.state_ctx.get("ports", {}).get("web") or webui.get("port", 8090)),
            "upstream": p["upstream"],
            "model_id": p["model_id"],
            "model_name": p["model_name"],
        })
        if c.get("access") == "cloudflare":
            webui["auth_mode"] = "cloudflare"
            webui["require_access"] = True
            webui["cf_team_domain"] = c.get("cfDomain", "").strip()
            webui["cf_aud"] = c.get("cfAud", "").strip()
            if (c.get("cfAdmin") or "").strip():
                admins = list(webui.get("admins") or [])
                if c["cfAdmin"].strip() not in admins:
                    admins.append(c["cfAdmin"].strip())
                webui["admins"] = admins
        elif c.get("access") == "tailscale":
            # Tailscale Serve is a proxy: a no-sign-in server refuses proxied requests, so use built-in
            # sign-in (the first account is made at /auth/setup) with the tailnet address as its origin
            webui["auth_mode"] = "builtin"
            webui["require_access"] = False
            if str(p.get("access_url") or "").startswith("https://"):
                webui["public_url"] = p["access_url"]
        else:
            webui["auth_mode"] = webui.get("auth_mode") if webui.get("auth_mode") == "builtin" else "local"
            webui["require_access"] = False

        harness = (c.get("codeHarness") or "native") if c.get("code") else None
        needs_native = harness == "native"
        needs_claude = harness in ("claude", "both")
        needs_qwen = harness in ("qwen", "both")
        wants_api = bool(c.get("api")) or needs_native or (needs_claude and c.get("claudeProvider", "proxy") == "proxy")

        if wants_api:
            webui["api_users"] = webui.get("api_users") or "*"
            webui["api_models_from"] = "http://127.0.0.1:8081"

        if c.get("code"):
            if harness == "native":
                webui["code_agents"] = {"enabled": ["native"], "default": "native"}
            elif harness == "claude":
                webui["code_agents"] = {"enabled": ["claude"], "default": "claude"}
            elif harness == "both":
                webui["code_agents"] = {"enabled": ["claude", "qwen"], "default": "claude"}
            elif harness == "qwen":
                webui["code_agents"] = {"enabled": ["qwen"], "default": "qwen"}
            elif harness == "custom":
                cid = (c.get("customAgentId") or "custom-agent").strip()
                clabel = (c.get("customAgentLabel") or cid).strip()
                ccmd = (c.get("customAgentCmd") or "").strip()
                cargs = (c.get("customAgentArgs") or "--acp").split()
                webui["code_agents"] = {
                    "enabled": [cid],
                    "default": cid,
                    "allow_unverified": True,
                    "definitions": [{
                        "id": cid,
                        "label": clabel,
                        "description": f"Custom ACP harness ({ccmd}).",
                        "protocol": "acp",
                        "verified": True,
                        "command": ccmd,
                        "args": cargs,
                        "env": {"SHIEL_MODEL_KEY": "{api_key}", "ANTHROPIC_BASE_URL": "{anthropic_url}", "ANTHROPIC_AUTH_TOKEN": "{api_key}"},
                        "capabilities": {"images": True, "resume": True},
                    }],
                }
            if needs_claude:
                cprov = c.get("claudeProvider", "proxy")
                ckey = (c.get("claudeApiKey") or "").strip()
                if cprov == "anthropic":
                    webui["claude"] = {"provider": "anthropic", **({"api_key": ckey} if ckey else {"use_oauth": True})}
                else:
                    webui["claude"] = {"provider": "proxy", "model": p["model_id"]}

        # Code mode: no sign-in (local) and the first built-in account may already use it; behind
        # Cloudflare Access the admin named in setup is added to code_users
        if c.get("code") and c.get("access") == "cloudflare" and (c.get("cfAdmin") or "").strip():
            users = [u for u in webui.get("code_users") or [] if isinstance(u, str)]
            if c["cfAdmin"].strip().lower() not in {u.strip().lower() for u in users}:
                users.append(c["cfAdmin"].strip())
            webui["code_users"] = users

        if c.get("search") == "searxng":
            searx = normalize_searx_url(c.get("searxUrl"))
            if not searx:   # SearXNG that setup runs in Docker: the port that step publishes
                port = next((it["params"].get("port", 8888) for it in self.items if it["kind"] == "searxng_docker"), None)
                searx = f"http://127.0.0.1:{int(port)}/search" if port else ""
            if searx:
                webui["searxng_url"] = searx

        _write_json(webui_path, webui)

        if c.get("search") == "brave" and (c.get("braveKey") or "").strip():
            _write_secret_file(os.path.join(cfg_dir, "brave-api-key"), c["braveKey"].strip() + "\n")

        if p.get("has_images"):
            ig_path = os.path.join(cfg_dir, "imagegen.json")
            ig = _read_json(ig_path, {})
            if p.get("uses_dt"):
                ig["drawthings"] = True
                dt_cli = self.state_ctx.get("drawthings_cli") or c.get("dtPath") or os.path.join(self.paths["local_bin"], "draw-things-cli")
                if dt_cli:
                    ig["drawthings_cli"] = os.path.expanduser(dt_cli)
            if p.get("uses_comfy") and c.get("comfy") == "url" and c.get("comfyUrl"):
                ig["comfy"] = c["comfyUrl"].strip().rstrip("/")   # the key imagegen reads
            _write_json(ig_path, ig)

        if wants_api:
            proxy_path = os.path.join(cfg_dir, "api-proxy.json")
            if not os.path.exists(proxy_path):
                lora_info = self.state_ctx.get("lora_info") or {}
                proxy_models = {p["model_id"]: {"lora": []}}
                if lora_info.get("protocol") == "radiance":
                    aname = lora_info.get("adapter_name", "unfiltered")
                    proxy_models = {
                        p["model_id"]: {},
                        f"{p['model_id']}-unfiltered": {"model": f"{p['model_id']}:{aname}"},
                    }
                elif self.state_ctx.get("lora_path"):
                    proxy_models = {
                        p["model_id"]: {"lora": [{"id": 0, "scale": 0.0}]},
                        f"{p['model_id']}-unfiltered": {"model": p["model_id"], "lora": [{"id": 0, "scale": 1.0}]},
                    }
                _write_json(proxy_path, {
                    "listen": "127.0.0.1",
                    "port": 8081,
                    "upstream": p["upstream"],
                    "models": proxy_models,
                })

        active_engine = self.state_ctx.get("active_engine")
        llama_bin = self.state_ctx.get("llama_bin", "")
        if not llama_bin and active_engine and active_engine.get("family") == "llama":
            llama_bin = active_engine.get("bin", "")

        stack = {
            "version": 1,
            "installed_at": int(time.time()),
            "app_dir": self.paths["app_dir"],
            "config_dir": cfg_dir,
            "os_kind": self.probe.get("osKind"),
            "accel": self.probe.get("accel"),
            "backend": c.get("backend", "managed"),
            "model_id": p["model_id"],
            "model_name": p["model_name"],
            "upstream": p["upstream"],
            "access": c.get("access", "local"),
            "access_url": p.get("access_url", "http://127.0.0.1:8090"),
            "autostart": bool(c.get("autostart", True)),
            "code": bool(c.get("code")),
            "code_qwen": needs_qwen,
            "code_harness": harness or "",
            "api": wants_api,
            "llama_bin": llama_bin,
            "model_path": self.state_ctx.get("model_path", ""),
            "mmproj_path": self.state_ctx.get("mmproj_path", ""),
            "lora_path": self.state_ctx.get("lora_path", ""),
            "llama_run": p.get("llama_run"),
        }
        if self.state_ctx.get("lora_info"):
            stack["lora_info"] = self.state_ctx["lora_info"]
        if active_engine:
            stack["engine"] = active_engine
        if self.state_ctx.get("benchmark"):
            stack["benchmark"] = self.state_ctx["benchmark"]
        if stack["backend"] == "managed" and llama_bin:
            spec_type = llama_spec_type(llama_bin, self.paths)
            if spec_type:
                stack["spec_type"] = spec_type
        _write_json(os.path.join(cfg_dir, "stack.json"), stack)
        self.state_ctx["stack"] = stack

        if stack["backend"] == "managed" and stack["model_path"]:
            run = stack.get("llama_run") or {}
            extra = []
            if stack.get("mmproj_path"):
                extra.extend(["--mmproj", stack["mmproj_path"]])
            if stack.get("lora_path"):
                extra.extend(["--lora-scaled", f"{stack['lora_path']}:0"])
            if int(run.get("n_cpu_moe") or 0) > 0:
                extra.extend(["--n-cpu-moe", str(int(run["n_cpu_moe"]))])
            kv_type = setup_plan.normalize_kv_type(run.get("kv_type")) or setup_plan.DEFAULT_KV_TYPE
            extra.extend(["-ctk", kv_type, "-ctv", kv_type])
            if stack.get("spec_type"):
                extra.extend(["--spec-type", stack["spec_type"]])
            env_path = os.path.join(cfg_dir, "llama-server.env")
            with open(env_path, "w", encoding="utf-8") as f:
                f.write(
                    f"LLAMA_SERVER={stack['llama_bin']}\n"
                    f"MODEL={stack['model_path']}\n"
                    f"MODEL_ALIAS={stack['model_id']}\n"
                    f"GPU_LAYERS={run.get('ngl', 999)}\n"
                    f"CTX={run.get('ctx', 65536)}\n"
                    f"PARALLEL={run.get('parallel', 2)}\n"
                    f"PORT={model_port(stack)}\n"
                    f"EXTRA_ARGS={' '.join(extra)}\n"
                )

    def _do_install_services(self, idx, p):
        stack = self.state_ctx.get("stack") or _read_json(os.path.join(self.paths["config_dir"], "stack.json"), {})
        os_kind = p.get("os_kind", self.probe.get("osKind", "linux"))
        autostart = bool(p.get("autostart", True))
        py = _python_bin(self.paths["app_dir"])
        app_dir = self.paths["app_dir"]
        self._check_ports(stack, p)   # before anything is written or started
        os.makedirs(self.paths["logs_dir"], exist_ok=True)

        services = []
        if stack.get("backend") == "managed" and stack.get("model_path"):
            srv_spec = engine_server_spec(stack, self.paths)
            eng_name = (stack.get("engine") or {}).get("name") or "llama-server"
            services.append(("server", "local.shiel.server", "shiel-server", f"{eng_name} (Shiel's model)",
                             srv_spec["argv"], os.path.join(self.paths["logs_dir"], "llama-server.log"),
                             srv_spec.get("env") or {}, srv_spec.get("working_dir") or app_dir))
        services.append(("app", "local.shiel.app", "shiel-app", "Shiel web workspace",
                         [py, "-I", os.path.join(app_dir, "server.py")], os.path.join(self.paths["logs_dir"], "webui.log"),
                         {}, app_dir))
        if stack.get("api"):
            services.append(("apiproxy", "local.shiel.apiproxy", "shiel-apiproxy", "Shiel model API proxy",
                             [py, "-I", os.path.join(app_dir, "api_proxy.py")], os.path.join(self.paths["logs_dir"], "apiproxy.log"),
                             {}, app_dir))
        if stack.get("code") and stack.get("code_qwen", True) and os_kind != "windows":
            services.append(("code", "local.shiel.code", "shiel-code", "Qwen Code daemon for Shiel",
                             [os.path.join(app_dir, "deploy", "shiel-code.sh")], os.path.join(self.paths["logs_dir"], "code.log"),
                             {}, app_dir))

        base_env = {"SHIEL_CONFIG_DIR": self.paths["config_dir"]}
        autostart_failed = False
        if autostart and os_kind == "mac" and shutil.which("launchctl"):
            os.makedirs(self.paths["launch_agents"], exist_ok=True)
            uid = os.getuid()
            for _, label, _, _, argv, logf, extra_env, wdir in services:
                plist_path = os.path.join(self.paths["launch_agents"], f"{label}.plist")
                with open(plist_path, "wb") as f:
                    f.write(render_launchd_plist(label, argv, logf, working_dir=wdir, env={**base_env, **extra_env}))
                self.run_cmd(["launchctl", "bootout", f"gui/{uid}/{label}"], capture_output=True, check=False)
                r1 = self.run_cmd(["launchctl", "bootstrap", f"gui/{uid}", plist_path], capture_output=True, text=True, check=False)
                r2 = self.run_cmd(["launchctl", "kickstart", "-k", f"gui/{uid}/{label}"], capture_output=True, text=True, check=False)
                if not (_rc_ok(r1) and _rc_ok(r2)):
                    autostart_failed = True
                    self._log(f"  couldn't register {label} to start with this computer: {_cmd_text(r1, r2)}")
                    break
            if not autostart_failed:
                return
            for _, label, _, _, _, _, _, _ in services:   # undo partial registration before starting directly
                self.run_cmd(["launchctl", "bootout", f"gui/{uid}/{label}"], capture_output=True, check=False)

        elif autostart and os_kind == "linux" and shutil.which("systemctl"):
            os.makedirs(self.paths["systemd_user"], exist_ok=True)
            sd_env = systemd_user_env()

            def systemctl(*args):
                return self.run_cmd(["systemctl", "--user", *args], capture_output=True, text=True, check=False, env=sd_env)

            unit_names, unit_paths = [], []
            has_server = any(unit == "shiel-server" for _, _, unit, *_ in services)
            for _, _, unit, desc, argv, logf, extra_env, wdir in services:
                upath = os.path.join(self.paths["systemd_user"], f"{unit}.service")
                with open(upath, "w", encoding="utf-8") as f:
                    f.write(render_systemd_unit(desc, argv, wdir, env={**base_env, **extra_env}, log_path=logf,
                                                after="shiel-server.service" if has_server and unit != "shiel-server" else None))
                unit_names.append(f"{unit}.service")
                unit_paths.append(upath)
            r0 = systemctl("daemon-reload")
            r1 = systemctl("enable", "--now", *unit_names) if _rc_ok(r0) else r0
            if _rc_ok(r0) and _rc_ok(r1):
                self._enable_linger(idx, sd_env)
                return
            autostart_failed = True
            why = _cmd_text(r0, r1)
            self._log("  couldn't register Shiel to start with this computer: "
                      + (systemd_user_hint(why) or why or "systemctl --user failed"))
            systemctl("disable", "--now", *unit_names)
            for upath in unit_paths:   # a later login would otherwise start a second copy beside the ones started below
                try:
                    os.remove(upath)
                except OSError:
                    pass

        # Windows, autostart=False, or autostart registration failed: start directly via detached background processes
        pid_file = os.path.join(self.paths["config_dir"], "pids.json")
        pids = {}
        for role, _, _, _, argv, logf, extra_env, wdir in services:
            with open(logf, "ab") as lf:
                proc_env = {**os.environ, **base_env, **extra_env}
                kwargs = {"cwd": wdir, "stdout": lf, "stderr": lf, "env": proc_env}
                if os.name == "nt":
                    # no console window a user could close; the processes outlive this one
                    kwargs["creationflags"] = (getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
                                               | getattr(subprocess, "DETACHED_PROCESS", 0x00000008))
                else:
                    kwargs["start_new_session"] = True
                proc = subprocess.Popen(argv, **kwargs)
                pids[role] = proc.pid
        _write_json(pid_file, pids)

        if autostart and os_kind == "windows":
            shiel_cmd = os.path.join(os.path.dirname(self.paths["logs_dir"]), "bin", "shiel.cmd")
            if os.path.isfile(shiel_cmd):
                r = self.run_cmd(["schtasks", "/Create", "/F", "/SC", "ONLOGON", "/TN", "Shiel", "/TR", f'"{shiel_cmd}" start'],
                                 capture_output=True, text=True, check=False)
                if not _rc_ok(r):
                    autostart_failed = True
                    self._log(f"  couldn't register Shiel to start with this computer: {_cmd_text(r)}")
            else:
                autostart_failed = True
        if autostart_failed:
            self._log("  Shiel is running now but will not start by itself when you turn on the computer")
            self._update_item(idx, note="Shiel will not start by itself when you turn on the computer")

    def _enable_linger(self, idx, env):
        """Keep the user's services running after logout and start them at boot (loginctl enable-linger).
        Needs no sudo for your own account on most desktops; if it is refused, say what to run."""
        if not shutil.which("loginctl"):
            return
        user = os.environ.get("USER") or os.environ.get("LOGNAME") or "$USER"
        shown = self.run_cmd(["loginctl", "show-user", user, "--property=Linger", "--value"],
                             capture_output=True, text=True, check=False, env=env)
        if _rc_ok(shown) and str(getattr(shown, "stdout", "") or "").strip().lower() == "yes":
            return
        r = self.run_cmd(["loginctl", "enable-linger"], capture_output=True, text=True, check=False, env=env)
        if not _rc_ok(r):
            self._log("  couldn't turn on lingering; Shiel stops when you log out. "
                      f"Run: sudo loginctl enable-linger {user}")
            self._update_item(idx, note=f"Shiel stops when you log out. To keep it running, run: sudo loginctl enable-linger {user}")

    @staticmethod
    def _port_of(url, default):
        try:
            return urllib.parse.urlsplit(url).port or default
        except ValueError:
            return default

    def _check_ports(self, stack, p):
        """Raise a "port" error early when the web app or model port is held by something other than Shiel."""
        health = next((it["params"] for it in self.items if it["kind"] == "health_check"), {})
        web_url = (health.get("webui_url") or "http://127.0.0.1:8090").rstrip("/")
        checks = [("Shiel", web_url, "/api/config", self._port_of(web_url, 8090))]
        if stack.get("backend") == "managed" and stack.get("model_path"):
            up = (stack.get("upstream") or health.get("upstream") or "http://127.0.0.1:8080").rstrip("/")
            checks.append(("model", up, "/v1/models", self._port_of(up, 8080)))
        for label, base, probe_path, port in checks:
            host = urllib.parse.urlsplit(base).hostname or "127.0.0.1"
            if host not in ("127.0.0.1", "localhost", "::1"):
                continue
            if not _port_in_use(host, port):
                continue
            if _answers_json(base + probe_path):
                continue   # already Shiel's own (an earlier install or a restart)
            raise SetupError(f"Port {port} ({label}) is already used by another program on this computer",
                             kind="port")

    HEALTH_WEB_SECONDS = 45
    HEALTH_MODEL_SECONDS = 180

    def _do_health_check(self, idx, p):
        webui_url = p["webui_url"].rstrip("/") + "/api/config"
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        deadline = time.time() + self.HEALTH_WEB_SECONDS
        last_err = "no response"
        while True:
            try:
                with opener.open(webui_url, timeout=2) as r:
                    if r.status < 500:
                        break
            except Exception as e:
                last_err = str(e)
            if time.time() >= deadline:
                raise SetupError(f"Shiel did not answer at {webui_url} within {self.HEALTH_WEB_SECONDS} s ({last_err}). "
                                 "Check the logs and retry.")
            time.sleep(1.0)
        self._update_item(idx, p=0.4)

        upstream = (p.get("upstream") or "").rstrip("/")
        if not (p.get("managed_llama") and upstream):
            return
        models_url = upstream + "/v1/models"
        deadline = time.time() + self.HEALTH_MODEL_SECONDS
        started = time.time()
        last_err = "no response"
        while True:
            try:
                with opener.open(models_url, timeout=3) as r:
                    if r.status < 500:
                        return
            except urllib.error.HTTPError as e:
                if e.code < 500:
                    return   # answering (a protected or older server)
                last_err = f"HTTP {e.code} (still loading)"
            except Exception as e:
                last_err = str(e)
            if time.time() >= deadline:
                break
            self._update_item(idx, p=round(0.4 + 0.55 * min(1.0, (time.time() - started) / self.HEALTH_MODEL_SECONDS), 3))
            time.sleep(2.0)
        tail = self._log_tail(os.path.join(self.paths["logs_dir"], "llama-server.log"), 20)
        gone = engine_scan.engine_path_problem(self.state_ctx.get("stack")) if engine_scan else ""
        raise SetupError(
            (gone + "\n" if gone else "")
            + f"The model server did not answer at {models_url} within {self.HEALTH_MODEL_SECONDS} s ({last_err})."
            + (f"\nLast lines of its log:\n{tail}" if tail else ""),
            kind="engine", plain=gone or None)

    @staticmethod
    def _log_tail(path, n=20):
        try:
            with open(path, "rb") as f:
                f.seek(0, os.SEEK_END)
                size = f.tell()
                f.seek(max(0, size - 64 * 1024))
                data = f.read().decode("utf-8", errors="replace")
        except OSError:
            return ""
        return "\n".join(data.splitlines()[-n:])
