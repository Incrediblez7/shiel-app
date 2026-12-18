"""Multi-model registry, memory estimation, alias resolution, and local GGUF discovery.

Supports hot-reloading `~/.config/shiel/models.json` (`SHIEL_MODELS_CONFIG` overrides)
and transparent backward-compatible fallback synthesis from `stack.json`, `webui.json`,
and `api-proxy.json` when `models.json` has not been created yet.

Standard library only (plus Shiel's local modules: `hostos`, `gguf_header`, `setup_plan`,
`hwprobe`, and `shiel.runtime.memctl`).
"""
from dataclasses import asdict, dataclass, field
import json
import logging
import os
import re
import struct
import sys
import tempfile
import threading
import time

_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

import gguf_header  # noqa: E402
import hostos  # noqa: E402
import hwprobe  # noqa: E402
import setup_plan  # noqa: E402
from shiel.runtime import compat  # noqa: E402
from shiel.runtime import memctl  # noqa: E402
from shiel.runtime import providers  # noqa: E402

logger = logging.getLogger(__name__)

MODELS_CONFIG_PATH = hostos.env("MODELS_CONFIG") or hostos.config_path("models.json")

VALID_ENGINES = ("llama", "strata", "basalt", "radiance", "external")

DEFAULT_POLICY = {
    "min_residency_s": 20,
    "max_batch_window_s": 45,
    "max_wait_s": 60,
    "sleep_idle_s": 300,
    "yield_policy": "auto",
    "slot_save_dir": "",
    "max_slot_cache_gb": 16,
    "use_llama_router": False,
    "safety_margin_gb": None,
}

UPSTREAM_LIST_TTL = 60.0   # seconds between background reads of an external server's model list (no models.json)

_HYBRID_SSM_MARKERS = ("ssm", "mamba", "rwkv", "qwen4", "deltanet", "recurrent")
_SPLIT_SHARD_RE = re.compile(r"^(.*)-(\d{5})-of-(\d{5})\.gguf$", re.I)


@dataclass
class ModelSpec:
    """Declarative specification for a model managed or proxied by Shiel's runtime."""

    id: str
    name: str = ""
    engine: str = "llama"
    path: str = ""
    mmproj: str = ""
    lora: dict = field(default_factory=dict)
    ctx: int = 65536
    parallel: int = 2
    load_mode: str = "mmap"
    est_vram_gb: float = 0.0
    est_ram_gb: float = 0.0
    est_total_gb: float = 0.0
    pinned: bool = False
    vision: bool = False
    hybrid_ssm: bool = False
    thinking: bool = True
    slot_save: bool = False
    extra_args: list = field(default_factory=list)
    kv_type: str = ""   # llama KV cache type (-ctk/-ctv, always both); "" = setup_plan.DEFAULT_KV_TYPE, "f16" opts out; discovery copies it from the catalog entry's kv_type
    chat_template: str = "auto"   # shiel/runtime/chat_templates.py: auto | none | a shipped family | a file
    upstream_url: str = ""
    api_key: str = ""
    pack_meta: dict = field(default_factory=dict)
    provider: str = ""        # a provider model (shiel/runtime/providers.py): the provider's id; never read from models.json
    served_model: str = ""    # the name that provider expects (the proxy sends it instead of `id`)
    from_server: bool = False  # listed by the fallback's external server: offered to pick, never picked
                               # automatically (fast, vision); never read from models.json
    warnings: list = field(default_factory=list, repr=False, compare=False)

    @property
    def remote(self):
        """True for a model that runs at a provider (conversations leave this computer)."""
        return bool(self.provider)

    def __post_init__(self):
        self.id = str(self.id or "").strip()
        self.name = str(self.name or self.id)
        eng = str(self.engine or "llama").strip().lower()
        if eng not in VALID_ENGINES:
            self.warnings.append(f"unknown engine {self.engine!r}; defaulting to 'llama'")
            eng = "llama"
        self.engine = eng

        # models.json may say "~/models/...": engines are spawned without a shell, so expand here.
        self.path = os.path.expanduser(str(self.path or ""))
        self.mmproj = os.path.expanduser(str(self.mmproj or ""))
        self.lora = dict(self.lora) if isinstance(self.lora, dict) else {}
        if isinstance(self.lora.get("path"), str):
            self.lora["path"] = os.path.expanduser(self.lora["path"])
        if isinstance(self.lora.get("adapters"), list):
            self.lora["adapters"] = [
                {**a, "path": os.path.expanduser(a["path"])} if isinstance(a, dict) and isinstance(a.get("path"), str)
                else a
                for a in self.lora["adapters"]
            ]
        self.ctx = max(512, int(self.ctx or 65536))
        self.parallel = max(1, int(self.parallel or 2))
        self.est_vram_gb = round(max(0.0, float(self.est_vram_gb or 0.0)), 3)
        self.est_ram_gb = round(max(0.0, float(self.est_ram_gb or 0.0)), 3)
        self.est_total_gb = round(max(0.0, float(self.est_total_gb or 0.0)), 3)
        self.pinned = bool(self.pinned)
        self.vision = bool(self.vision or self.mmproj)
        self.hybrid_ssm = bool(self.hybrid_ssm)
        self.thinking = self.thinking is not False
        self.extra_args = [str(a) for a in (self.extra_args or [])]
        raw_kv = str(self.kv_type or "").strip()
        self.kv_type = setup_plan.normalize_kv_type(raw_kv) or ""
        if raw_kv and not self.kv_type:
            self.warnings.append(f"unknown kv_type {raw_kv!r}; using {setup_plan.DEFAULT_KV_TYPE}")
        if setup_plan.kv_args_mixed(self.extra_args):
            k_t, _ = setup_plan.effective_kv_types(self.kv_type, self.extra_args)
            self.warnings.append(f"extra_args set different -ctk/-ctv types; mixed cache types are slow, using {k_t} for both")
        self.chat_template = str(self.chat_template or "auto").strip() or "auto"
        self.upstream_url = str(self.upstream_url or "")
        self.api_key = str(self.api_key or "")
        self.pack_meta = dict(self.pack_meta) if isinstance(self.pack_meta, dict) else {}
        self.warnings = list(self.warnings or [])

        # Never allow mlock on switchable (non-pinned) models.
        sanitized_mode, warn = memctl.validate_load_mode(self.load_mode, switchable=not self.pinned)
        if warn and ("mlock" in str(self.load_mode or "").lower() or sanitized_mode != str(self.load_mode or "").lower()):
            logger.warning("Model %s: %s", self.id, warn)
            self.warnings.append(warn)
        self.load_mode = sanitized_mode

        # Force slot_save=False for hybrid SSM models or non-llama engines due to
        # llama.cpp recurrent checkpoint restore limitations.
        req_slot_save = bool(self.slot_save)
        if req_slot_save and (self.hybrid_ssm or self.engine != "llama"):
            reason = (
                "slot_save forced False for hybrid SSM model due to recurrent state restore limitation"
                if self.hybrid_ssm
                else f"slot_save forced False for non-llama engine {self.engine!r}"
            )
            logger.warning("Model %s: %s", self.id, reason)
            self.warnings.append(reason)
            self.slot_save = False
        else:
            self.slot_save = req_slot_save

    def to_dict(self):
        d = asdict(self)
        d.pop("warnings", None)
        if d.get("chat_template") == "auto":   # the default: keep models.json as it was
            d.pop("chat_template")
        if not d.get("kv_type"):
            d.pop("kv_type", None)
        if not d.get("from_server"):
            d.pop("from_server", None)
        if not d.get("provider"):
            d.pop("provider", None)
            d.pop("served_model", None)
        else:
            d["remote"] = True
            d.pop("api_key", None)   # a provider's key never leaves providers.json
        return d

    @classmethod
    def from_dict(cls, data):
        if not isinstance(data, dict):
            raise ValueError("ModelSpec data must be a dict")
        d = dict(data)
        raw_ctx = d.get("ctx", d.get("context", 65536))
        # Accept explicit vision=False even if mmproj were somehow empty; if mmproj present, vision is True.
        vision = bool(d["vision"]) if "vision" in d else bool(d.get("mmproj"))
        return cls(
            id=str(d.get("id") or d.get("name") or ""),
            name=str(d.get("name") or d.get("id") or ""),
            engine=d.get("engine", "llama"),
            path=d.get("path", ""),
            mmproj=d.get("mmproj", ""),
            lora=d.get("lora") or {},
            ctx=int(raw_ctx or 65536),
            parallel=int(d.get("parallel", d.get("np", 2)) or 2),
            load_mode=d.get("load_mode", "mmap"),
            est_vram_gb=float(d.get("est_vram_gb") or 0.0),
            est_ram_gb=float(d.get("est_ram_gb") or 0.0),
            est_total_gb=float(d.get("est_total_gb") or 0.0),
            pinned=bool(d.get("pinned", False)),
            vision=vision,
            hybrid_ssm=bool(d.get("hybrid_ssm", False)),
            thinking=d.get("thinking", True) is not False,
            slot_save=bool(d.get("slot_save", False)),
            extra_args=list(d.get("extra_args") or []),
            kv_type=str(d.get("kv_type") or ""),
            chat_template=str(d.get("chat_template") or "auto"),
            upstream_url=str(d.get("upstream_url") or d.get("upstream") or ""),
            api_key=str(d.get("api_key") or ""),
            pack_meta=dict(d.get("pack_meta") or {}),
        )


def model_thinks(spec_or_id, name="", path="", catalog=None):
    """Whether a model can think (Chat's answer modes hide their control when it can't).

    False when its `ModelSpec` says `thinking: false` (models.json) or its `catalog.json` entry does.
    A discovered or custom model with no such entry is assumed to think.
    """
    if isinstance(spec_or_id, ModelSpec):
        if spec_or_id.thinking is False:
            return False
        mid, name, path = spec_or_id.id, name or spec_or_id.name, path or spec_or_id.path
    else:
        mid = str(spec_or_id or "")
    if not (mid or name or path):
        return True
    entry = _match_catalog_entry(mid, name, path, _load_catalog(catalog))
    return not (isinstance(entry, dict) and entry.get("thinking") is False)


def _norm(text):
    return re.sub(r"[^a-z0-9]", "", str(text or "").lower())


def _load_catalog(catalog=None):
    if isinstance(catalog, dict):
        return catalog
    try:
        return hwprobe.load_catalog()
    except Exception:
        return {}


def _match_catalog_entry(model_id, name, path, catalog):
    models = (catalog or {}).get("chat_models") or []
    if not models:
        return None
    needles = [_norm(model_id), _norm(name), _norm(os.path.basename(str(path or "")))]
    needles = [n for n in needles if n]
    for entry in models:
        eid = _norm(entry.get("id"))
        if eid and eid in needles:
            return entry
    for entry in models:
        eid = _norm(entry.get("id"))
        ename = _norm(entry.get("name"))
        repos = [_norm(r.split("/")[-1]) for r in [entry.get("repo"), *(entry.get("fallback_repos") or [])] if r]
        for n in needles:
            if eid and (eid in n or n in eid):
                return entry
            if ename and (ename in n or n in ename):
                return entry
            for r in repos:
                stem = re.sub(r"gguf$", "", r)
                if stem and stem in n:
                    return entry
    return None


def _read_gguf_kv_and_facts(path):
    """Read raw metadata KV and `model_facts()` from a GGUF file on disk, or `(None, None)`."""
    if not path or not os.path.isfile(path):
        return None, None
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            buf = b""
            for step in gguf_header.LOCAL_STEPS:
                buf += f.read(step - len(buf))
                try:
                    res = gguf_header.parse_metadata(buf, stop=gguf_header.default_stop)
                except gguf_header.NeedMore:
                    if len(buf) < step:
                        return None, None
                    continue
                total = size
                if gguf_header.is_split_shard(path):
                    total = gguf_header._split_total(path) or size
                kv = res.get("kv") or {}
                facts = gguf_header.model_facts(kv, file_bytes=total)
                return kv, facts
    except (OSError, gguf_header.NotGGUF, ValueError, struct.error):
        return None, None
    return None, None


def _has_ssm_markers(text):
    low = str(text or "").lower()
    return any(tok in low for tok in _HYBRID_SSM_MARKERS)


def _detect_hybrid_ssm(model_id, name, path, pack_meta, kv, facts, cat_entry):
    if kv:
        arch = str(kv.get("general.architecture") or "").lower()
        if _has_ssm_markers(arch) or "hybrid" in arch:
            return True
        for k in kv:
            if _has_ssm_markers(k):
                return True
        if facts and facts.get("layers") and facts.get("attnLayers") is not None:
            if 0 < int(facts["attnLayers"]) < int(facts["layers"]):
                return True
    if cat_entry:
        blob = json.dumps(cat_entry, sort_keys=True).lower()
        if "ssm_heads" in blob or "hybrid" in blob or "10 of 41 layers" in blob:
            return True
        if _has_ssm_markers(cat_entry.get("id")) or _has_ssm_markers(cat_entry.get("name")):
            return True
    if pack_meta:
        pm_blob = json.dumps(pack_meta, sort_keys=True).lower()
        if "ssm" in pm_blob or "hybrid" in pm_blob or "qwen4" in pm_blob:
            return True
    for s in (model_id, name, os.path.basename(str(path or ""))):
        if _has_ssm_markers(s):
            return True
    return False


def _path_size_bytes(path):
    if not path:
        return 0
    if os.path.isfile(path):
        if gguf_header.is_split_shard(path):
            total = gguf_header._split_total(path)
            if total > 0:
                return total
        try:
            return os.path.getsize(path)
        except OSError:
            return 0
    if os.path.isdir(path):
        total = 0
        try:
            for root, _dirs, files in os.walk(path):
                for fn in files:
                    try:
                        total += os.path.getsize(os.path.join(root, fn))
                    except OSError:
                        pass
        except OSError:
            return 0
        return total
    return 0


def _quant_bpw(text, catalog):
    q = hwprobe.parse_gguf_quant(text) or setup_plan.quant_from_name(text)
    quants = (catalog or {}).get("quants") or []
    if q:
        for item in quants:
            if str(item.get("q") or "").upper() == q:
                return float(item.get("bpw") or 4.85)
    return 4.85


def estimate_model_memory(spec_or_dict, catalog=None):
    """Populate `est_vram_gb`, `est_ram_gb`, `est_total_gb`, `hybrid_ssm`, and `vision`.

    When `est_vram_gb` and `est_total_gb` are not explicitly set (> 0), inspects GGUF
    file size + `gguf_header.py` + `setup_plan.kv_cache_gb()` (and `catalog.json` match).
    Accepts either a `ModelSpec` (mutated & returned) or a `dict` (updated copy returned).
    """
    is_spec = isinstance(spec_or_dict, ModelSpec)
    d = spec_or_dict.to_dict() if is_spec else dict(spec_or_dict or {})
    cat = _load_catalog(catalog)

    model_id = str(d.get("id") or "")
    name = str(d.get("name") or model_id)
    path = str(d.get("path") or "")
    mmproj = str(d.get("mmproj") or "")
    lora = d.get("lora") if isinstance(d.get("lora"), dict) else {}
    engine = str(d.get("engine") or "llama").lower()
    pack_meta = d.get("pack_meta") if isinstance(d.get("pack_meta"), dict) else {}
    ctx = max(512, int(d.get("ctx") or 65536))
    parallel = max(1, int(d.get("parallel") or 2))

    kv, facts = _read_gguf_kv_and_facts(path)
    cat_entry = _match_catalog_entry(model_id, name, path, cat)

    hybrid = bool(d.get("hybrid_ssm")) or _detect_hybrid_ssm(
        model_id, name, path, pack_meta, kv, facts, cat_entry
    )
    vision = bool(d.get("vision")) or bool(mmproj) or bool(pack_meta.get("includes_vision")) or bool(
        pack_meta.get("vision_file")
    )
    if not vision and kv:
        vision = any(str(k).startswith(("clip.", "vision.")) for k in kv)
    if not vision and cat_entry and cat_entry.get("vision"):
        vision = True

    est_vram = float(d.get("est_vram_gb") or 0.0)
    est_ram = float(d.get("est_ram_gb") or 0.0)
    est_total = float(d.get("est_total_gb") or 0.0)

    if engine == "external":
        # Someone else's server holds the weights: Shiel neither loads nor frees them, so only
        # explicit estimates count (a guess here made admission refuse every turn).
        est_total = est_total or round(est_vram + est_ram, 2)
    elif est_vram <= 0.0 or est_total <= 0.0:
        file_bytes = _path_size_bytes(path)
        if file_bytes > 0:
            weights_gb = file_bytes / (1024.0 ** 3)
        elif pack_meta.get("gb"):
            weights_gb = float(pack_meta["gb"])
        elif cat_entry:
            params = float(cat_entry.get("sizeParams") or cat_entry.get("params") or 8.0)
            bpw = _quant_bpw(f"{model_id} {os.path.basename(path)}", cat)
            weights_gb = params * bpw / 8.0
        else:
            weights_gb = 4.0

        mm_bytes = _path_size_bytes(mmproj)
        if mm_bytes > 0:
            weights_gb += mm_bytes / (1024.0 ** 3)
        elif mmproj or (pack_meta.get("vision_gb") and vision):
            weights_gb += float(pack_meta.get("vision_gb") or 0.9)

        for adapter in lora_adapters(lora):
            lora_bytes = _path_size_bytes(adapter["path"])
            if lora_bytes > 0:
                weights_gb += lora_bytes / (1024.0 ** 3)

        # setup_plan.kv_cache_gb expects ctx in K tokens (e.g. 64 for 65536 tokens).
        ctx_k = max(1, round(ctx / 1024.0))
        if facts and facts.get("kvBytesPerToken") is not None:
            kv_model = {"kv": facts, "kvKB": facts.get("kvKB", 64)}
        elif cat_entry:
            kv_model = cat_entry
        else:
            kv_model = {"kvKB": 64}
        # The cache type the llama launch really uses: kv_type, overridden by -ctk/-ctv in extra_args.
        kv_types = setup_plan.effective_kv_types(d.get("kv_type"), d.get("extra_args"))
        kv_gb = setup_plan.kv_cache_gb(kv_model, ctx_k, parallel, kv_types)

        computed_total = round(weights_gb + kv_gb, 2)
        if est_total <= 0.0:
            est_total = computed_total if est_vram <= 0.0 else round(est_vram + est_ram, 2)
        if est_vram <= 0.0:
            est_vram = round(max(0.0, est_total - est_ram), 2)

    if is_spec:
        spec_or_dict.hybrid_ssm = hybrid
        spec_or_dict.vision = vision
        spec_or_dict.est_vram_gb = round(est_vram, 3)
        spec_or_dict.est_ram_gb = round(est_ram, 3)
        spec_or_dict.est_total_gb = round(est_total, 3)
        if hybrid and spec_or_dict.slot_save:
            spec_or_dict.slot_save = False
            msg = "slot_save forced False for hybrid SSM model due to recurrent state restore limitation"
            logger.warning("Model %s: %s", spec_or_dict.id, msg)
            if msg not in spec_or_dict.warnings:
                spec_or_dict.warnings.append(msg)
        return spec_or_dict

    d["hybrid_ssm"] = hybrid
    d["vision"] = vision
    d["est_vram_gb"] = round(est_vram, 3)
    d["est_ram_gb"] = round(est_ram, 3)
    d["est_total_gb"] = round(est_total, 3)
    if hybrid and d.get("slot_save"):
        d["slot_save"] = False
    return d


def _read_json(path):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _stat_sig(path):
    try:
        st = os.stat(path)
        return (st.st_mtime_ns, st.st_size)
    except OSError:
        return None


def _normalize_lora_override(lora):
    if lora is None:
        return None
    if isinstance(lora, list):
        return list(lora)
    if isinstance(lora, dict):
        return [dict(lora)]
    return None


# ---------------------------------------------------------------- Switchable LoRA adapters
#
# A model's "lora" block takes one of two forms:
#
#   legacy  {"path": "~/loras/a.gguf", "scale": 0, "default_lora": [{"id": 0, "scale": 0.0}]}
#   named   {"adapters": [{"id": "openuncensored", "name": "OpenUncensored", "path": "…", "strength": 1.0},
#                         {"id": "atomicchat", "name": "AtomicChat", "path": "…", "strength": 1.8}],
#            "active": "atomicchat", "default_lora": [{"id": 0, "scale": 0.0}]}
#
# With named adapters the engine loads every adapter at scale 0 (in list order, so llama-server
# numbers them 0, 1, …). Clients keep asking for adapter id 0 (the Unfiltered switch); the proxy
# turns that into the active adapter's real id at scale × its strength (route_lora_request), so
# switching adapters takes effect on the next request with no reload. Adding or removing an
# adapter needs the model reloaded.

def lora_adapters(lora_cfg):
    """The adapters a model's lora block declares, as [{id, name, path, strength}] in load order."""
    if not isinstance(lora_cfg, dict):
        return []
    raw = lora_cfg.get("adapters")
    if isinstance(raw, list):
        out = []
        for i, a in enumerate(raw):
            if not isinstance(a, dict) or not str(a.get("path") or "").strip():
                continue
            aid = str(a.get("id") or "").strip() or f"adapter-{i}"
            try:
                strength = float(a.get("strength", 1.0))
            except (TypeError, ValueError):
                strength = 1.0
            out.append({
                "id": aid,
                "name": str(a.get("name") or aid),
                "path": os.path.expanduser(str(a["path"])),
                "strength": max(0.0, min(4.0, strength)),
            })
        return out
    if str(lora_cfg.get("path") or "").strip():
        path = os.path.expanduser(str(lora_cfg["path"]))
        return [{"id": "default", "name": os.path.basename(path), "path": path, "strength": 1.0}]
    return []


def active_lora_adapter(lora_cfg):
    """The adapter the Unfiltered switch applies: lora.active by id, else the first one."""
    adapters = lora_adapters(lora_cfg)
    if not adapters:
        return None
    want = str((lora_cfg or {}).get("active") or "")
    return next((a for a in adapters if a["id"] == want), adapters[0])


def route_lora_request(req_lora, current_cfg, launched_cfg=None):
    """Map a request's per-request "lora" list onto the adapters the engine actually loaded.

    Only named-adapter configs are rewritten; anything else is returned unchanged. The entry for
    id 0 is the Unfiltered switch: its scale goes to the active adapter (times its strength) and
    every other loaded adapter is listed at 0. If the active adapter isn't loaded yet (added since the
    engine started), adapter 0 is used at its own strength until the model is reloaded.
    """
    if not isinstance(req_lora, list):
        return req_lora
    launched_cfg = launched_cfg if isinstance(launched_cfg, dict) else current_cfg
    if not isinstance(current_cfg, dict) or not (
        isinstance(current_cfg.get("adapters"), list) or isinstance(launched_cfg.get("adapters"), list)
    ):
        return req_lora
    loaded = lora_adapters(launched_cfg)
    if not loaded:
        return req_lora
    slot = next((a for a in req_lora if isinstance(a, dict) and str(a.get("id")) == "0"), None)
    if slot is None:
        return req_lora
    try:
        scale = max(0.0, float(slot.get("scale", 0.0)))
    except (TypeError, ValueError):
        scale = 0.0
    active = active_lora_adapter(current_cfg)
    paths = [a["path"] for a in loaded]
    idx = paths.index(active["path"]) if active and active["path"] in paths else 0
    out = [{"id": i, "scale": 0.0} for i in range(len(loaded))]
    if scale > 0:
        strength = active["strength"] if active and active["path"] == paths[idx] else loaded[idx]["strength"]
        out[idx]["scale"] = round(scale * strength, 4)
    return out


def lora_summary(current_cfg, launched_cfg=None):
    """What the Admin LoRA switcher shows: the adapters, which is active, and which are loaded.

    launched_cfg is the lora block the running engine started with (None when it isn't running).
    """
    adapters = lora_adapters(current_cfg)
    if not adapters:
        return None
    active = active_lora_adapter(current_cfg)
    loaded_paths = {a["path"] for a in lora_adapters(launched_cfg)} if isinstance(launched_cfg, dict) else None
    return {
        "switchable": isinstance((current_cfg or {}).get("adapters"), list),
        "active": active["id"] if active else "",
        "adapters": [
            {"id": a["id"], "name": a["name"], "strength": a["strength"],
             "loaded": None if loaded_paths is None else a["path"] in loaded_paths}
            for a in adapters
        ],
    }


def _read_key(path):
    """The first line of an API key file, or "" when it can't be read (as api_proxy.py reads its key)."""
    try:
        with open(os.path.expanduser(path)) as f:
            return f.readline().strip()
    except OSError:
        return ""


def _list_server_models(url, api_key):
    """([(id, context size or 0)], None) from GET <url>/v1/models, or (None, why it couldn't be read)."""
    st, body = compat._http_get(url, api_key, compat.PROBE_TIMEOUT)("/v1/models")
    items = body.get("data") if isinstance(body, dict) else None
    if st != 200 or not isinstance(items, list):
        return None, ("no answer" if not st else f"HTTP {st}" if st != 200 else "not a model list")
    out = []
    for e in items:
        mid = e.get("id") if isinstance(e, dict) else None
        if isinstance(mid, str) and mid.strip():
            out.append((mid.strip(), compat.context_from_models([e])))
    return out, None


class _ServerModels:
    """The models an external server lists, read in a background thread at most every UPSTREAM_LIST_TTL
    seconds, so a registry read never waits on the network. Until the first read ends there are none; a
    read that fails keeps the last listing and is logged once, until a read works again."""

    def __init__(self):
        self._lock = threading.Lock()
        self._source = None     # (url, api_key) the listing belongs to
        self._models = ()
        self._due = 0.0
        self._busy = False
        self._failing = False

    def current(self, url, api_key):
        """The latest listing for this server, starting a background read when one is due."""
        with self._lock:
            if self._source != (url, api_key):
                self._source, self._models, self._due, self._failing = (url, api_key), (), 0.0, False
            if not self._busy and time.monotonic() >= self._due:
                self._busy = True
                try:
                    threading.Thread(target=self._read, args=(url, api_key), daemon=True,
                                     name="shiel-server-models").start()
                except RuntimeError as e:   # no new threads (at interpreter exit, or at a limit): try later
                    self._busy = False
                    self._due = time.monotonic() + UPSTREAM_LIST_TTL
                    logger.warning("Couldn't start reading the model list at %s: %s", url, e)
            return self._models

    def _read(self, url, api_key):
        got, why = None, "the read stopped"
        try:
            got, why = _list_server_models(url, api_key)
        finally:
            with self._lock:
                self._busy = False
                if self._source == (url, api_key):   # else the next current() reads the new server at once
                    self._due = time.monotonic() + UPSTREAM_LIST_TTL
                    if got is not None:
                        self._models, self._failing = tuple(got), False
                    elif not self._failing:
                        self._failing = True
                        logger.warning("Couldn't read the model list at %s (%s): the model picker keeps the "
                                       "models it had", url, why)


class RegistryStore:
    """Thread-safe model registry backed by `models.json` with mtime hot-reload."""

    def __init__(
        self,
        config_path=None,
        *,
        stack_path=None,
        webui_path=None,
        api_proxy_path=None,
        catalog_path=None,
        providers_path=None,
    ):
        self.config_path = config_path or MODELS_CONFIG_PATH
        self.providers = providers.ProviderFile(providers_path or providers.PATH)
        self.stack_path = stack_path or hostos.config_path("stack.json")
        self.webui_path = webui_path or hostos.config_path("webui.json")
        self.api_proxy_path = api_proxy_path or hostos.config_path("api-proxy.json")
        self.catalog_path = catalog_path
        self._lock = threading.RLock()
        self._sig = None
        self._models = {}
        self._aliases = {}
        self._policy = dict(DEFAULT_POLICY)
        self._warnings = []
        self._loaded = False
        self._server_models = _ServerModels()
        self._server = None     # (url, api_key) of the fallback's external server, whose models it adds
        self.reload(force=True)

    @property
    def warnings(self):
        with self._lock:
            return list(self._warnings)

    def _current_sig(self):
        psig = ("providers", self.providers.stamp())
        if os.path.exists(self.config_path):
            return ("models", _stat_sig(self.config_path), psig)
        return (
            "fallback",
            _stat_sig(self.stack_path),
            _stat_sig(self.webui_path),
            _stat_sig(self.api_proxy_path),
            psig,
            ("server", self._server_models.current(*self._server) if self._server else ()),
        )

    def _merge_providers(self, models):
        """Add the enabled models of connected providers (providers.json) after models.json's own; an id that
        models.json already defines keeps the models.json entry."""
        for row in self.providers.models():
            if row["id"] in models:
                continue
            spec = ModelSpec(
                id=row["id"], name=row["name"], engine="external", ctx=row["ctx"], parallel=8,
                upstream_url=row["upstream_url"], api_key=row["api_key"],
                provider=row["provider"], served_model=row["served_model"],
            )
            estimate_model_memory(spec)
            models[spec.id] = spec

    def _load_catalog(self):
        if self.catalog_path:
            try:
                return hwprobe.load_catalog(self.catalog_path)
            except Exception:
                return {}
        return _load_catalog()

    def _parse_models_payload(self, data, cat):
        models = {}
        raw_models = data.get("models")
        if isinstance(raw_models, dict):
            items = []
            for mid, item in raw_models.items():
                row = dict(item) if isinstance(item, dict) else {}
                row.setdefault("id", str(mid))
                items.append(row)
        elif isinstance(raw_models, list):
            items = [dict(x) for x in raw_models if isinstance(x, dict)]
        else:
            items = []

        warnings = []
        for row in items:
            spec = ModelSpec.from_dict(row)
            if not spec.id:
                continue
            estimate_model_memory(spec, catalog=cat)
            models[spec.id] = spec
            warnings.extend(spec.warnings)

        aliases = {}
        raw_aliases = data.get("aliases")
        if isinstance(raw_aliases, dict):
            for k, v in raw_aliases.items():
                if isinstance(v, str):
                    aliases[str(k)] = {"model": v}
                elif isinstance(v, dict):
                    entry = {"model": str(v.get("model") or v.get("target") or "")}
                    if "lora" in v and v["lora"] is not None:
                        entry["lora"] = _normalize_lora_override(v["lora"])
                    aliases[str(k)] = entry

        policy = dict(DEFAULT_POLICY)
        if isinstance(data.get("policy"), dict):
            policy.update(data["policy"])
        return models, aliases, policy, warnings

    def _synthesize_fallback(self, cat):
        stack = _read_json(self.stack_path)
        webui = _read_json(self.webui_path)
        proxy = _read_json(self.api_proxy_path)

        models = {}
        aliases = {}
        warnings = []

        model_id = str(stack.get("model_id") or webui.get("model_id") or "").strip()
        if not model_id and isinstance(proxy.get("models"), dict):
            for pname, pentry in proxy["models"].items():
                if isinstance(pentry, dict) and not pentry.get("model"):
                    model_id = str(pname).strip()
                    break
            if not model_id:
                for pentry in proxy["models"].values():
                    if isinstance(pentry, dict) and pentry.get("model"):
                        model_id = str(pentry["model"]).strip()
                        break
        model_name = str(stack.get("model_name") or webui.get("model_name") or model_id)
        upstream = str(webui.get("upstream") or stack.get("upstream") or proxy.get("upstream") or "").strip()
        backend = str(stack.get("backend") or "").strip().lower()
        model_path = str(stack.get("model_path") or "").strip()

        self._server = None
        if model_id or upstream or model_path:
            mid = model_id or "default"
            if backend in ("external", "ollama") or (upstream and not model_path):
                engine = "external"
            else:
                fam = str(((stack.get("engine") or {}).get("family")) or "llama").lower()
                engine = fam if fam in VALID_ENGINES else "llama"

            run = stack.get("llama_run") or {}
            parallel = max(1, int(run.get("parallel") or 2))
            raw_ctx = int(run.get("ctx") or 0)
            if raw_ctx > 0:
                per_slot_ctx = max(1024, raw_ctx // parallel)
            else:
                per_slot_ctx = 65536

            lora_cfg = {}
            if stack.get("lora_path"):
                lora_cfg = {
                    "path": stack["lora_path"],
                    "scale": 0.0,
                    "protocol": (stack.get("lora_info") or {}).get("protocol", "llama"),
                }
            elif stack.get("lora_info"):
                lora_cfg = dict(stack["lora_info"])

            spec = ModelSpec(
                id=mid,
                name=model_name or mid,
                engine=engine,
                path=model_path,
                mmproj=str(stack.get("mmproj_path") or ""),
                lora=lora_cfg,
                ctx=per_slot_ctx,
                parallel=parallel,
                vision=bool(run.get("vision") or stack.get("mmproj_path")),
                upstream_url=upstream if engine == "external" else "",
            )
            estimate_model_memory(spec, catalog=cat)
            models[spec.id] = spec
            warnings.extend(spec.warnings)

            # Another OpenAI-compatible server (oMLX, LM Studio, vLLM, Ollama...): setup names one of its models,
            # but every model it lists can be picked. The listing is read in the background (see _ServerModels).
            if engine == "external" and upstream:
                self._server = (upstream, _read_key(proxy.get("api_key_path") or hostos.config_path("api-key")))
                proxy_names = proxy.get("models") if isinstance(proxy.get("models"), dict) else {}
                for sid, sctx in self._server_models.current(*self._server):
                    if sid in models or sid in proxy_names:   # an api-proxy.json name keeps its meaning (below)
                        continue
                    extra = ModelSpec(id=sid, name=sid, engine="external", ctx=sctx or per_slot_ctx,
                                      parallel=parallel, upstream_url=upstream, from_server=True)
                    estimate_model_memory(extra, catalog=cat)
                    models[extra.id] = extra
                    warnings.extend(extra.warnings)

        # Import api-proxy.json LoRA / model aliases.
        proxy_models = proxy.get("models")
        if isinstance(proxy_models, dict):
            fallback_target = next(iter(models), "default")
            for name, entry in proxy_models.items():
                if not isinstance(entry, dict):
                    continue
                target_raw = str(entry.get("model") or "")
                lora_val = entry.get("lora")
                # Base model entry with default lora (e.g. {"lora": [{"id": 0, "scale": 0.0}]})
                if name in models and not target_raw:
                    if lora_val is not None and not models[name].lora:
                        models[name].lora = {"default_lora": _normalize_lora_override(lora_val)}
                    continue
                target = target_raw or (name if name in models else fallback_target)
                alias_entry = {"model": target}
                if lora_val is not None:
                    alias_entry["lora"] = _normalize_lora_override(lora_val)
                aliases[str(name)] = alias_entry

        return models, aliases, dict(DEFAULT_POLICY), warnings

    def reload(self, force=False):
        """Reload configuration from disk if modified (or when `force=True`)."""
        with self._lock:
            sig = self._current_sig()
            if self._loaded and not force and sig == self._sig:
                return False
            cat = self._load_catalog()
            if sig[0] == "models":
                data = _read_json(self.config_path)
                models, aliases, policy, warnings = self._parse_models_payload(data, cat)
            else:
                models, aliases, policy, warnings = self._synthesize_fallback(cat)
            self._merge_providers(models)
            self._models = models
            self._aliases = aliases
            self._policy = policy
            self._warnings = warnings
            self._sig = sig
            self._loaded = True
            return True

    def save(self, data=None):
        """Atomically persist registry configuration to `models.json` and reload."""
        with self._lock:
            from_providers = {mid for mid, spec in self._models.items() if spec.provider}
            if data is None:
                payload = {
                    "models": {mid: spec.to_dict() for mid, spec in self._models.items() if not spec.provider},
                    "aliases": dict(self._aliases),
                    "policy": dict(self._policy),
                }
            else:
                payload = dict(data)
                # Provider models live in providers.json: a page that sends the list it was given must not
                # copy them (and their ids) into models.json, where they would shadow the provider's entry.
                raw = payload.get("models")
                if isinstance(raw, dict):
                    payload["models"] = {k: v for k, v in raw.items() if k not in from_providers
                                         and not (isinstance(v, dict) and v.get("provider"))}
                elif isinstance(raw, list):
                    payload["models"] = [m for m in raw if not (isinstance(m, dict) and (
                        m.get("provider") or str(m.get("id") or m.get("name") or "") in from_providers))]
            parent = os.path.dirname(os.path.abspath(self.config_path))
            os.makedirs(parent, exist_ok=True)
            fd, tmp_path = tempfile.mkstemp(prefix=".models-", suffix=".json", dir=parent)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(payload, f, indent=2, sort_keys=False)
                    f.write("\n")
                os.replace(tmp_path, self.config_path)
            except Exception:
                try:
                    os.unlink(tmp_path)
                except OSError:
                    pass
                raise
            self.reload(force=True)

    def set_active_lora(self, model_id, adapter_id):
        """Make `adapter_id` the adapter a model's Unfiltered switch applies (lora.active in models.json).

        Edits the file as written (keeping "~" paths and alias forms) rather than re-serializing specs.
        Raises KeyError for an unknown model or adapter, ValueError when models.json doesn't exist.
        """
        model_id, adapter_id = str(model_id or ""), str(adapter_id or "")
        with self._lock:
            if not os.path.exists(self.config_path):
                raise ValueError("models.json does not exist yet")
            data = _read_json(self.config_path)
            raw_models = data.get("models")
            row = None
            if isinstance(raw_models, dict):
                row = raw_models.get(model_id)
            elif isinstance(raw_models, list):
                row = next((m for m in raw_models if isinstance(m, dict)
                            and str(m.get("id") or m.get("name") or "") == model_id), None)
            if not isinstance(row, dict):
                raise KeyError(f"Unknown model {model_id!r}")
            lora = row.get("lora")
            if not isinstance(lora, dict) or not isinstance(lora.get("adapters"), list):
                raise KeyError(f"Model {model_id!r} has no switchable LoRA adapters")
            if adapter_id not in {a["id"] for a in lora_adapters(lora)}:
                raise KeyError(f"Model {model_id!r} has no LoRA adapter {adapter_id!r}")
            lora["active"] = adapter_id
            self.save(data)

    def set_default_model(self, model_id):
        """Point the `shiel:default` alias at a configured model and persist it to models.json.

        Edits the file as written: every other model, alias and key stays exactly as it was, and an
        existing alias keeps its form (string or object with a lora override). Raises KeyError for an
        unknown model id (aliases don't count), ValueError when models.json doesn't exist yet.
        """
        model_id = str(model_id or "").strip()
        with self._lock:
            self.reload()
            if model_id not in self._models:
                raise KeyError(f"Unknown model {model_id!r}")
            if not os.path.exists(self.config_path):
                raise ValueError("models.json does not exist yet")
            data = _read_json(self.config_path)
            raw_aliases = data.get("aliases")
            if not isinstance(raw_aliases, dict):
                raw_aliases = {}
                data["aliases"] = raw_aliases
            cur = raw_aliases.get("shiel:default")
            if isinstance(cur, dict):
                cur.pop("target", None)
                cur["model"] = model_id
            else:
                raw_aliases["shiel:default"] = model_id
            self.save(data)
            return model_id

    def list_models(self):
        with self._lock:
            self.reload()
            return list(self._models.values())

    def get_model(self, model_id):
        with self._lock:
            self.reload()
            return self._models.get(str(model_id or ""))

    def aliases(self):
        with self._lock:
            self.reload()
            return {k: dict(v) for k, v in self._aliases.items()}

    def policy(self):
        with self._lock:
            self.reload()
            return dict(self._policy)

    def default_model_id(self):
        with self._lock:
            self.reload()
            if "shiel:default" in self._aliases:
                target, _ = self.resolve_alias("shiel:default")
                if target in self._models:
                    return target
            if "default" in self._models:
                return "default"
            for spec in self._models.values():
                if not spec.pinned:
                    return spec.id
            return next(iter(self._models), "")

    def vision_model_id(self):
        with self._lock:
            self.reload()
            if "shiel:vision" in self._aliases:
                target, _ = self.resolve_alias("shiel:vision")
                if target in self._models:
                    return target
            for spec in self._models.values():
                if (spec.vision or spec.mmproj) and not spec.from_server:
                    return spec.id
            return None

    def fast_model_id(self):
        with self._lock:
            self.reload()
            if "shiel:fast" in self._aliases:
                target, _ = self.resolve_alias("shiel:fast")
                if target in self._models:
                    return target
            if not self._models:
                return None
            pinned = [m for m in self._models.values() if m.pinned]
            pool = pinned or [m for m in self._models.values() if not m.from_server] or list(self._models.values())
            best = min(pool, key=lambda m: (m.est_total_gb if m.est_total_gb > 0 else 1e9, m.id))
            return best.id

    def quality_model_id(self):
        """The `shiel:quality` target, only when an admin set the alias and the model exists; else None.
        Chat's Quality mode then runs on it (see `shiel/chat/modes.py`)."""
        with self._lock:
            self.reload()
            if "shiel:quality" in self._aliases:
                target, _ = self.resolve_alias("shiel:quality")
                if target in self._models:
                    return target
            return None

    def resolve_alias(self, name):
        """Follow alias definitions and return `(target_model_id, lora_override_or_none)`."""
        with self._lock:
            self.reload()
            cur = str(name or "")
            lora = None
            seen = set()
            while cur in self._aliases and cur not in seen and len(seen) < 8:
                seen.add(cur)
                entry = self._aliases[cur]
                if isinstance(entry, str):
                    nxt = entry
                    entry_lora = None
                else:
                    nxt = str(entry.get("model") or cur)
                    entry_lora = _normalize_lora_override(entry.get("lora"))
                if lora is None and entry_lora is not None:
                    lora = entry_lora
                # Radiance-style "model_id:adapter" alias target.
                if ":" in nxt and nxt not in self._models and nxt not in self._aliases:
                    base, _, adapter = nxt.partition(":")
                    if base in self._models:
                        if lora is None and adapter:
                            lora = [{"adapter": adapter, "scale": 1.0}]
                        cur = base
                        break
                if nxt == cur:
                    break
                cur = nxt
            return cur, lora

    def resolve(self, name_or_alias):
        """Resolve a model id or alias to `(ModelSpec | None, lora_override | None, resolved_id)`."""
        with self._lock:
            self.reload()
            raw = str(name_or_alias or "").strip()
            if not raw:
                raw = self.default_model_id()
            target, lora = self.resolve_alias(raw)
            spec = self._models.get(target)
            if spec is None:
                if raw in ("shiel:default", "default"):
                    did = self.default_model_id()
                    spec = self._models.get(did)
                elif raw == "shiel:vision":
                    vid = self.vision_model_id()
                    spec = self._models.get(vid) if vid else None
                elif raw == "shiel:fast":
                    fid = self.fast_model_id()
                    spec = self._models.get(fid) if fid else None
                elif raw == "shiel:quality":
                    spec = self._models.get(self.quality_model_id() or self.default_model_id())
            return spec, lora, (spec.id if spec is not None else target)

    def openai_models_list(self, status_map=None):
        """Produce an OpenAI `/v1/models` payload including configured models and aliases."""
        with self._lock:
            self.reload()
            now = int(time.time())
            smap = status_map or {}
            data = []
            seen = set()

            def _shiel_meta(spec, alias_for=None):
                st = smap.get(spec.id)
                meta = {
                    "engine": spec.engine,
                    "vision": spec.vision,
                    "hybrid_ssm": spec.hybrid_ssm,
                    "pinned": spec.pinned,
                    "ctx": spec.ctx,
                    "est_total_gb": spec.est_total_gb,
                    "status": st if st is not None else "configured",
                }
                if spec.provider:
                    meta["remote"] = True
                    meta["provider"] = spec.provider
                if alias_for:
                    meta["alias_for"] = alias_for
                return meta

            for spec in self._models.values():
                seen.add(spec.id)
                data.append({
                    "id": spec.id,
                    "object": "model",
                    "created": now,
                    "owned_by": "shiel",
                    "shiel": _shiel_meta(spec),
                })

            for alias_name in self._aliases:
                if alias_name in seen:
                    continue
                spec, _lora, resolved = self.resolve(alias_name)
                if spec is None:
                    continue
                seen.add(alias_name)
                data.append({
                    "id": alias_name,
                    "object": "model",
                    "created": now,
                    "owned_by": "shiel",
                    "shiel": _shiel_meta(spec, alias_for=resolved),
                })

            return {"object": "list", "data": data}


def _slugify(text):
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", str(text or "").strip().lower()).strip("-.")
    return slug or "model"


def _scan_dir_gguf(root, max_depth=4):
    """Scan a directory for `.gguf` files (bounded depth), returning hwprobe-compatible entries."""
    out = []
    if not root or not os.path.isdir(root):
        return out
    stack = [(os.path.abspath(root), 0)]
    while stack:
        cur, depth = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            continue
        for e in entries:
            if e.name.startswith("."):
                continue
            try:
                if e.is_dir():
                    if depth + 1 < max_depth:
                        stack.append((e.path, depth + 1))
                elif e.is_file() and e.name.lower().endswith(".gguf"):
                    real = os.path.realpath(e.path)
                    size = os.path.getsize(real)
                    out.append({
                        "path": real,
                        "name": e.name[:-5],
                        "file": e.name,
                        "sizeBytes": int(size),
                        "source": "local",
                        "repo": "",
                        "quant": hwprobe.parse_gguf_quant(e.name),
                        "isMmproj": "mmproj" in e.name.lower(),
                    })
            except OSError:
                continue
    return out


def discover_local_models(probe=None, catalog=None, extra_dirs=None):
    """Discover local GGUF models, grouping multi-part shards and attaching sibling mmproj files."""
    cat = _load_catalog(catalog)

    raw_entries = []
    if probe is not None:
        raw_entries.extend(e for e in (probe.get("localGguf") or []) if isinstance(e, dict) and e.get("path"))
    else:
        raw_entries.extend(hwprobe.scan_local_gguf())

    scan_dirs = [os.path.join(os.path.expanduser("~"), "models")]
    for d in (extra_dirs or []):
        if d:
            scan_dirs.append(os.path.expanduser(d))
    seen_dirs = set()
    for d in scan_dirs:
        abs_d = os.path.abspath(d)
        if abs_d not in seen_dirs and os.path.isdir(abs_d):
            seen_dirs.add(abs_d)
            raw_entries.extend(_scan_dir_gguf(abs_d))

    # Deduplicate raw entries by realpath.
    by_real = {}
    for e in raw_entries:
        p = str(e.get("path") or "")
        if not p:
            continue
        real = os.path.realpath(p) if os.path.exists(p) else os.path.abspath(p)
        if real not in by_real:
            item = dict(e)
            item["path"] = real
            item.setdefault("file", os.path.basename(real))
            item.setdefault("name", item["file"][:-5] if item["file"].lower().endswith(".gguf") else item["file"])
            by_real[real] = item

    mmprojs = []
    model_entries = []
    for e in by_real.values():
        fname = str(e.get("file") or os.path.basename(e["path"]))
        if e.get("isMmproj") or "mmproj" in fname.lower():
            mmprojs.append(e)
        else:
            model_entries.append(e)

    # Group multi-part shards (`...-00001-of-00002.gguf`).
    grouped = {}
    for e in model_entries:
        p = e["path"]
        parent = os.path.dirname(p)
        fname = os.path.basename(p)
        m = _SPLIT_SHARD_RE.match(fname)
        if m:
            stem, idx_s, total_s = m.group(1), m.group(2), m.group(3)
            key = ("split", parent, stem.lower(), total_s)
            idx = int(idx_s)
            sz = int(e.get("sizeBytes") or 0)
            if key not in grouped:
                grouped[key] = {
                    "best_idx": idx,
                    "entry": dict(e),
                    "total_bytes": sz,
                    "stem": stem,
                }
            else:
                grouped[key]["total_bytes"] += sz
                if idx < grouped[key]["best_idx"]:
                    grouped[key]["best_idx"] = idx
                    grouped[key]["entry"] = dict(e)
        else:
            key = ("single", p)
            grouped[key] = {
                "best_idx": 0,
                "entry": dict(e),
                "total_bytes": int(e.get("sizeBytes") or 0),
                "stem": os.path.splitext(fname)[0],
            }

    specs = []
    used_ids = set()
    for g in grouped.values():
        e = g["entry"]
        p = e["path"]
        pdir = os.path.dirname(p)
        repo = str(e.get("repo") or "")

        # Match sibling mmproj by repo or same directory.
        mm_path = ""
        for mm in mmprojs:
            if (repo and mm.get("repo") == repo) or os.path.dirname(mm["path"]) == pdir:
                mm_path = mm["path"]
                break

        base_id = _slugify(g["stem"] if not e.get("source") == "ollama" else e.get("name") or g["stem"])
        mid = base_id
        n = 2
        while mid in used_ids:
            mid = f"{base_id}-{n}"
            n += 1
        used_ids.add(mid)

        spec = ModelSpec(
            id=mid,
            name=str(e.get("name") or g["stem"]),
            engine="llama",
            path=p,
            mmproj=mm_path,
            vision=bool(mm_path),
            # the catalog's cache type (Gemma 4: "f16"); "" keeps the q8_0 default
            kv_type=setup_plan.catalog_kv_type(
                _match_catalog_entry(mid, str(e.get("name") or g["stem"]), p, cat)) or "",
        )
        estimate_model_memory(spec, catalog=cat)
        # If files didn't exist on disk (e.g. mocked probe), reflect summed shard sizeBytes.
        if g["total_bytes"] > 0 and not os.path.exists(p):
            w_gb = g["total_bytes"] / (1024.0 ** 3)
            if mm_path:
                w_gb += 0.9
            ctx_k = max(1, round(spec.ctx / 1024.0))
            cat_entry = _match_catalog_entry(spec.id, spec.name, spec.path, cat)
            kv_gb = setup_plan.kv_cache_gb(cat_entry or {"kvKB": 64}, ctx_k, spec.parallel,
                                           setup_plan.effective_kv_types(spec.kv_type, spec.extra_args))
            spec.est_total_gb = round(w_gb + kv_gb, 2)
            spec.est_vram_gb = spec.est_total_gb
        specs.append(spec)

    specs.sort(key=lambda s: s.id)
    return specs
