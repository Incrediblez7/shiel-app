"""Heterogeneous inference engine worker adapters for Shiel.

Provides a unified `EngineWorker` abstraction across:
  - `LlamaRouterWorker`: manages a single `llama-server` process in Router Mode
    (`--models-preset` + `--no-models-autoload`), serializing explicit model
    loads/unloads and slot save/restore operations.
  - `StandaloneProcessWorker`: manages per-model subprocesses for `llama`,
    `strata`, `basalt`, and `radiance` engines, with optional `cuda-checkpoint`
    sleep/wake via an injectable `memctl` helper.
  - `ExternalEndpointWorker`: routes requests to an externally managed endpoint
    (e.g., Ollama, LM Studio, or an external llama-server).

llama-server's host prompt cache (`--cache-ram`) defaults to 8 GiB, which pushes every llama
model about 8 GB past its memory budget. Both llama workers therefore cap it to the host's RAM
class (`default_cache_ram_mib`: 512 MiB under 12 GB, 2048 under 28 GB, 4096 under 56 GB, none
above), unless the model's `extra_args` name `--cache-ram` / `-cram` or the `models.json` policy
sets `cache_ram_mib` (-1 = no limit, 0 = off). Strata, Basalt and Radiance never get the flag.

Standard library + repo imports only.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from typing import Any

try:
    import engine_bench
except ImportError:  # pragma: no cover - defensive fallback if imported standalone
    engine_bench = None

try:
    import setup_plan
except ImportError:  # pragma: no cover - defensive fallback if imported standalone
    setup_plan = None

from shiel.runtime import chat_templates


log = logging.getLogger(__name__)

_ALLOWED_LOAD_MODES = ("mmap", "none", "dio")
_ENGINE_DEFAULT_BINS = {
    "llama": "llama-server",
    "strata": "strata-server",
    "basalt": "basalt",
    "radiance": "radiance",
}


# (upper bound of total host RAM in GB, --cache-ram MiB), first match wins; at or above the last
# bound the flag is left off and llama.cpp keeps its 8192 MiB default. The default 8 GiB prompt
# cache pushed every model about 8 GB past its budget in the 2026-12-11 tier benchmark, and an
# 8 GB-class machine has only ~5.5 GB for the model.
_CACHE_RAM_TABLE_MIB = ((12.0, 512), (28.0, 2048), (56.0, 4096))


def default_cache_ram_mib(total_ram_gb: float) -> int | None:
    """`--cache-ram` MiB for a host with `total_ram_gb` of RAM; None = unknown or big enough to
    keep llama.cpp's own default (no flag emitted)."""
    try:
        gb = float(total_ram_gb or 0)
    except (TypeError, ValueError):
        return None
    if gb <= 0:
        return None
    for limit, mib in _CACHE_RAM_TABLE_MIB:
        if gb < limit:
            return mib
    return None


def _cache_ram_args(
    extra_args: list[str] | None,
    total_ram_gb: float,
    override_mib: int | None = None,
) -> list[str]:
    """`--cache-ram` for a llama launch: skipped when `extra_args` already name it (`--cache-ram`,
    `-cram`, or the `=N` form), else the policy `override_mib` (-1 and 0 pass through), else the
    default for the host's RAM class."""
    for arg in extra_args or ():
        a = str(arg)
        if a in ("--cache-ram", "-cram") or a.startswith("--cache-ram="):
            return []
    mib = int(override_mib) if override_mib is not None else default_cache_ram_mib(total_ram_gb)
    return [] if mib is None else ["--cache-ram", str(mib)]


def _host_ram_gb(memctl: Any) -> float:
    """Total host RAM from `memctl.snapshot()`; 0.0 (unknown) when there is no memctl or it fails."""
    if memctl is None:
        return 0.0
    try:
        return float(memctl.snapshot().total_ram_gb or 0.0)
    except Exception:
        return 0.0


def _kv_cache_args(spec: Any, extra_args: list[str] | None = None) -> list[str]:
    """`-ctk/-ctv` for a llama launch from the spec's `kv_type` (default q8_0; "f16" opts out).

    K and V always get the same type (mixed types are 5-9x slower on Metal), see
    `setup_plan.effective_kv_types`: a side named in `extra_args` wins, a lone `-ctk` or `-ctv`
    sets both, and if both are given and differ K wins. Flags already in `extra_args` with the right
    value are not emitted twice; a differing one is replaced by `_fix_kv_extra_args`."""
    if setup_plan is None:
        return []
    k_t, v_t = setup_plan.effective_kv_types(_spec_get(spec, "kv_type"), extra_args or [])
    k_set, v_set = setup_plan.kv_types_from_args(extra_args or [])
    out: list[str] = []
    if not k_set:
        out += ["-ctk", k_t]
    if not v_set:
        out += ["-ctv", v_t]
    return out


def _fix_kv_extra_args(extra_args: list[str] | None) -> list[str]:
    """`extra_args` with a conflicting V cache type removed (logged), so K and V match."""
    args = list(extra_args or [])
    if setup_plan is None or not setup_plan.kv_args_mixed(args):
        return args
    log.warning("extra_args set different -ctk/-ctv types (%s); using the K type for both",
                setup_plan.kv_types_from_args(args))
    out, i = [], 0
    while i < len(args):
        flag, eq, _ = str(args[i]).partition("=")
        if flag in ("-ctv", "--cache-type-v"):
            i += 1 if eq else 2
            continue
        out.append(args[i])
        i += 1
    return out + ["-ctv", setup_plan.kv_types_from_args(args)[0]]


def _spec_get(spec: Any, key: str, default: Any = None) -> Any:
    """Read `key` from either a dict-like or attribute-bearing ModelSpec."""
    if spec is None:
        return default
    if isinstance(spec, dict):
        return spec.get(key, default)
    return getattr(spec, key, default)


def _result_ok(res: Any) -> bool:
    """Interpret either a boolean or an ActionResult-like object with `.ok`."""
    if isinstance(res, dict) and "ok" in res:
        return bool(res["ok"])
    if hasattr(res, "ok"):
        return bool(getattr(res, "ok"))
    return bool(res)


def _sanitize_load_mode(mode: Any) -> str:
    """Normalize load_mode to a safe value (`mmap`, `none`, or `dio`); never emit `mlock`."""
    val = str(mode or "mmap").strip().lower()
    if val == "mlock" or val not in _ALLOWED_LOAD_MODES:
        return "mmap"
    return val


def pick_free_port(host: str = "127.0.0.1") -> int:
    """Bind an ephemeral socket on port 0 and return the assigned port number."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def _default_http_fn(
    method: str,
    url: str,
    payload: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = 10.0,
) -> tuple[int, Any]:
    """Perform a localhost-safe HTTP JSON request bypassing system proxies."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    hdrs = dict(headers or {})
    data = None
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method.upper())
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw) if raw.strip() else {}
            except ValueError:
                parsed = raw
            return int(resp.status), parsed
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace") if exc.fp else ""
        try:
            parsed = json.loads(raw) if raw.strip() else {"error": str(exc)}
        except ValueError:
            parsed = {"error": raw or str(exc)}
        return int(exc.code), parsed
    except OSError as exc:
        return 0, {"error": str(exc)}


def _default_popen_fn(
    argv: list[str],
    *,
    env: dict[str, str] | None = None,
    cwd: str | None = None,
    log_path: str | None = None,
) -> subprocess.Popen[Any]:
    """Spawn a background engine subprocess with merged environment.

    Output goes to `log_path` (appended) when given, else is discarded.
    """
    proc_env = os.environ.copy()
    if env:
        proc_env.update(env)
    out: Any = subprocess.DEVNULL
    if log_path:
        try:
            os.makedirs(os.path.dirname(log_path) or ".", exist_ok=True)
            out = open(log_path, "ab")  # noqa: SIM115 - the child keeps its own copy
        except OSError:
            out = subprocess.DEVNULL
    try:
        return subprocess.Popen(
            argv,
            env=proc_env,
            cwd=cwd or None,
            stdout=out,
            stderr=subprocess.STDOUT if out is not subprocess.DEVNULL else subprocess.DEVNULL,
        )
    finally:
        if out is not subprocess.DEVNULL:
            out.close()


def _read_api_key(api_key: str = "", api_key_file: str | None = None) -> str:
    if api_key:
        return str(api_key).strip()
    if api_key_file and os.path.isfile(api_key_file):
        try:
            with open(api_key_file, encoding="utf-8") as f:
                return f.readline().strip()
        except OSError:
            return ""
    return ""


def _auth_headers(api_key: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {api_key}"} if api_key else {}


def _terminate_proc(
    proc: Any,
    *,
    wait_timeout_s: float = 5.0,
    cleanup_cmd: list[str] | None = None,
    run_cmd_fn=subprocess.run,
) -> None:
    """Gracefully terminate a subprocess (SIGTERM -> wait -> SIGKILL) and run cleanup."""
    if proc is not None and proc.poll() is None:
        try:
            proc.terminate()
            proc.wait(timeout=wait_timeout_s)
        except Exception:
            try:
                proc.kill()
                proc.wait(timeout=3)
            except Exception:
                pass
    if cleanup_cmd:
        try:
            run_cmd_fn(cleanup_cmd, capture_output=True, check=False, timeout=10)
        except Exception:
            pass


def _extract_lora_scaled(spec: Any) -> str:
    """llama-server's --lora-scaled value. Named adapters all load at scale 0, in list order
    (requests pick one and its scale; see registry.route_lora_request); a legacy single
    adapter keeps its configured launch scale."""
    lora = _spec_get(spec, "lora")
    if isinstance(lora, dict) and isinstance(lora.get("adapters"), list):
        from shiel.runtime.registry import lora_adapters  # lazy: registry pulls in setup/hw probes
        return ",".join(f"{a['path']}:0" for a in lora_adapters(lora))
    if isinstance(lora, dict) and lora.get("path"):
        scale = lora.get("scale", 0)
        return f"{lora['path']}:{scale}"
    return ""


def build_llama_preset_ini(
    specs: list[Any],
    slot_save_dir: str = "",
    sleep_idle_s: int = -1,
) -> str:
    """Generate a `llama-server --models-preset` INI configuration from llama ModelSpecs."""
    lines = [
        "[global]",
        "flash-attn = on",
        "jinja = true",
        "kv-unified = true",
        "load-mode = mmap",
    ]
    if sleep_idle_s is not None and int(sleep_idle_s) > 0:
        lines.append(f"sleep-idle-seconds = {int(sleep_idle_s)}")

    for spec in specs or ():
        engine = str(_spec_get(spec, "engine", "llama") or "llama").strip().lower()
        if engine != "llama":
            continue
        model_id = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "default")
        model_path = str(_spec_get(spec, "path", "") or "")
        mmproj = str(_spec_get(spec, "mmproj", "") or "")
        ctx = max(1, int(_spec_get(spec, "ctx", 65536) or 65536))
        parallel = max(1, int(_spec_get(spec, "parallel", 1) or 1))
        load_mode = _sanitize_load_mode(_spec_get(spec, "load_mode", "mmap"))
        lora_scaled = _extract_lora_scaled(spec)
        hybrid_ssm = bool(_spec_get(spec, "hybrid_ssm", False))
        slot_save = bool(_spec_get(spec, "slot_save", False))

        lines.append("")
        lines.append(f"[{model_id}]")
        if model_path:
            lines.append(f"model = {model_path}")
        if mmproj:
            lines.append(f"mmproj = {mmproj}")
        lines.append(f"ctx-size = {ctx * parallel}")
        lines.append(f"parallel = {parallel}")
        lines.append(f"load-mode = {load_mode}")
        lines.append("flash-attn = on")
        lines.append("jinja = true")
        lines.append("kv-unified = true")
        if setup_plan is not None:   # the INI carries no extra_args, so fold their -ctk/-ctv in here
            k_t, v_t = setup_plan.effective_kv_types(
                _spec_get(spec, "kv_type"), [str(a) for a in (_spec_get(spec, "extra_args") or [])])
            lines.append(f"cache-type-k = {k_t}")
            lines.append(f"cache-type-v = {v_t}")
        if lora_scaled:
            lines.append(f"lora-scaled = {lora_scaled}")
        template = chat_templates.resolve(spec)
        if template:
            lines.append(f"chat-template-file = {template}")
        if slot_save and not hybrid_ssm and slot_save_dir:
            lines.append(f"slot-save-path = {slot_save_dir}")
        if sleep_idle_s is not None and int(sleep_idle_s) > 0:
            lines.append(f"sleep-idle-seconds = {int(sleep_idle_s)}")

    return "\n".join(lines) + "\n"


def _parse_models_status(body: Any, model_id: str) -> str:
    """Extract status string for `model_id` from a llama-server `/models` JSON payload."""
    entries: list[Any] = []
    if isinstance(body, dict):
        if isinstance(body.get("data"), list):
            entries = body["data"]
        elif isinstance(body.get("models"), list):
            entries = body["models"]
    elif isinstance(body, list):
        entries = body

    for item in entries:
        if not isinstance(item, dict):
            continue
        item_id = item.get("id") or item.get("model") or item.get("name")
        if item_id != model_id:
            continue
        status = item.get("status")
        if isinstance(status, dict):
            return str(status.get("value") or status.get("state") or "").strip().lower()
        if status is not None:
            return str(status).strip().lower()
    return ""


class EngineWorker:
    """Abstract base class for inference engine lifecycle workers."""

    def load_model(self, spec: Any, timeout_s: float = 120.0) -> str:
        raise NotImplementedError

    def unload_model(self, model_id: str, timeout_s: float = 30.0) -> bool:
        raise NotImplementedError

    def sleep_model(self, model_id: str) -> bool:
        return self.unload_model(model_id)

    def wake_model(
        self,
        model_id: str,
        spec: Any = None,
        timeout_s: float = 120.0,
    ) -> str:
        if spec is None:
            raise ValueError(f"Cannot wake model {model_id!r} without a ModelSpec")
        return self.load_model(spec, timeout_s=timeout_s)

    def save_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return False

    def restore_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return False

    def health(self, model_id: str | None = None) -> bool:
        return False

    def endpoint_url(self, model_id: str) -> str | None:
        return None

    def pid(self, model_id: str) -> int | None:
        return None

    def launched_spec(self, model_id: str) -> Any:
        """The spec the running engine for `model_id` was started with, or None if unknown/not running."""
        return None

    def stop_all(self) -> None:
        return None


class LlamaRouterWorker(EngineWorker):
    """Supervises a single `llama-server` instance in Router Mode.

    Starts `llama-server` with `--models-preset` and `--no-models-autoload` so
    Shiel's broker can serialize all loads/unloads and avoid upstream `unload_lru()`
    TOCTOU races. `--cache-ram` is a server-wide flag, so the router gets one capped value
    (see `default_cache_ram_mib`; `cache_ram_mib` overrides) in its own argv.
    """

    def __init__(
        self,
        *,
        llama_bin: str = "llama-server",
        host: str = "127.0.0.1",
        port: int | None = None,
        ini_path: str | None = None,
        models_max: int = 4,
        api_key_file: str | None = None,
        api_key: str = "",
        slot_save_dir: str = "",
        sleep_idle_s: int = -1,
        memctl: Any = None,
        cache_ram_mib: int | None = None,
        env: dict[str, str] | None = None,
        working_dir: str | None = None,
        popen_fn=None,
        http_fn=None,
        port_fn=None,
        sleep_fn=None,
        startup_timeout_s: float = 120.0,
        poll_interval_s: float = 0.2,
    ) -> None:
        self.llama_bin = llama_bin
        self.host = host
        self._explicit_port = port
        self._port = port
        self._ini_path = ini_path
        self._owns_ini = False
        self.models_max = max(1, int(models_max))
        self.api_key_file = api_key_file
        self.api_key = _read_api_key(api_key, api_key_file)
        self.slot_save_dir = slot_save_dir
        self.sleep_idle_s = int(sleep_idle_s)
        self.memctl = memctl
        self.cache_ram_mib = cache_ram_mib
        self.env = dict(env or {})
        self.working_dir = working_dir
        self._popen = popen_fn or _default_popen_fn
        self._http = http_fn or _default_http_fn
        self._pick_port = port_fn or pick_free_port
        self._sleep = sleep_fn or time.sleep
        self.startup_timeout_s = float(startup_timeout_s)
        self.poll_interval_s = float(poll_interval_s)

        self._lock = threading.RLock()
        self._proc: Any = None
        self._base_url: str | None = None
        self._specs: dict[str, Any] = {}
        self._loaded_models: set[str] = set()

    def _headers_for(self, spec: Any = None) -> dict[str, str]:
        key = str(_spec_get(spec, "api_key", "") or self.api_key or "")
        return _auth_headers(key)

    def _resolve_ini_path(self) -> str:
        if not self._ini_path:
            fd, path = tempfile.mkstemp(prefix="shiel-llama-router-", suffix=".ini")
            os.close(fd)
            self._ini_path = path
            self._owns_ini = True
        parent = os.path.dirname(os.path.abspath(self._ini_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        return self._ini_path

    def _wait_router_ready(self, base_url: str, timeout_s: float) -> None:
        deadline = time.monotonic() + timeout_s
        headers = self._headers_for()
        while True:
            if self._proc is not None and self._proc.poll() is not None:
                raise RuntimeError(
                    f"llama-server router exited early with code {self._proc.returncode}"
                )
            for path in ("/health", "/models"):
                status, _ = self._http("GET", f"{base_url}{path}", None, headers, 2.0)
                if 200 <= status < 400 or status in (401, 403):
                    return
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"llama-server router did not become ready within {timeout_s:.1f}s"
                )
            self._sleep(self.poll_interval_s)

    def ensure_running(
        self,
        specs: list[Any] | None = None,
        timeout_s: float | None = None,
    ) -> str:
        """Write/update the preset INI and start the router process if not running."""
        with self._lock:
            for spec in specs or ():
                mid = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "")
                if mid:
                    self._specs[mid] = spec

            ini_path = self._resolve_ini_path()
            ini_specs = list(self._specs.values()) if self._specs else list(specs or ())
            ini_text = build_llama_preset_ini(
                ini_specs,
                slot_save_dir=self.slot_save_dir,
                sleep_idle_s=self.sleep_idle_s,
            )
            with open(ini_path, "w", encoding="utf-8") as f:
                f.write(ini_text)

            if self._proc is not None and self._proc.poll() is None and self._base_url:
                return self._base_url

            port = self._explicit_port or self._pick_port(self.host)
            self._port = int(port)
            self._base_url = f"http://{self.host}:{self._port}"
            argv = [
                self.llama_bin,
                "--host",
                self.host,
                "--port",
                str(self._port),
                "--models-preset",
                ini_path,
                "--no-models-autoload",
                "--models-max",
                str(self.models_max),
            ]
            if self.api_key_file:
                argv.extend(["--api-key-file", self.api_key_file])
            if self.slot_save_dir:
                argv.extend(["--slot-save-path", self.slot_save_dir])
            if self.sleep_idle_s > 0:
                argv.extend(["--sleep-idle-seconds", str(self.sleep_idle_s)])
            argv.extend(_cache_ram_args(None, _host_ram_gb(self.memctl), self.cache_ram_mib))

            self._loaded_models.clear()
            try:
                self._proc = self._popen(argv, env=self.env or None, cwd=self.working_dir)
            except FileNotFoundError as exc:
                self._base_url = None
                raise RuntimeError(f"The engine at {self.llama_bin} is missing ({exc}).") from exc
            try:
                self._wait_router_ready(
                    self._base_url,
                    self.startup_timeout_s if timeout_s is None else float(timeout_s),
                )
            except Exception:
                _terminate_proc(self._proc)
                self._proc = None
                self._base_url = None
                raise
            return self._base_url

    def load_model(self, spec: Any, timeout_s: float = 120.0) -> str:
        """Load `spec` via router `POST /models/load` and wait until status is `loaded`."""
        model_id = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "")
        if not model_id:
            raise ValueError("ModelSpec missing required 'id'")

        with self._lock:
            self._specs[model_id] = spec
            base_url = self.ensure_running([spec], timeout_s=timeout_s)
            headers = self._headers_for(spec)

            status, body = self._http(
                "POST",
                f"{base_url}/models/load",
                {"model": model_id},
                headers,
                min(float(timeout_s), 30.0),
            )
            if status < 200 or status >= 400:
                raise RuntimeError(
                    f"Router failed to load {model_id!r}: HTTP {status} {body}"
                )

            deadline = time.monotonic() + float(timeout_s)
            while True:
                if self._proc is not None and self._proc.poll() is not None:
                    raise RuntimeError(
                        f"llama-server router exited while loading {model_id!r}"
                    )
                m_status, m_body = self._http(
                    "GET", f"{base_url}/models", None, headers, 5.0
                )
                if 200 <= m_status < 400:
                    state = _parse_models_status(m_body, model_id)
                    if state == "loaded":
                        self._loaded_models.add(model_id)
                        return base_url
                    if state in ("failed", "error"):
                        raise RuntimeError(
                            f"Router reported load failure for {model_id!r}: {m_body}"
                        )
                if time.monotonic() >= deadline:
                    raise TimeoutError(
                        f"Timed out waiting for {model_id!r} to load on router"
                    )
                self._sleep(self.poll_interval_s)

    def unload_model(self, model_id: str, timeout_s: float = 30.0) -> bool:
        """Unload `model_id` via router `POST /models/unload`."""
        with self._lock:
            if self._proc is None or self._proc.poll() is not None or not self._base_url:
                self._loaded_models.discard(model_id)
                return True
            headers = self._headers_for(self._specs.get(model_id))
            status, _ = self._http(
                "POST",
                f"{self._base_url}/models/unload",
                {"model": model_id},
                headers,
                float(timeout_s),
            )
            if 200 <= status < 400:
                self._loaded_models.discard(model_id)
                return True
            return False

    def sleep_model(self, model_id: str) -> bool:
        """Router mode falls back to unloading the idle model cleanly."""
        return self.unload_model(model_id)

    def wake_model(
        self,
        model_id: str,
        spec: Any = None,
        timeout_s: float = 120.0,
    ) -> str:
        with self._lock:
            target = spec or self._specs.get(model_id)
        if target is None:
            raise ValueError(f"No ModelSpec registered for {model_id!r}")
        return self.load_model(target, timeout_s=timeout_s)

    def _slot_action(
        self,
        action: str,
        model_id: str,
        slot_id: int,
        filename: str,
    ) -> bool:
        with self._lock:
            spec = self._specs.get(model_id)
            if spec is None:
                return False
            if _spec_get(spec, "hybrid_ssm", False) or not _spec_get(spec, "slot_save", False):
                return False
            if self._proc is None or self._proc.poll() is not None or not self._base_url:
                return False
            headers = self._headers_for(spec)
            url = f"{self._base_url}/slots/{int(slot_id)}?action={action}"
            status, _ = self._http(
                "POST",
                url,
                {"filename": filename, "model": model_id},
                headers,
                30.0,
            )
            return 200 <= status < 300

    def save_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return self._slot_action("save", model_id, slot_id, filename)

    def restore_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return self._slot_action("restore", model_id, slot_id, filename)

    def health(self, model_id: str | None = None) -> bool:
        with self._lock:
            if self._proc is None or self._proc.poll() is not None or not self._base_url:
                return False
            base_url = self._base_url
            spec = self._specs.get(model_id) if model_id else None
            headers = self._headers_for(spec)
            loaded_cached = model_id in self._loaded_models if model_id else False

        if model_id is None:
            status, _ = self._http("GET", f"{base_url}/health", None, headers, 3.0)
            return 200 <= status < 400

        status, body = self._http("GET", f"{base_url}/models", None, headers, 3.0)
        if 200 <= status < 400:
            state = _parse_models_status(body, model_id)
            if state:
                return state == "loaded"
        h_status, _ = self._http("GET", f"{base_url}/health", None, headers, 3.0)
        return (200 <= h_status < 400) and loaded_cached

    def endpoint_url(self, model_id: str) -> str | None:
        with self._lock:
            if (
                self._proc is not None
                and self._proc.poll() is None
                and self._base_url
                and model_id in self._loaded_models
            ):
                return self._base_url
            return None

    def pid(self, model_id: str | None = None) -> int | None:
        with self._lock:
            if self._proc is not None and self._proc.poll() is None:
                return getattr(self._proc, "pid", None)
            return None

    def stop_all(self) -> None:
        with self._lock:
            _terminate_proc(self._proc)
            self._proc = None
            self._base_url = None
            self._loaded_models.clear()
            if self._owns_ini and self._ini_path and os.path.exists(self._ini_path):
                try:
                    os.unlink(self._ini_path)
                except OSError:
                    pass
                self._ini_path = None
                self._owns_ini = False


class StandaloneProcessWorker(EngineWorker):
    """Manages per-model subprocesses across `llama`, `strata`, `basalt`, and `radiance`.

    llama launches also get `--cache-ram` sized to the host's total RAM (`default_cache_ram_mib`,
    read once from `memctl.snapshot()`; `cache_ram_mib` overrides, -1 = no limit, 0 = off). Other
    engines never get it."""

    def __init__(
        self,
        *,
        host: str = "127.0.0.1",
        llama_bin: str = "llama-server",
        strata_bin: str = "strata-server",
        basalt_bin: str = "basalt",
        radiance_bin: str = "radiance",
        paths: dict[str, str] | None = None,
        api_key_file: str | None = None,
        api_key: str = "",
        slot_save_dir: str = "",
        sleep_idle_s: int = -1,
        memctl: Any = None,
        cache_ram_mib: int | None = None,
        popen_fn=None,
        http_fn=None,
        port_fn=None,
        sleep_fn=None,
        run_cmd_fn=None,
        poll_interval_s: float = 0.2,
        log_dir: str = "",
    ) -> None:
        self.host = host
        self.log_dir = str(log_dir or "")
        self.llama_bin = llama_bin
        self.strata_bin = strata_bin
        self.basalt_bin = basalt_bin
        self.radiance_bin = radiance_bin
        self._explicit_paths = dict(paths) if paths else None
        self._temp_root: str | None = None
        self.api_key_file = api_key_file
        self.api_key = _read_api_key(api_key, api_key_file)
        self.slot_save_dir = slot_save_dir
        self.sleep_idle_s = int(sleep_idle_s)
        self.memctl = memctl
        self.cache_ram_mib = cache_ram_mib
        self._host_ram: float | None = None
        self._popen = popen_fn or _default_popen_fn
        self._http = http_fn or _default_http_fn
        self._pick_port = port_fn or pick_free_port
        self._sleep = sleep_fn or time.sleep
        self._run_cmd = run_cmd_fn or subprocess.run
        self.poll_interval_s = float(poll_interval_s)

        self._lock = threading.RLock()
        self.procs: dict[str, dict[str, Any]] = {}
        self._specs: dict[str, Any] = {}

    def _resolve_paths(self) -> dict[str, str]:
        if self._explicit_paths is not None:
            return dict(self._explicit_paths)
        if not self._temp_root:
            self._temp_root = tempfile.mkdtemp(prefix="shiel-standalone-")
        return {
            "app_dir": self._temp_root,
            "bin_dir": os.path.join(self._temp_root, "bin"),
            "config_dir": os.path.join(self._temp_root, "config"),
            "models_dir": os.path.join(self._temp_root, "models"),
        }

    def _bin_for_engine(self, engine: str, pack_meta: dict[str, Any]) -> str:
        if pack_meta.get("bin"):
            return str(pack_meta["bin"])
        return {
            "llama": self.llama_bin,
            "strata": self.strata_bin,
            "basalt": self.basalt_bin,
            "radiance": self.radiance_bin,
        }.get(engine, _ENGINE_DEFAULT_BINS.get(engine, engine))

    def _host_ram_gb(self) -> float:
        """Total host RAM in GB, read once (0.0 when unknown)."""
        if self._host_ram is None:
            self._host_ram = _host_ram_gb(self.memctl)
        return self._host_ram

    def _build_launch_spec(self, spec: Any, port: int) -> dict[str, Any]:
        engine = str(_spec_get(spec, "engine", "llama") or "llama").strip().lower()
        model_id = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "default")
        model_path = str(_spec_get(spec, "path", "") or "")
        mmproj = str(_spec_get(spec, "mmproj", "") or "")
        lora = _spec_get(spec, "lora")
        ctx = max(1, int(_spec_get(spec, "ctx", 65536) or 65536))
        parallel = max(1, int(_spec_get(spec, "parallel", 1) or 1))
        load_mode = _sanitize_load_mode(_spec_get(spec, "load_mode", "mmap"))
        hybrid_ssm = bool(_spec_get(spec, "hybrid_ssm", False))
        slot_save = bool(_spec_get(spec, "slot_save", False))
        extra_args = [str(a) for a in (_spec_get(spec, "extra_args") or [])]
        pack_meta = dict(_spec_get(spec, "pack_meta") or {})
        url = f"http://{self.host}:{int(port)}"

        if engine == "llama":
            exe = str(_spec_get(spec, "bin") or self._bin_for_engine("llama", pack_meta))
            argv = [
                exe,
                "-m",
                model_path,
                "--alias",
                model_id,
                "--host",
                self.host,
                "--port",
                str(int(port)),
                "--jinja",
                "-fa",
                "on",
                "--kv-unified",
                "-c",
                str(ctx * parallel),
                "-np",
                str(parallel),
                "--load-mode",
                load_mode,
            ]
            if mmproj:
                argv.extend(["--mmproj", mmproj])
            lora_scaled = _extract_lora_scaled(spec)
            if lora_scaled:
                argv.extend(["--lora-scaled", lora_scaled])
            slot_dir = str(pack_meta.get("slot_save_dir") or self.slot_save_dir or "")
            if slot_save and not hybrid_ssm and slot_dir:
                argv.extend(["--slot-save-path", slot_dir])
            sleep_s = pack_meta.get("sleep_idle_s", self.sleep_idle_s)
            if sleep_s is not None and int(sleep_s) > 0:
                argv.extend(["--sleep-idle-seconds", str(int(sleep_s))])
            key_file = pack_meta.get("api_key_file") or self.api_key_file
            if key_file:
                argv.extend(["--api-key-file", str(key_file)])
            extra_args = _fix_kv_extra_args(extra_args)
            argv.extend(_kv_cache_args(spec, extra_args))
            argv.extend(_cache_ram_args(extra_args, self._host_ram_gb(), self.cache_ram_mib))
            argv.extend(chat_templates.launch_args(spec))   # Gemma 3 / Phi-4-mini: a template that carries tools
            if extra_args:
                argv.extend(extra_args)
            return {
                "argv": argv,
                "env": dict(pack_meta.get("env") or {}),
                "working_dir": pack_meta.get("working_dir") or pack_meta.get("dir"),
                "health_url": f"{url}/health",
                "api_base": url,
                "cleanup_cmd": None,
            }

        if engine in ("strata", "basalt", "radiance"):
            paths = self._resolve_paths()
            default_backend = "rocm" if engine == "radiance" else "cuda"
            exe = self._bin_for_engine(engine, pack_meta)
            if engine_bench is not None and callable(getattr(engine_bench, "engine_launch_spec", None)):
                engine_meta = dict(pack_meta)
                engine_meta.setdefault("family", engine)
                engine_meta.setdefault("backend", default_backend)
                engine_meta.setdefault("bin", exe)
                engine_meta.setdefault("model_path", model_path)
                stack = {
                    "model_id": model_id,
                    "model_path": model_path,
                    "mmproj_path": mmproj,
                    "lora_info": lora if isinstance(lora, dict) else {},
                    "llama_run": {"ctx": ctx, "parallel": parallel},
                }
                launch = engine_bench.engine_launch_spec(
                    engine_meta,
                    stack,
                    paths,
                    host=self.host,
                    port=int(port),
                    api_key_file=self.api_key_file or "",
                    container_name=pack_meta.get("container_name"),
                )
                if extra_args:
                    launch["argv"] = list(launch["argv"]) + extra_args
                return launch

            # Clean standalone fallback if engine_bench is unavailable
            if engine == "strata":
                argv = [
                    exe,
                    "--pack" if model_path.endswith(".strata") or os.path.isdir(model_path) else "--model",
                    model_path,
                    "--host",
                    self.host,
                    "--port",
                    str(int(port)),
                    "--max-context",
                    str(ctx),
                    "--parallel",
                    str(parallel),
                ]
                health_url = f"{url}/v1/models"
            elif engine == "basalt":
                argv = [
                    exe,
                    "serve",
                    "--host",
                    self.host,
                    "--port",
                    str(int(port)),
                ]
                health_url = f"{url}/v1/models"
            else:
                argv = [exe, "--host", self.host, "--port", str(int(port))]
                health_url = f"{url}/health"
            if extra_args:
                argv.extend(extra_args)
            return {
                "argv": argv,
                "env": dict(pack_meta.get("env") or {}),
                "working_dir": pack_meta.get("working_dir") or pack_meta.get("dir"),
                "health_url": health_url,
                "api_base": url,
                "cleanup_cmd": None,
            }

        raise ValueError(f"Unsupported standalone engine: {engine!r}")

    def _headers_for(self, spec: Any = None) -> dict[str, str]:
        key = str(_spec_get(spec, "api_key", "") or self.api_key or "")
        return _auth_headers(key)

    def _wait_healthy(
        self,
        proc: Any,
        health_url: str,
        api_base: str,
        headers: dict[str, str],
        timeout_s: float,
        model_id: str,
    ) -> None:
        deadline = time.monotonic() + float(timeout_s)
        probe_urls = [health_url]
        fallback_models = f"{api_base}/v1/models"
        if fallback_models not in probe_urls:
            probe_urls.append(fallback_models)

        while True:
            if proc is not None and proc.poll() is not None:
                raise RuntimeError(
                    f"Engine process for {model_id!r} exited early with code {proc.returncode}"
                )
            for u in probe_urls:
                status, _ = self._http("GET", u, None, headers, 2.0)
                if 200 <= status < 400 or status in (401, 403):
                    return
            if time.monotonic() >= deadline:
                raise TimeoutError(
                    f"Engine process for {model_id!r} did not become healthy within {timeout_s:.1f}s"
                )
            self._sleep(self.poll_interval_s)

    def load_model(self, spec: Any, timeout_s: float = 120.0) -> str:
        model_id = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "")
        if not model_id:
            raise ValueError("ModelSpec missing required 'id'")

        with self._lock:
            self._specs[model_id] = spec
            existing = self.procs.get(model_id)
            if existing is not None:
                proc = existing["proc"]
                if proc is not None and proc.poll() is None:
                    if existing.get("checkpointed"):
                        return self.wake_model(model_id, spec=spec, timeout_s=timeout_s)
                    return existing["url"]
                # Clean up dead entry before respawning
                _terminate_proc(
                    proc,
                    cleanup_cmd=existing.get("cleanup_cmd"),
                    run_cmd_fn=self._run_cmd,
                )
                self.procs.pop(model_id, None)

            port = int(self._pick_port(self.host))
            launch = self._build_launch_spec(spec, port)
            api_base = launch["api_base"]
            health_url = launch["health_url"]
            cleanup_cmd = launch.get("cleanup_cmd")
            headers = self._headers_for(spec)

            popen_kw: dict[str, Any] = {"env": launch.get("env") or None, "cwd": launch.get("working_dir")}
            if self.log_dir:
                safe_id = re.sub(r"[^A-Za-z0-9._-]+", "_", model_id) or "model"
                popen_kw["log_path"] = os.path.join(self.log_dir, f"{safe_id}.log")
            proc = self._popen(launch["argv"], **popen_kw)
            try:
                self._wait_healthy(proc, health_url, api_base, headers, timeout_s, model_id)
            except Exception:
                _terminate_proc(proc, cleanup_cmd=cleanup_cmd, run_cmd_fn=self._run_cmd)
                raise

            self.procs[model_id] = {
                "proc": proc,
                "port": port,
                "url": api_base,
                "spec": spec,
                "checkpointed": False,
                "health_url": health_url,
                "cleanup_cmd": cleanup_cmd,
            }
            return api_base

    def unload_model(self, model_id: str, timeout_s: float = 30.0) -> bool:
        with self._lock:
            entry = self.procs.pop(model_id, None)
            if not entry:
                return True
            wait_s = min(5.0, max(0.5, float(timeout_s)))
            _terminate_proc(
                entry.get("proc"),
                wait_timeout_s=wait_s,
                cleanup_cmd=entry.get("cleanup_cmd"),
                run_cmd_fn=self._run_cmd,
            )
            return True

    def _memctl_fn(self, *names: str):
        if self.memctl is None:
            return None
        for name in names:
            fn = _spec_get(self.memctl, name)
            if callable(fn):
                return fn
        return None

    def sleep_model(self, model_id: str) -> bool:
        """Suspend VRAM to Host RAM via `cuda-checkpoint` if available, else unload."""
        with self._lock:
            entry = self.procs.get(model_id)
            if not entry:
                return False
            proc = entry.get("proc")
            if proc is None or proc.poll() is not None:
                self.procs.pop(model_id, None)
                return False
            if entry.get("checkpointed"):
                return True

            avail_fn = self._memctl_fn(
                "cuda_checkpoint_available",
                "is_cuda_checkpoint_available",
            )
            suspend_fn = self._memctl_fn("cuda_checkpoint_suspend")
            reclaim_fn = self._memctl_fn("prepare_sleep_reclaim")

            can_checkpoint = callable(suspend_fn) and (
                _result_ok(avail_fn()) if avail_fn is not None else True
            )
            if can_checkpoint and proc.pid is not None:
                try:
                    if _result_ok(suspend_fn(proc.pid)):
                        entry["checkpointed"] = True
                        if reclaim_fn is not None:
                            try:
                                reclaim_fn(proc.pid)
                            except Exception:
                                pass
                        return True
                except Exception:
                    pass

            return self.unload_model(model_id)

    def wake_model(
        self,
        model_id: str,
        spec: Any = None,
        timeout_s: float = 120.0,
    ) -> str:
        """Resume a `cuda-checkpoint`ed process or cold-load `spec`."""
        with self._lock:
            entry = self.procs.get(model_id)
            if entry and entry.get("checkpointed"):
                proc = entry.get("proc")
                resume_fn = self._memctl_fn("cuda_checkpoint_resume")
                if proc is not None and proc.poll() is None and callable(resume_fn):
                    resumed = False
                    try:
                        resumed = _result_ok(resume_fn(proc.pid))
                    except Exception:
                        resumed = False
                    if resumed:
                        entry["checkpointed"] = False
                        try:
                            self._wait_healthy(
                                proc,
                                entry["health_url"],
                                entry["url"],
                                self._headers_for(entry.get("spec")),
                                timeout_s,
                                model_id,
                            )
                            return entry["url"]
                        except Exception:
                            # Fall back to cold reload if spec is available
                            pass
                # Checkpointed process died or failed resume: tear down and reload if spec exists
                target = spec or entry.get("spec") or self._specs.get(model_id)
                self.unload_model(model_id)
                if target is None:
                    raise RuntimeError(f"Failed to resume checkpointed model {model_id!r}")
                return self.load_model(target, timeout_s=timeout_s)

            target = spec or (entry.get("spec") if entry else None) or self._specs.get(model_id)
            if target is None:
                raise ValueError(f"No ModelSpec registered for {model_id!r}")
            return self.load_model(target, timeout_s=timeout_s)

    def _slot_action(
        self,
        action: str,
        model_id: str,
        slot_id: int,
        filename: str,
    ) -> bool:
        with self._lock:
            entry = self.procs.get(model_id)
            if not entry or entry.get("checkpointed"):
                return False
            proc = entry.get("proc")
            if proc is None or proc.poll() is not None:
                return False
            spec = entry.get("spec")
            engine = str(_spec_get(spec, "engine", "llama") or "llama").strip().lower()
            if engine != "llama":
                return False
            if _spec_get(spec, "hybrid_ssm", False) or not _spec_get(spec, "slot_save", False):
                return False
            url = f"{entry['url']}/slots/{int(slot_id)}?action={action}"
            headers = self._headers_for(spec)
            status, _ = self._http("POST", url, {"filename": filename}, headers, 30.0)
            return 200 <= status < 300

    def save_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return self._slot_action("save", model_id, slot_id, filename)

    def restore_slot(self, model_id: str, slot_id: int, filename: str) -> bool:
        return self._slot_action("restore", model_id, slot_id, filename)

    def health(self, model_id: str | None = None) -> bool:
        with self._lock:
            if model_id is None:
                if not self.procs:
                    return False
                items = list(self.procs.items())
            else:
                entry = self.procs.get(model_id)
                if not entry:
                    return False
                items = [(model_id, entry)]

        for _, entry in items:
            proc = entry.get("proc")
            if proc is None or proc.poll() is not None or entry.get("checkpointed"):
                return False
            headers = self._headers_for(entry.get("spec"))
            status, _ = self._http("GET", entry["health_url"], None, headers, 3.0)
            if not (200 <= status < 400):
                return False
        return True

    def endpoint_url(self, model_id: str) -> str | None:
        with self._lock:
            entry = self.procs.get(model_id)
            if not entry or entry.get("checkpointed"):
                return None
            proc = entry.get("proc")
            if proc is not None and proc.poll() is None:
                return entry["url"]
            return None

    def pid(self, model_id: str) -> int | None:
        with self._lock:
            entry = self.procs.get(model_id)
            if not entry:
                return None
            proc = entry.get("proc")
            if proc is not None and proc.poll() is None:
                return getattr(proc, "pid", None)
            return None

    def launched_spec(self, model_id: str) -> Any:
        # No self._lock: load_model holds it through the whole spawn and health wait, and this is
        # read on every proxied request. A dict lookup is atomic; the entry is replaced, not mutated.
        entry = self.procs.get(model_id)
        if not entry:
            return None
        proc = entry.get("proc")
        if proc is not None and proc.poll() is None:
            return entry.get("spec")
        return None

    def stop_all(self) -> None:
        with self._lock:
            for model_id in list(self.procs):
                self.unload_model(model_id)
            if self._temp_root and os.path.isdir(self._temp_root):
                shutil.rmtree(self._temp_root, ignore_errors=True)
                self._temp_root = None


class ExternalEndpointWorker(EngineWorker):
    """Non-destructive adapter for already-running external OpenAI/llama endpoints."""

    def __init__(self, *, http_fn=None) -> None:
        self._http = http_fn or _default_http_fn
        self._lock = threading.RLock()
        self._endpoints: dict[str, str] = {}
        self._specs: dict[str, Any] = {}

    def load_model(self, spec: Any, timeout_s: float = 120.0) -> str:
        model_id = str(_spec_get(spec, "id") or _spec_get(spec, "name") or "")
        url = str(_spec_get(spec, "upstream_url", "") or "").strip().rstrip("/")
        if not model_id:
            raise ValueError("External ModelSpec missing required 'id'")
        if not url:
            raise ValueError(f"External ModelSpec {model_id!r} missing 'upstream_url'")
        with self._lock:
            self._specs[model_id] = spec
            self._endpoints[model_id] = url
        return url

    def unload_model(self, model_id: str, timeout_s: float = 30.0) -> bool:
        with self._lock:
            self._endpoints.pop(model_id, None)
        return True

    def sleep_model(self, model_id: str) -> bool:
        return self.unload_model(model_id)

    def _probe_url(self, base_url: str, spec: Any) -> bool:
        if _spec_get(spec, "provider"):
            # A provider's endpoint (providers.json) isn't probed on every health check: no internet traffic
            # while idle. It counts as healthy while its key is configured.
            return bool(_spec_get(spec, "api_key"))
        headers = _auth_headers(str(_spec_get(spec, "api_key", "") or ""))
        for path in ("/health", "/v1/models"):
            status, _ = self._http("GET", f"{base_url}{path}", None, headers, 3.0)
            if 200 <= status < 400:
                return True
        return False

    def health(self, model_id: str | None = None) -> bool:
        with self._lock:
            if model_id is None:
                if not self._endpoints:
                    return False
                targets = [(mid, self._endpoints[mid], self._specs.get(mid)) for mid in self._endpoints]
            else:
                url = self._endpoints.get(model_id)
                if not url:
                    return False
                targets = [(model_id, url, self._specs.get(model_id))]

        return all(self._probe_url(url, spec) for _, url, spec in targets)

    def endpoint_url(self, model_id: str) -> str | None:
        with self._lock:
            return self._endpoints.get(model_id)

    def pid(self, model_id: str) -> int | None:
        return None

    def stop_all(self) -> None:
        with self._lock:
            self._endpoints.clear()


_ROUTER_KWARGS = {
    "llama_bin",
    "host",
    "port",
    "ini_path",
    "models_max",
    "api_key_file",
    "api_key",
    "slot_save_dir",
    "sleep_idle_s",
    "memctl",
    "cache_ram_mib",
    "env",
    "working_dir",
    "popen_fn",
    "http_fn",
    "port_fn",
    "sleep_fn",
    "startup_timeout_s",
    "poll_interval_s",
}

_STANDALONE_KWARGS = {
    "host",
    "llama_bin",
    "strata_bin",
    "basalt_bin",
    "radiance_bin",
    "paths",
    "api_key_file",
    "api_key",
    "slot_save_dir",
    "sleep_idle_s",
    "memctl",
    "cache_ram_mib",
    "popen_fn",
    "http_fn",
    "port_fn",
    "sleep_fn",
    "run_cmd_fn",
    "poll_interval_s",
    "log_dir",
}

_EXTERNAL_KWARGS = {"http_fn"}


def create_worker_for_spec(
    spec: Any,
    *,
    use_llama_router: bool = False,
    **kwargs: Any,
) -> EngineWorker:
    """Create the appropriate `EngineWorker` instance for `spec`."""
    engine = str(_spec_get(spec, "engine", "llama") or "llama").strip().lower()
    upstream_url = str(_spec_get(spec, "upstream_url", "") or "").strip()

    if engine == "external" or (
        upstream_url and engine not in ("llama", "strata", "basalt", "radiance")
    ):
        ext_kw = {k: v for k, v in kwargs.items() if k in _EXTERNAL_KWARGS}
        return ExternalEndpointWorker(**ext_kw)

    if use_llama_router and engine == "llama":
        router_kw = {k: v for k, v in kwargs.items() if k in _ROUTER_KWARGS}
        return LlamaRouterWorker(**router_kw)

    standalone_kw = {k: v for k, v in kwargs.items() if k in _STANDALONE_KWARGS}
    return StandaloneProcessWorker(**standalone_kw)


class WorkerFactory:
    """Reusable factory that creates and caches shared workers by runtime mode."""

    def __init__(self, *, use_llama_router: bool = False, **kwargs: Any) -> None:
        self.use_llama_router = bool(use_llama_router)
        self.kwargs = dict(kwargs)
        self._lock = threading.RLock()
        self._router: LlamaRouterWorker | None = None
        self._standalone: StandaloneProcessWorker | None = None
        self._external: ExternalEndpointWorker | None = None

    def worker_for_spec(self, spec: Any) -> EngineWorker:
        """Return a cached worker matching `spec` (sharing router/standalone pools)."""
        engine = str(_spec_get(spec, "engine", "llama") or "llama").strip().lower()
        upstream_url = str(_spec_get(spec, "upstream_url", "") or "").strip()
        with self._lock:
            if engine == "external" or (
                upstream_url and engine not in ("llama", "strata", "basalt", "radiance")
            ):
                if self._external is None:
                    ext_kw = {k: v for k, v in self.kwargs.items() if k in _EXTERNAL_KWARGS}
                    self._external = ExternalEndpointWorker(**ext_kw)
                return self._external

            if self.use_llama_router and engine == "llama":
                if self._router is None:
                    router_kw = {k: v for k, v in self.kwargs.items() if k in _ROUTER_KWARGS}
                    self._router = LlamaRouterWorker(**router_kw)
                return self._router

            if self._standalone is None:
                standalone_kw = {k: v for k, v in self.kwargs.items() if k in _STANDALONE_KWARGS}
                self._standalone = StandaloneProcessWorker(**standalone_kw)
            return self._standalone

    def stop_all(self) -> None:
        with self._lock:
            for worker in (self._router, self._standalone, self._external):
                if worker is not None:
                    worker.stop_all()
