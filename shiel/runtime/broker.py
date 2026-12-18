"""Central Shiel Multi-Model Broker & Cross-Workload GPU Scheduler.

Coordinates concurrent inference requests across heterogeneous model engines
(`llama`, `strata`, `basalt`, `radiance`, `external`) and cross-workload GPU
consumers (image generation, video, audio) with:
  - Strict non-preemption: never evicts or sleeps a model with `active_turns > 0`.
  - Co-residency packing: packs multiple models simultaneously when `memctl.can_fit()`
    succeeds (e.g., pinned fast model + large reasoning model).
  - Anti-thrashing hysteresis: batches requests during `min_residency_s` while
    preventing starvation past `max_wait_s` / `max_batch_window_s`.
  - KV slot persistence cache (`SlotCacheManager`) gated strictly off for
    `hybrid_ssm=True` and `slot_save=False` models.
  - Cross-workload `acquire_gpu` / `release_gpu` yielding and idle-warm reclaim.
  - Job holds: a multi-request job (one chat reply: model -> tools -> model) passes `job_id`.
    Between its requests the model stays loaded for `job_gap_s` (default 20) and the job's next
    turn is admitted even while the model drains for another model, so two chats on models that
    can't co-fit swap once per reply instead of once per tool round. A hold stops protecting the
    model `job_hold_max_s` (default 180) after the job's first turn, and `release_job()` ends it
    as soon as the reply is done.

Standard library only (plus `shiel.runtime.*`).
"""
from __future__ import annotations

from dataclasses import asdict, dataclass, field, replace as dc_replace
import hashlib
import logging
import os
import re
import threading
import time
from typing import Any, Callable
import uuid

from shiel.runtime import engines, memctl, registry

logger = logging.getLogger(__name__)


class BrokerError(RuntimeError):
    """Base error raised by `ModelBroker` operations."""


class ModelNotFoundError(BrokerError):
    """Raised when a requested model ID or alias does not exist in the registry."""


class LeaseTimeoutError(BrokerError):
    """Raised when acquiring a turn or GPU lease times out or is cancelled."""


class MemoryLimitError(BrokerError):
    """Raised when a model cannot fit in host RAM/VRAM even after reclaiming/evicting."""


@dataclass
class ModelRuntimeState:
    """Mutable runtime state for a single configured model."""

    model_id: str
    state: str = "unloaded"  # "unloaded" | "loading" | "loaded" | "sleeping" | "unloading"
    active_turns: int = 0
    loaded_at: float = 0.0
    last_used: float = 0.0
    endpoint_url: str = ""
    est_vram_gb: float = 0.0
    est_ram_gb: float = 0.0
    pinned: bool = False
    load_count: int = 0
    sleep_count: int = 0
    evict_count: int = 0
    last_error: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class TurnLease:
    """Reference-counted lease for a single inference turn on a loaded model."""

    lease_id: str
    model_id: str
    resolved_model: str
    endpoint_url: str
    lora: list | None
    api_key: str
    worker: Any
    spec: registry.ModelSpec
    acquired_at: float
    waited_s: float
    slot_restored: bool = False
    job_id: str = ""
    _broker: ModelBroker | None = field(default=None, repr=False, compare=False)
    _released: bool = False

    def release(self) -> None:
        """Idempotently release this turn lease back to the broker (a `job_id` lease leaves a job hold)."""
        if self._broker is not None:
            self._broker._release_turn(self)
        else:
            self._released = True

    def __enter__(self) -> TurnLease:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        self.release()
        return False


@dataclass
class GpuLease:
    """Lease for an external GPU workload (co-resident or exclusive after LLM yield)."""

    lease_id: str
    requester: str
    engine: str
    peak_gb: float
    exclusive: bool
    acquired_at: float
    waited_s: float
    yielded_models: list[str] = field(default_factory=list)
    _broker: ModelBroker | None = field(default=None, repr=False, compare=False)
    _released: bool = False

    def release(
        self,
        still_resident: bool = False,
        reclaim_cb: Callable[[], Any] | None = None,
    ) -> dict[str, bool]:
        """Idempotently release this GPU lease and optionally register an idle reclaim hook."""
        if self._broker is not None:
            return self._broker.release_gpu(
                self,
                still_resident=still_resident,
                reclaim_cb=reclaim_cb,
            )
        self._released = True
        return {"llm_waiting": False, "released": True}

    def __enter__(self) -> GpuLease:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        self.release()
        return False


@dataclass
class _TurnWaiter:
    waiter_id: str
    model_id: str
    enqueued_at: float
    cancelled: bool = False


@dataclass
class _JobHold:
    """A job between two of its turns: keeps `model_id` loaded for the job's next turn."""

    job_id: str
    model_id: str
    started_at: float
    until: float = 0.0
    active: int = 0


@dataclass
class _GpuWaiter:
    waiter_id: str
    requester: str
    engine: str
    peak_gb: float
    enqueued_at: float
    cancelled: bool = False


class SlotCacheManager:
    """LRU disk/metadata tracker for llama.cpp KV slot `.bin` files.

    Tracks `chat_key -> {"model_id", "filename", "path", "bytes", "last_used"}`
    and enforces the `max_slot_cache_gb` cap by pruning oldest `.bin` files.
    """

    def __init__(
        self,
        slot_save_dir: str = "",
        max_slot_cache_gb: float = 16.0,
        *,
        clock_fn: Callable[[], float] | None = None,
    ) -> None:
        self.slot_save_dir = str(slot_save_dir or "")
        self.max_slot_cache_gb = max(0.0, float(16.0 if max_slot_cache_gb is None else max_slot_cache_gb))
        self._clock = clock_fn or time.monotonic
        self._lock = threading.RLock()
        self._entries: dict[str, dict[str, Any]] = {}

    @staticmethod
    def is_eligible(spec: Any) -> bool:
        """Return True only when KV slot persistence is strictly allowed for `spec`."""
        if spec is None:
            return False
        if bool(getattr(spec, "hybrid_ssm", False)):
            return False
        if not bool(getattr(spec, "slot_save", False)):
            return False
        engine = str(getattr(spec, "engine", "llama") or "llama").strip().lower()
        return engine == "llama"

    @staticmethod
    def slot_filename(model_id: str, chat_key: str) -> str:
        """Build a safe sanitized `.bin` filename for `(model_id, chat_key)`."""
        safe_mid = re.sub(r"[^a-zA-Z0-9._-]+", "_", str(model_id or "model")).strip("_.")[:40] or "model"
        digest = hashlib.sha256(f"{model_id}\0{chat_key}".encode("utf-8")).hexdigest()[:16]
        return f"slot-{safe_mid}-{digest}.bin"

    def _entry_key(self, model_id: str, chat_key: str) -> str:
        return f"{model_id}\0{chat_key}"

    def _path_for(self, filename: str) -> str:
        if self.slot_save_dir:
            return os.path.join(self.slot_save_dir, filename)
        return filename

    def get(self, model_id: str, chat_key: str) -> dict[str, Any] | None:
        if not chat_key:
            return None
        with self._lock:
            entry = self._entries.get(self._entry_key(model_id, chat_key))
            if entry is None:
                entry = self._entries.get(chat_key)
                if entry is None or entry.get("model_id") != model_id:
                    return None
            if self.slot_save_dir and os.path.isdir(self.slot_save_dir):
                if not os.path.exists(entry["path"]):
                    # Check if another fake/external worker only tracked metadata without creating a file.
                    if entry.get("bytes", 0) > 0:
                        self._entries.pop(self._entry_key(model_id, chat_key), None)
                        return None
            return dict(entry)

    def has_slot(self, model_id: str, chat_key: str) -> bool:
        return self.get(model_id, chat_key) is not None

    def record_save(
        self,
        model_id: str,
        chat_key: str,
        *,
        size_bytes: int | None = None,
    ) -> dict[str, Any] | None:
        if not chat_key:
            return None
        with self._lock:
            filename = self.slot_filename(model_id, chat_key)
            path = self._path_for(filename)
            if self.slot_save_dir:
                try:
                    os.makedirs(self.slot_save_dir, exist_ok=True)
                except OSError:
                    pass
            measured = 0
            if size_bytes is not None:
                measured = max(0, int(size_bytes))
            elif self.slot_save_dir and os.path.isfile(path):
                try:
                    measured = int(os.path.getsize(path))
                except OSError:
                    measured = 0

            now = self._clock()
            entry = {
                "model_id": model_id,
                "chat_key": chat_key,
                "filename": filename,
                "path": path,
                "bytes": measured,
                "last_used": now,
            }
            self._entries[self._entry_key(model_id, chat_key)] = entry
            self.prune()
            return dict(entry)

    def mark_used(self, model_id: str, chat_key: str) -> dict[str, Any] | None:
        if not chat_key:
            return None
        with self._lock:
            entry = self._entries.get(self._entry_key(model_id, chat_key))
            if entry is None:
                return None
            entry["last_used"] = self._clock()
            return dict(entry)

    def entries(self) -> dict[str, dict[str, Any]]:
        """Return tracked slot entries keyed by `chat_key` (latest per chat)."""
        with self._lock:
            out: dict[str, dict[str, Any]] = {}
            for entry in sorted(self._entries.values(), key=lambda e: e["last_used"]):
                out[entry["chat_key"]] = dict(entry)
            return out

    def prune(self) -> list[str]:
        """Enforce `max_slot_cache_gb` by removing oldest `.bin` slot files."""
        with self._lock:
            cap_bytes = int(self.max_slot_cache_gb * (1024 ** 3))
            removed: list[str] = []

            # Sync sizes and discover any orphaned `.bin` files in slot_save_dir.
            disk_files: dict[str, tuple[float, int]] = {}
            if self.slot_save_dir and os.path.isdir(self.slot_save_dir):
                try:
                    for de in os.scandir(self.slot_save_dir):
                        if de.is_file() and de.name.endswith(".bin"):
                            try:
                                st = de.stat()
                                disk_files[de.path] = (st.st_mtime, int(st.st_size))
                            except OSError:
                                continue
                except OSError:
                    pass

            for k, entry in list(self._entries.items()):
                p = entry["path"]
                if p in disk_files:
                    entry["bytes"] = disk_files[p][1]

            total_bytes = sum(e.get("bytes", 0) for e in self._entries.values())
            for p, (_mtime, sz) in disk_files.items():
                if not any(e["path"] == p for e in self._entries.values()):
                    total_bytes += sz

            if total_bytes <= cap_bytes:
                return removed

            # Build LRU eviction candidates (tracked entries + untracked .bin files).
            candidates: list[tuple[float, str, str | None, int]] = []
            tracked_paths = set()
            for k, entry in self._entries.items():
                tracked_paths.add(entry["path"])
                candidates.append((float(entry["last_used"]), entry["path"], k, int(entry.get("bytes", 0))))
            for p, (mtime, sz) in disk_files.items():
                if p not in tracked_paths:
                    candidates.append((float(mtime), p, None, int(sz)))

            candidates.sort(key=lambda item: item[0])
            for _ts, path, key, sz in candidates:
                if total_bytes <= cap_bytes:
                    break
                if os.path.isfile(path):
                    try:
                        os.unlink(path)
                    except OSError:
                        continue
                if key is not None:
                    self._entries.pop(key, None)
                total_bytes = max(0, total_bytes - sz)
                removed.append(path)
            return removed


def _is_worker_checkpointed(worker: Any, model_id: str) -> bool:
    """Detect whether `worker.sleep_model(model_id)` suspended via checkpoint vs unloaded."""
    if worker is None:
        return False
    is_sleeping_fn = getattr(worker, "is_sleeping", None)
    if callable(is_sleeping_fn):
        try:
            return bool(is_sleeping_fn(model_id))
        except Exception:
            pass
    sleeping_attr = getattr(worker, "sleeping", None)
    if isinstance(sleeping_attr, (set, dict, list, tuple)):
        return model_id in sleeping_attr
    procs = getattr(worker, "procs", None)
    if isinstance(procs, dict):
        entry = procs.get(model_id)
        return bool(isinstance(entry, dict) and entry.get("checkpointed"))
    pid_fn = getattr(worker, "pid", None)
    ep_fn = getattr(worker, "endpoint_url", None)
    if callable(pid_fn) and callable(ep_fn):
        try:
            if pid_fn(model_id) is not None and ep_fn(model_id) is None:
                return True
        except Exception:
            pass
    return False


def _engine_kwargs_from_policy(pol: dict[str, Any]) -> dict[str, Any]:
    """Worker settings a host sets in `models.json` policy: `llama_bin` (a service's PATH rarely
    has llama-server), `api_key_file` (spawned servers require the master key), and
    `engine_log_dir` (each spawned engine logs to `<dir>/<model id>.log`), and `cache_ram_mib`
    (int llama-server `--cache-ram` override in MiB; -1 = no limit, 0 = off; missing or non-int
    keeps the cap sized to the host's RAM)."""
    out: dict[str, Any] = {}
    for key, kw in (("llama_bin", "llama_bin"), ("api_key_file", "api_key_file"), ("engine_log_dir", "log_dir")):
        val = str(pol.get(key) or "").strip()
        if val:
            out[kw] = os.path.expanduser(val)
    raw = pol.get("cache_ram_mib")
    if isinstance(raw, (int, str)) and not isinstance(raw, bool) and str(raw).strip():
        try:
            out["cache_ram_mib"] = int(str(raw).strip())
        except ValueError:
            pass
    return out


def _released_snapshot(snap: memctl.MemorySnapshot) -> memctl.MemorySnapshot:
    """`snap` as it will read once evicted models' memory is handed back: nothing measured in use,
    so only the broker's committed accounting limits what fits."""
    return dc_replace(
        snap,
        wired_gb=0.0,
        used_ram_gb=0.0,
        avail_ram_gb=snap.total_ram_gb,
        cached_gb=0.0,
        vram_used_gb=0.0,
        vram_free_gb=snap.vram_total_gb,
    )


class ModelBroker:
    """Thread-safe multi-model lifecycle & cross-workload GPU lease broker."""

    def __init__(
        self,
        registry_store: registry.RegistryStore | None = None,
        *,
        worker_factory: Any = None,
        snapshot_fn: Callable[[], memctl.MemorySnapshot] | None = None,
        clock_fn: Callable[[], float] | None = None,
        memctl_mod: Any = None,
        slot_save_dir: str = "",
        start_reaper: bool = False,
    ) -> None:
        self.registry = registry_store if registry_store is not None else registry.RegistryStore()
        self._memctl = memctl_mod if memctl_mod is not None else memctl
        self._snapshot_fn = snapshot_fn
        self._clock = clock_fn or time.monotonic

        pol = self._read_policy()
        self._slot_save_dir = str(slot_save_dir or pol.get("slot_save_dir") or "")
        self._slot_cache = SlotCacheManager(
            slot_save_dir=self._slot_save_dir,
            max_slot_cache_gb=float(pol.get("max_slot_cache_gb", 16.0) or 16.0),
            clock_fn=self._clock,
        )

        if worker_factory is not None:
            self._worker_factory = worker_factory
        else:
            self._worker_factory = engines.WorkerFactory(
                use_llama_router=bool(pol.get("use_llama_router", False)),
                slot_save_dir=self._slot_save_dir,
                sleep_idle_s=int(pol.get("sleep_idle_s", -1) or -1),
                memctl=self._memctl,
                **_engine_kwargs_from_policy(pol),
            )

        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._stop_event = threading.Event()

        self._states: dict[str, ModelRuntimeState] = {}
        self._workers: dict[str, Any] = {}
        self._last_chat_key: dict[str, str] = {}
        self._leases: dict[str, TurnLease] = {}
        self._turn_waiters: list[_TurnWaiter] = []
        self._gpu_waiters: list[_GpuWaiter] = []
        self._gpu_leases: dict[str, GpuLease] = {}
        self._gpu_yield_active: bool = False
        self._reclaimable_gpu: dict[str, Callable[[], Any]] = {}
        self._draining_models: set[str] = set()
        self._job_holds: dict[str, _JobHold] = {}
        self._stats: dict[str, int] = {
            "swaps": 0,
            "gpu_yields": 0,
            "reclaims": 0,
            "slot_saves": 0,
            "slot_restores": 0,
        }

        # Populate initial state entries from registry.
        for spec in self.registry.list_models():
            self._ensure_state_locked(spec)

        self._reaper_thread: threading.Thread | None = None
        if start_reaper:
            self._reaper_thread = threading.Thread(
                target=self._reaper_loop,
                name="shiel-broker-reaper",
                daemon=True,
            )
            self._reaper_thread.start()

    # ------------------------------------------------------------------ Helpers

    def _read_policy(self) -> dict[str, Any]:
        pol = dict(registry.DEFAULT_POLICY)
        pol.setdefault("keepalive_s", 5.0)
        try:
            loaded = self.registry.policy()
            if isinstance(loaded, dict):
                pol.update(loaded)
        except Exception:
            pass
        return pol

    def _snapshot(self) -> memctl.MemorySnapshot:
        if self._snapshot_fn is not None:
            return self._snapshot_fn()
        return self._memctl.snapshot()

    def _can_fit_mem(self, *args: Any, **kwargs: Any) -> tuple[bool, str]:
        """`memctl.can_fit` plus the policy's `metal_headroom_fraction` (share of the macOS Metal
        budget models may use; memctl's default 0.85 when unset)."""
        frac = self._read_policy().get("metal_headroom_fraction")
        if frac is not None:
            kwargs["metal_fraction"] = frac
        return self._memctl.can_fit(*args, **kwargs)

    def _ensure_state_locked(self, spec: registry.ModelSpec) -> ModelRuntimeState:
        rt = self._states.get(spec.id)
        if rt is None:
            rt = ModelRuntimeState(
                model_id=spec.id,
                est_vram_gb=float(spec.est_vram_gb),
                est_ram_gb=float(spec.est_ram_gb),
                pinned=bool(spec.pinned),
            )
            self._states[spec.id] = rt
        else:
            rt.est_vram_gb = float(spec.est_vram_gb)
            rt.est_ram_gb = float(spec.est_ram_gb)
            rt.pinned = bool(spec.pinned)
        return rt

    def _get_worker_locked(self, spec: registry.ModelSpec) -> Any:
        worker = self._workers.get(spec.id)
        if worker is not None:
            return worker
        if hasattr(self._worker_factory, "worker_for_spec") and callable(
            self._worker_factory.worker_for_spec
        ):
            worker = self._worker_factory.worker_for_spec(spec)
        elif callable(self._worker_factory):
            worker = self._worker_factory(spec)
        else:
            raise BrokerError("Invalid worker_factory configured")
        self._workers[spec.id] = worker
        return worker

    def _committed_footprint_locked(self, exclude_id: str | None = None) -> tuple[float, float]:
        vram = 0.0
        ram = 0.0
        for mid, rt in self._states.items():
            if mid == exclude_id:
                continue
            if rt.state in ("loaded", "loading", "unloading"):
                vram += float(rt.est_vram_gb or 0.0)
                ram += float(rt.est_ram_gb or 0.0)
            elif rt.state == "sleeping":
                # Sleeping models have evacuated VRAM, though host RAM may still hold state.
                ram += float(rt.est_ram_gb or 0.0)
        return vram, ram

    def _loading_footprint_locked(self, exclude_id: str | None = None) -> tuple[float, float]:
        """What models still loading will take: not in a memory snapshot yet."""
        loading = [rt for mid, rt in self._states.items() if mid != exclude_id and rt.state == "loading"]
        return (
            sum(float(rt.est_vram_gb or 0.0) for rt in loading),
            sum(float(rt.est_ram_gb or 0.0) for rt in loading),
        )

    def _loaded_vram_locked(self, exclude_id: str | None = None) -> float:
        total = 0.0
        for mid, rt in self._states.items():
            if mid == exclude_id:
                continue
            if rt.state in ("loaded", "loading", "unloading"):
                total += float(rt.est_vram_gb or 0.0)
        return total

    def _can_fit_spec_locked(
        self,
        spec: registry.ModelSpec,
        snap: memctl.MemorySnapshot,
        policy: dict[str, Any],
        *,
        exclude_ids: set[str] | None = None,
    ) -> tuple[bool, str]:
        margin = policy.get("safety_margin_gb", None)
        vram = 0.0
        ram = 0.0
        excluded = set(exclude_ids or ())
        excluded.add(spec.id)
        for mid, rt in self._states.items():
            if mid in excluded:
                continue
            if rt.state in ("loaded", "loading", "unloading"):
                vram += float(rt.est_vram_gb or 0.0)
                ram += float(rt.est_ram_gb or 0.0)
            elif rt.state == "sleeping":
                ram += float(rt.est_ram_gb or 0.0)
        loading_vram, loading_ram = self._loading_footprint_locked(exclude_id=spec.id)
        return self._can_fit_mem(
            spec.est_vram_gb,
            spec.est_ram_gb,
            snap=snap,
            safety_margin_gb=margin,
            extra_used_vram_gb=loading_vram,
            extra_used_ram_gb=loading_ram,
            committed_vram_gb=vram,
            committed_ram_gb=ram,
        )

    def _active_waiters_for_locked(self, model_id: str) -> list[_TurnWaiter]:
        return [w for w in self._turn_waiters if not w.cancelled and w.model_id == model_id]

    def _other_model_waiters_locked(self, model_id: str) -> list[_TurnWaiter]:
        return [w for w in self._turn_waiters if not w.cancelled and w.model_id != model_id]

    def _waiter_needs_evict_locked(
        self,
        waiter: _TurnWaiter,
        loaded_id: str,
        snap: memctl.MemorySnapshot,
        policy: dict[str, Any],
    ) -> bool:
        if waiter.model_id == loaded_id:
            return False
        w_spec = self.registry.get_model(waiter.model_id)
        if w_spec is None:
            return False
        fits_with, _ = self._can_fit_spec_locked(w_spec, snap, policy)
        if fits_with:
            return False
        fits_without, _ = self._can_fit_spec_locked(
            w_spec, snap, policy, exclude_ids={loaded_id}
        )
        return fits_without or (self._states[loaded_id].est_vram_gb > 0 or self._states[loaded_id].est_ram_gb > 0)

    def _refresh_draining_locked(self, now: float, policy: dict[str, Any]) -> None:
        """Mark loaded models as draining when residency/wait hysteresis thresholds expire."""
        min_residency_s = max(0.0, float(policy.get("min_residency_s", 20) or 0.0))
        max_batch_window_s = max(0.0, float(policy.get("max_batch_window_s", 45) or 0.0))
        max_wait_s = max(0.0, float(policy.get("max_wait_s", 60) or 0.0))
        self._prune_job_holds_locked(now, policy)

        # First prune draining markers for models that are no longer loaded or no longer contended.
        snap: memctl.MemorySnapshot | None = None
        for mid in list(self._draining_models):
            rt = self._states.get(mid)
            if rt is None or rt.state != "loaded":
                self._draining_models.discard(mid)
                continue
            if self._gpu_yield_active:
                continue
            others = self._other_model_waiters_locked(mid)
            if not others:
                self._draining_models.discard(mid)
                continue
            if snap is None:
                snap = self._snapshot()
            if not any(self._waiter_needs_evict_locked(w, mid, snap, policy) for w in others):
                self._draining_models.discard(mid)

        # Evaluate loaded models against waiting models.
        for mid, rt in list(self._states.items()):
            if rt.state != "loaded" or mid in self._draining_models:
                continue
            if self._gpu_yield_active:
                self._draining_models.add(mid)
                continue
            others = self._other_model_waiters_locked(mid)
            if not others:
                continue
            if snap is None:
                snap = self._snapshot()
            contenders = [
                w for w in others if self._waiter_needs_evict_locked(w, mid, snap, policy)
            ]
            if not contenders:
                continue

            oldest_wait = max(0.0, now - min(w.enqueued_at for w in contenders))
            residency_age = max(0.0, now - rt.loaded_at)
            has_queued_same = bool(self._active_waiters_for_locked(mid))

            if oldest_wait >= max_wait_s or oldest_wait >= max_batch_window_s:
                self._draining_models.add(mid)
            elif residency_age >= min_residency_s:
                self._draining_models.add(mid)
            elif rt.active_turns == 0 and not has_queued_same:
                self._draining_models.add(mid)

    # ------------------------------------------------------------------ Job holds

    @staticmethod
    def _job_policy(policy: dict[str, Any]) -> tuple[float, float]:
        gap = max(0.0, float(policy.get("job_gap_s", 20.0) or 0.0))
        cap = max(0.0, float(policy.get("job_hold_max_s", 180.0) or 0.0))
        return gap, cap

    def _hold_live_locked(self, hold: _JobHold, now: float, policy: dict[str, Any]) -> bool:
        gap, cap = self._job_policy(policy)
        if gap <= 0 or cap <= 0 or (now - hold.started_at) >= cap:
            return False
        return hold.active > 0 or hold.until > now

    def _model_held_locked(self, model_id: str, now: float, policy: dict[str, Any]) -> bool:
        """True while a job between its turns (or in one) keeps `model_id` loaded."""
        return any(
            h.model_id == model_id and self._hold_live_locked(h, now, policy)
            for h in self._job_holds.values()
        )

    def _job_may_enter_locked(self, job_id: str | None, model_id: str, now: float, policy: dict[str, Any]) -> bool:
        """True when `job_id`'s next turn may use `model_id` even though it is draining."""
        if not job_id:
            return False
        hold = self._job_holds.get(job_id)
        return hold is not None and hold.model_id == model_id and self._hold_live_locked(hold, now, policy)

    def _prune_job_holds_locked(self, now: float, policy: dict[str, Any]) -> None:
        for jid, h in list(self._job_holds.items()):
            if h.active <= 0 and not self._hold_live_locked(h, now, policy):
                del self._job_holds[jid]

    def _note_job_turn_locked(self, job_id: str | None, model_id: str, now: float) -> None:
        if not job_id:
            return
        hold = self._job_holds.get(job_id)
        if hold is None or hold.model_id != model_id:
            hold = _JobHold(job_id=job_id, model_id=model_id, started_at=now)
            self._job_holds[job_id] = hold
        hold.active += 1

    def release_job(self, job_id: str) -> bool:
        """End `job_id`'s hold now (its reply is done), so a waiting model can swap in at once."""
        with self._lock:
            hold = self._job_holds.pop(str(job_id or ""), None)
            if hold is None:
                return False
            self._refresh_draining_locked(self._clock(), self._read_policy())
            self._cond.notify_all()
            return True

    def _display_name(self, model_id: str) -> str:
        spec = self.registry.get_model(model_id)
        return (getattr(spec, "name", "") or model_id) if spec is not None else model_id

    def _wait_message_locked(self, spec: registry.ModelSpec, waiter: _TurnWaiter) -> str:
        """A short status line for a waiting turn, safe to show any user (no other user's details)."""
        name = self._display_name(spec.id)
        if self._gpu_yield_active or self._gpu_waiters:
            return "Waiting for image generation to finish"
        rt = self._states.get(spec.id)
        if rt is not None and rt.state == "loading":
            return f"Loading {name}"
        if rt is not None and rt.state == "loaded":
            # Our model is loaded but draining so another model can take a turn.
            for w in self._turn_waiters:
                if w is waiter:
                    break
                if not w.cancelled and w.model_id != spec.id:
                    return f"Waiting while {self._display_name(w.model_id)} takes a turn"
            return f"Waiting for {name}"
        if rt is not None and rt.state == "unloading":
            return f"Freeing memory for {name}"
        for w in self._turn_waiters:
            if w is waiter:
                break
            if not w.cancelled and w.model_id != spec.id:
                e_rt = self._states.get(w.model_id)
                if e_rt is not None and e_rt.state in ("unloaded", "sleeping", "loading"):
                    return f"Queued behind a switch to {self._display_name(w.model_id)}"
        busy = [
            (mid, rt2) for mid, rt2 in self._states.items()
            if mid != spec.id and rt2.state == "loaded" and rt2.active_turns > 0
        ]
        if busy:
            replies = sum(r.active_turns for _m, r in busy)
            names = ", ".join(self._display_name(m) for m, _r in busy)
            what = "another reply" if replies == 1 else f"{replies} other replies"
            return f"Waiting for {what} on {names} to finish, then switching to {name}"
        held = [mid for mid, rt2 in self._states.items() if mid != spec.id and rt2.state == "loaded"]
        if held:
            return f"Waiting for {', '.join(self._display_name(m) for m in held)} to finish a reply, then switching to {name}"
        return f"Switching to {name}"

    def _should_preserve_for_batching_locked(
        self,
        cand_rt: ModelRuntimeState,
        now: float,
        policy: dict[str, Any],
    ) -> bool:
        """Return True if an idle loaded model should stay loaded for queued same-model turns."""
        if cand_rt.model_id in self._draining_models:
            return False
        if not self._active_waiters_for_locked(cand_rt.model_id):
            return False
        min_residency_s = max(0.0, float(policy.get("min_residency_s", 20) or 0.0))
        max_batch_window_s = max(0.0, float(policy.get("max_batch_window_s", 45) or 0.0))
        max_wait_s = max(0.0, float(policy.get("max_wait_s", 60) or 0.0))
        if (now - cand_rt.loaded_at) >= min_residency_s:
            return False
        for w in self._other_model_waiters_locked(cand_rt.model_id):
            waited = now - w.enqueued_at
            if waited >= max_wait_s or waited >= max_batch_window_s:
                return False
        return True

    def _next_hysteresis_deadline_locked(self, now: float, policy: dict[str, Any]) -> float | None:
        min_residency_s = max(0.0, float(policy.get("min_residency_s", 20) or 0.0))
        max_batch_window_s = max(0.0, float(policy.get("max_batch_window_s", 45) or 0.0))
        max_wait_s = max(0.0, float(policy.get("max_wait_s", 60) or 0.0))
        candidates: list[float] = []
        for mid, rt in self._states.items():
            if rt.state == "loaded" and mid not in self._draining_models:
                candidates.append(rt.loaded_at + min_residency_s)
        for w in self._turn_waiters:
            if not w.cancelled:
                candidates.append(w.enqueued_at + max_wait_s)
                candidates.append(w.enqueued_at + max_batch_window_s)
        _gap, cap = self._job_policy(policy)
        for h in self._job_holds.values():
            if h.active <= 0:
                candidates.append(h.until)
            candidates.append(h.started_at + cap)
        future = [t for t in candidates if t > now]
        return min(future) if future else None

    def _save_slot_if_eligible(self, model_id: str, worker: Any) -> bool:
        """Save KV slot for `model_id` only if `not hybrid_ssm` and `slot_save=True`."""
        spec = self.registry.get_model(model_id)
        if not SlotCacheManager.is_eligible(spec):
            return False
        with self._lock:
            chat_key = self._last_chat_key.get(model_id, "")
        if not chat_key:
            return False
        filename = SlotCacheManager.slot_filename(model_id, chat_key)
        try:
            ok = bool(worker.save_slot(model_id, 0, filename))
        except Exception as exc:
            logger.warning("save_slot(%s, %s) failed: %s", model_id, filename, exc)
            return False
        if ok:
            self._slot_cache.record_save(model_id, chat_key)
            with self._lock:
                self._stats["slot_saves"] += 1
        return ok

    def _evict_or_sleep_one(self, cand_id: str, *, force_unload: bool = False) -> bool:
        """Sleep (preferring cuda-checkpoint) or unload a single idle model.

        Must be called without `self._lock` held (or acquires/releases safely;
        expects caller does NOT hold `_lock`).
        """
        with self._lock:
            rt = self._states.get(cand_id)
            if rt is None or rt.state == "unloaded":
                return True
            if rt.active_turns > 0 or rt.state in ("loading", "unloading"):
                return False
            prev_state = rt.state
            rt.state = "unloading"
            self._draining_models.discard(cand_id)
            spec = self.registry.get_model(cand_id)
            worker = self._workers.get(cand_id)
            if worker is None and spec is not None:
                worker = self._get_worker_locked(spec)

        slot_saved = False
        if prev_state == "loaded" and worker is not None:
            slot_saved = self._save_slot_if_eligible(cand_id, worker)

        checkpointed = False
        try:
            if worker is not None:
                if force_unload or prev_state == "sleeping":
                    worker.unload_model(cand_id)
                else:
                    ok = bool(worker.sleep_model(cand_id))
                    if ok:
                        checkpointed = _is_worker_checkpointed(worker, cand_id)
                    else:
                        worker.unload_model(cand_id)
        except Exception as exc:
            logger.warning("Error unloading/sleeping %s: %s", cand_id, exc)
            checkpointed = False

        with self._lock:
            rt = self._states[cand_id]
            if checkpointed:
                rt.state = "sleeping"
                rt.sleep_count += 1
            else:
                rt.state = "unloaded"
            rt.endpoint_url = ""
            rt.evict_count += 1
            self._cond.notify_all()
        return True

    def _eviction_candidates_locked(
        self,
        now: float,
        policy: dict[str, Any],
        *,
        exclude_id: str | None = None,
        allow_batch_protected: bool = False,
    ) -> list[str]:
        """Return idle eviction candidates ordered: unpinned LRU, then pinned LRU, then sleeping."""
        unpinned: list[tuple[float, str]] = []
        pinned: list[tuple[float, str]] = []
        sleeping_unpinned: list[tuple[float, str]] = []
        sleeping_pinned: list[tuple[float, str]] = []

        for mid, rt in self._states.items():
            if mid == exclude_id:
                continue
            if rt.state == "loaded":
                if rt.active_turns > 0:
                    continue
                if not allow_batch_protected and self._should_preserve_for_batching_locked(rt, now, policy):
                    continue
                if not allow_batch_protected and self._model_held_locked(mid, now, policy):
                    continue
                bucket = pinned if rt.pinned else unpinned
                bucket.append((rt.last_used or rt.loaded_at, mid))
            elif rt.state == "sleeping":
                if rt.active_turns > 0:
                    continue
                bucket = sleeping_pinned if rt.pinned else sleeping_unpinned
                bucket.append((rt.last_used or rt.loaded_at, mid))

        unpinned.sort()
        pinned.sort()
        sleeping_unpinned.sort()
        sleeping_pinned.sort()
        return [mid for _ts, mid in (unpinned + pinned + sleeping_unpinned + sleeping_pinned)]

    def _make_room_for_spec(
        self,
        spec: registry.ModelSpec,
        policy: dict[str, Any],
        *,
        allow_batch_protected: bool = False,
    ) -> tuple[bool, bool, str]:
        """Attempt to fit `spec` by reclaiming idle GPU engines and evicting idle LLMs.

        Must be called WITH `self._lock` held. Temporarily releases `self._lock`
        during I/O (reclaim hooks and sleep/unload).
        Returns `(fits, should_wait_for_busy, reason)`.

        After an eviction the OS can take seconds to hand back a large model's memory (macOS
        unwires 40 GB of Metal buffers after the process exits). When the broker's own accounting
        says `spec` fits and only the live reading disagrees, wait up to `evict_settle_s` for it.
        """
        settle_until: float | None = None
        while True:
            now = self._clock()
            snap = self._snapshot()
            fits, reason = self._can_fit_spec_locked(spec, snap, policy)
            if fits:
                return True, False, reason
            if settle_until is not None and time.monotonic() < settle_until:
                if self._can_fit_spec_locked(spec, _released_snapshot(snap), policy)[0]:
                    self._cond.wait(timeout=0.25)
                    continue

            # 1. Reclaim any idle-warm GPU engines (e.g. ComfyUI sitting resident).
            if self._reclaimable_gpu:
                self._lock.release()
                try:
                    self.reclaim_idle_gpu()
                finally:
                    self._lock.acquire()
                continue

            # 2. Pick an idle eviction candidate (unpinned LRU -> pinned LRU -> sleeping).
            candidates = self._eviction_candidates_locked(
                now,
                policy,
                exclude_id=spec.id,
                allow_batch_protected=allow_batch_protected,
            )
            if candidates:
                cand_id = candidates[0]
                self._lock.release()
                try:
                    evicted = self._evict_or_sleep_one(cand_id)
                finally:
                    self._lock.acquire()
                if evicted:
                    self._stats["swaps"] += 1
                    settle_s = float(policy.get("evict_settle_s", 15.0) or 0.0)
                    settle_until = time.monotonic() + max(0.0, settle_s)
                    continue

            # 3. Check if any busy / loading / batch-protected models remain that might free up.
            busy_or_protected = any(
                mid != spec.id and rt.state in ("loaded", "loading", "unloading")
                for mid, rt in self._states.items()
            )
            if busy_or_protected:
                return False, True, reason

            return False, False, reason

    # ------------------------------------------------------------------ Turn Leases

    def _make_turn_lease(
        self,
        spec: registry.ModelSpec,
        resolved_model: str,
        lora_override: list | None,
        rt: ModelRuntimeState,
        worker: Any,
        acquired_at: float,
        waited_s: float,
        slot_restored: bool,
        job_id: str | None = None,
    ) -> TurnLease:
        self._note_job_turn_locked(job_id, spec.id, acquired_at)
        lease = TurnLease(
            lease_id=uuid.uuid4().hex,
            model_id=spec.id,
            resolved_model=resolved_model,
            endpoint_url=rt.endpoint_url,
            lora=lora_override,
            api_key=spec.api_key,
            worker=worker,
            spec=spec,
            acquired_at=acquired_at,
            waited_s=waited_s,
            slot_restored=slot_restored,
            job_id=str(job_id or ""),
            _broker=self,
        )
        self._leases[lease.lease_id] = lease
        return lease

    def _release_turn(self, lease: TurnLease) -> None:
        with self._lock:
            if lease._released:
                return
            lease._released = True
            self._leases.pop(lease.lease_id, None)
            rt = self._states.get(lease.model_id)
            now = self._clock()
            if rt is not None:
                rt.active_turns = max(0, rt.active_turns - 1)
                rt.last_used = now
            hold = self._job_holds.get(lease.job_id) if lease.job_id else None
            if hold is not None and hold.model_id == lease.model_id:
                hold.active = max(0, hold.active - 1)
                gap, _cap = self._job_policy(self._read_policy())
                hold.until = now + gap
            self._cond.notify_all()

    def _should_wait_behind_earlier_unloaded_locked(
        self,
        waiter: _TurnWaiter,
        spec: registry.ModelSpec,
        snap: memctl.MemorySnapshot,
        policy: dict[str, Any],
    ) -> bool:
        """Return True if an earlier waiter for another unloaded model has priority."""
        for earlier in self._turn_waiters:
            if earlier is waiter:
                return False
            if earlier.cancelled or earlier.model_id == waiter.model_id:
                continue
            e_rt = self._states.get(earlier.model_id)
            if e_rt is not None and e_rt.state in ("unloaded", "sleeping"):
                # If our spec fits alongside everything currently loaded PLUS the earlier model,
                # we don't need to block behind it; otherwise respect FIFO order.
                e_spec = self.registry.get_model(earlier.model_id)
                if e_spec is None:
                    continue
                margin = policy.get("safety_margin_gb", None)
                vram, ram = self._committed_footprint_locked(exclude_id=spec.id)
                loading_vram, loading_ram = self._loading_footprint_locked(exclude_id=spec.id)
                both_fit, _ = self._can_fit_mem(
                    float(spec.est_vram_gb) + float(e_spec.est_vram_gb),
                    float(spec.est_ram_gb) + float(e_spec.est_ram_gb),
                    snap=snap,
                    safety_margin_gb=margin,
                    extra_used_vram_gb=loading_vram,
                    extra_used_ram_gb=loading_ram,
                    committed_vram_gb=vram,
                    committed_ram_gb=ram,
                )
                if not both_fit:
                    return True
        return False

    def acquire_turn(
        self,
        model_name: str,
        *,
        timeout_s: float = 300.0,
        on_wait: Callable[[str], Any] | None = None,
        chat_key: str | None = None,
        cancel_event: threading.Event | None = None,
        job_id: str | None = None,
    ) -> TurnLease:
        """Acquire a reference-counted inference turn lease for `model_name`.

        `job_id` ties this turn to the job's other turns (see "Job holds" in the module docstring):
        the job's later turns may enter while the model drains, and releasing leaves a hold.
        `on_wait(message)` gets a short status line when the wait starts, every `keepalive_s`
        after, and when the model starts loading."""
        spec, lora_override, resolved_id = self.registry.resolve(model_name)
        if spec is None:
            raise ModelNotFoundError(f"Model {model_name!r} not found in registry")

        policy = self._read_policy()
        keepalive_s = max(0.01, float(policy.get("keepalive_s", 5.0) or 5.0))
        load_timeout = max(5.0, float(timeout_s))

        with self._lock:
            now = self._clock()
            deadline = now + float(timeout_s)
            wall_deadline = time.monotonic() + float(timeout_s)
            rt = self._ensure_state_locked(spec)
            self._refresh_draining_locked(now, policy)

            # Fast path when already loaded, no GPU yield gating, and not draining (or this job holds it).
            if (
                rt.state == "loaded"
                and not self._gpu_yield_active
                and not self._gpu_waiters
                and (
                    spec.id not in self._draining_models
                    or self._job_may_enter_locked(job_id, spec.id, now, policy)
                )
            ):
                rt.active_turns += 1
                rt.last_used = now
                if chat_key:
                    self._last_chat_key[spec.id] = chat_key
                worker = self._get_worker_locked(spec)
                return self._make_turn_lease(
                    spec, resolved_id, lora_override, rt, worker, now, 0.0, False, job_id
                )

            waiter = _TurnWaiter(
                waiter_id=uuid.uuid4().hex,
                model_id=spec.id,
                enqueued_at=now,
            )
            self._turn_waiters.append(waiter)
            last_keepalive = now
            status_sent = False   # the first status line goes out on the first pass
            self._cond.notify_all()

            try:
                while True:
                    now = self._clock()
                    if cancel_event is not None and cancel_event.is_set():
                        raise LeaseTimeoutError(f"Turn acquisition cancelled for {spec.id!r}")
                    if now >= deadline or time.monotonic() >= wall_deadline:
                        raise LeaseTimeoutError(f"Timed out waiting for model {spec.id!r}")

                    # Refresh policy & draining state each cycle.
                    policy = self._read_policy()
                    keepalive_s = max(0.01, float(policy.get("keepalive_s", 5.0) or 5.0))
                    rt = self._ensure_state_locked(spec)
                    self._refresh_draining_locked(now, policy)

                    # Case 1: Model is loaded and ready to admit turns.
                    if (
                        rt.state == "loaded"
                        and not self._gpu_yield_active
                        and not self._gpu_waiters
                        and (
                            spec.id not in self._draining_models
                            or self._job_may_enter_locked(job_id, spec.id, now, policy)
                        )
                    ):
                        waiter.cancelled = True
                        if waiter in self._turn_waiters:
                            self._turn_waiters.remove(waiter)
                        rt.active_turns += 1
                        rt.last_used = now
                        if chat_key:
                            self._last_chat_key[spec.id] = chat_key
                        worker = self._get_worker_locked(spec)
                        self._cond.notify_all()
                        return self._make_turn_lease(
                            spec,
                            resolved_id,
                            lora_override,
                            rt,
                            worker,
                            now,
                            max(0.0, now - waiter.enqueued_at),
                            False,
                            job_id,
                        )

                    # Case 2: Model needs loading/waking and this waiter is eligible to drive it.
                    same_waiters = self._active_waiters_for_locked(spec.id)
                    is_head_for_model = bool(same_waiters and same_waiters[0] is waiter)
                    if (
                        is_head_for_model
                        and rt.state in ("unloaded", "sleeping")
                        and not self._gpu_yield_active
                        and not self._gpu_waiters
                    ):
                        snap = self._snapshot()
                        if not self._should_wait_behind_earlier_unloaded_locked(waiter, spec, snap, policy):
                            fits, should_wait, reason = self._make_room_for_spec(spec, policy)
                            if not fits and not should_wait:
                                raise MemoryLimitError(
                                    f"Model {spec.id!r} cannot fit in memory: {reason}"
                                )
                            if fits and rt.state in ("unloaded", "sleeping") and not self._gpu_yield_active and not self._gpu_waiters:
                                if cancel_event is not None and cancel_event.is_set():
                                    raise LeaseTimeoutError(f"Turn acquisition cancelled for {spec.id!r}")

                                prev_state = rt.state
                                rt.state = "loading"
                                self._draining_models.discard(spec.id)
                                worker = self._get_worker_locked(spec)

                                self._lock.release()
                                slot_restored = False
                                load_exc: Exception | None = None
                                url = ""
                                if on_wait is not None:
                                    try:
                                        on_wait(f"Loading {self._display_name(spec.id)}")
                                    except Exception as exc:
                                        logger.debug("on_wait failed: %s", exc)
                                try:
                                    if prev_state == "sleeping":
                                        url = worker.wake_model(spec.id, spec=spec, timeout_s=load_timeout)
                                    else:
                                        url = worker.load_model(spec, timeout_s=load_timeout)
                                    if (
                                        prev_state == "unloaded"
                                        and chat_key
                                        and SlotCacheManager.is_eligible(spec)
                                        and self._slot_cache.has_slot(spec.id, chat_key)
                                    ):
                                        filename = SlotCacheManager.slot_filename(spec.id, chat_key)
                                        try:
                                            if worker.restore_slot(spec.id, 0, filename):
                                                slot_restored = True
                                                self._slot_cache.mark_used(spec.id, chat_key)
                                        except Exception as exc:
                                            logger.warning("restore_slot(%s, %s) failed: %s", spec.id, filename, exc)
                                except Exception as exc:
                                    load_exc = exc
                                finally:
                                    self._lock.acquire()

                                if load_exc is not None:
                                    rt.state = "unloaded"
                                    rt.endpoint_url = ""
                                    rt.last_error = str(load_exc)
                                    self._cond.notify_all()
                                    raise BrokerError(f"Failed to load model {spec.id!r}: {load_exc}") from load_exc

                                done_now = self._clock()
                                rt.state = "loaded"
                                rt.endpoint_url = str(url or worker.endpoint_url(spec.id) or "")
                                rt.loaded_at = done_now
                                rt.last_used = done_now
                                rt.load_count += 1
                                rt.last_error = ""
                                if slot_restored:
                                    self._stats["slot_restores"] += 1

                                if cancel_event is not None and cancel_event.is_set():
                                    self._cond.notify_all()
                                    raise LeaseTimeoutError(f"Turn acquisition cancelled for {spec.id!r}")
                                if done_now >= deadline or time.monotonic() >= wall_deadline:
                                    self._cond.notify_all()
                                    raise LeaseTimeoutError(f"Timed out waiting for model {spec.id!r}")

                                waiter.cancelled = True
                                if waiter in self._turn_waiters:
                                    self._turn_waiters.remove(waiter)
                                rt.active_turns += 1
                                if chat_key:
                                    self._last_chat_key[spec.id] = chat_key
                                self._cond.notify_all()
                                return self._make_turn_lease(
                                    spec,
                                    resolved_id,
                                    lora_override,
                                    rt,
                                    worker,
                                    done_now,
                                    max(0.0, done_now - waiter.enqueued_at),
                                    slot_restored,
                                    job_id,
                                )

                    # Invoke SSE keepalive callback when interval has elapsed.
                    if on_wait is not None and (not status_sent or (now - last_keepalive) >= keepalive_s):
                        status_sent = True
                        last_keepalive = now
                        msg = self._wait_message_locked(spec, waiter)
                        self._lock.release()
                        try:
                            on_wait(msg)
                        finally:
                            self._lock.acquire()
                        continue

                    # Compute next wakeup bound.
                    wake_at = deadline
                    if on_wait is not None:
                        wake_at = min(wake_at, last_keepalive + keepalive_s)
                    hyst_at = self._next_hysteresis_deadline_locked(now, policy)
                    if hyst_at is not None:
                        wake_at = min(wake_at, hyst_at)
                    wait_for = max(0.005, min(wake_at - self._clock(), wall_deadline - time.monotonic()))
                    if cancel_event is not None:
                        wait_for = min(wait_for, 0.05)
                    self._cond.wait(timeout=wait_for)
            finally:
                waiter.cancelled = True
                if waiter in self._turn_waiters:
                    self._turn_waiters.remove(waiter)
                self._refresh_draining_locked(self._clock(), self._read_policy())
                self._cond.notify_all()

    # ------------------------------------------------------------------ Admin Controls

    def load_model(self, model_name: str, timeout_s: float = 120.0) -> dict[str, Any]:
        """Preload `model_name` into memory without starting an inference turn."""
        spec, _lora, _resolved = self.registry.resolve(model_name)
        if spec is None:
            raise ModelNotFoundError(f"Model {model_name!r} not found in registry")

        policy = self._read_policy()
        with self._lock:
            rt = self._ensure_state_locked(spec)
            deadline = self._clock() + float(timeout_s)
            wall_deadline = time.monotonic() + float(timeout_s)
            while True:
                if rt.state == "loaded":
                    return rt.to_dict()
                if self._clock() >= deadline or time.monotonic() >= wall_deadline:
                    raise LeaseTimeoutError(f"Timed out preloading model {spec.id!r}")
                if not self._gpu_yield_active and not self._gpu_waiters and rt.state in ("unloaded", "sleeping"):
                    fits, should_wait, reason = self._make_room_for_spec(
                        spec, policy, allow_batch_protected=True
                    )
                    if not fits and not should_wait:
                        raise MemoryLimitError(f"Model {spec.id!r} cannot fit in memory: {reason}")
                    if fits and rt.state in ("unloaded", "sleeping"):
                        prev_state = rt.state
                        rt.state = "loading"
                        self._draining_models.discard(spec.id)
                        worker = self._get_worker_locked(spec)
                        self._lock.release()
                        load_exc: Exception | None = None
                        url = ""
                        try:
                            if prev_state == "sleeping":
                                url = worker.wake_model(spec.id, spec=spec, timeout_s=float(timeout_s))
                            else:
                                url = worker.load_model(spec, timeout_s=float(timeout_s))
                        except Exception as exc:
                            load_exc = exc
                        finally:
                            self._lock.acquire()

                        if load_exc is not None:
                            rt.state = "unloaded"
                            rt.endpoint_url = ""
                            rt.last_error = str(load_exc)
                            self._cond.notify_all()
                            raise BrokerError(f"Failed to load model {spec.id!r}: {load_exc}") from load_exc

                        now = self._clock()
                        rt.state = "loaded"
                        rt.endpoint_url = str(url or worker.endpoint_url(spec.id) or "")
                        rt.loaded_at = now
                        rt.last_used = now
                        rt.load_count += 1
                        rt.last_error = ""
                        self._cond.notify_all()
                        return rt.to_dict()

                wait_for = max(0.005, min(0.1, deadline - self._clock(), wall_deadline - time.monotonic()))
                self._cond.wait(timeout=wait_for)

    def _drain_and_evict(self, model_name: str, wait_drain_s: float, *, force_unload: bool) -> bool:
        spec, _lora, _resolved = self.registry.resolve(model_name)
        if spec is None:
            raise ModelNotFoundError(f"Model {model_name!r} not found in registry")

        with self._lock:
            rt = self._ensure_state_locked(spec)
            target_done = ("unloaded",) if force_unload else ("unloaded", "sleeping")
            if rt.state in target_done:
                return True

            self._draining_models.add(spec.id)
            deadline = self._clock() + max(0.0, float(wait_drain_s))
            wall_deadline = time.monotonic() + max(0.0, float(wait_drain_s))
            while rt.active_turns > 0 or rt.state in ("loading", "unloading"):
                rem = min(deadline - self._clock(), wall_deadline - time.monotonic())
                if rem <= 0:
                    self._draining_models.discard(spec.id)
                    self._cond.notify_all()
                    return False
                self._cond.wait(timeout=min(rem, 0.05))

            self._lock.release()
            try:
                ok = self._evict_or_sleep_one(spec.id, force_unload=force_unload)
            finally:
                self._lock.acquire()
            self._draining_models.discard(spec.id)
            self._cond.notify_all()
            return ok

    def unload_model(self, model_name: str, wait_drain_s: float = 30.0) -> bool:
        """Drain active turns on `model_name` and unload it cleanly."""
        return self._drain_and_evict(model_name, wait_drain_s, force_unload=True)

    def sleep_model(self, model_name: str, wait_drain_s: float = 30.0) -> bool:
        """Drain active turns on `model_name` and sleep (or unload) it cleanly."""
        return self._drain_and_evict(model_name, wait_drain_s, force_unload=False)

    # ------------------------------------------------------------------ Cross-Workload GPU Leases

    def register_reclaimable_gpu(self, engine: str, reclaim_cb: Callable[[], Any]) -> None:
        """Register an idle-warm external GPU engine callback for automatic reclaim."""
        if not callable(reclaim_cb):
            raise ValueError("reclaim_cb must be callable")
        with self._lock:
            self._reclaimable_gpu[str(engine or "gpu")] = reclaim_cb

    def reclaim_idle_gpu(self) -> list[str]:
        """Invoke all registered idle-warm GPU reclaim hooks and return reclaimed engine names."""
        with self._lock:
            hooks = list(self._reclaimable_gpu.items())
            self._reclaimable_gpu.clear()
        reclaimed: list[str] = []
        for eng, cb in hooks:
            try:
                cb()
            except Exception as exc:
                logger.warning("GPU reclaim callback for %s failed: %s", eng, exc)
            reclaimed.append(eng)
        if reclaimed:
            with self._lock:
                self._stats["reclaims"] += len(reclaimed)
                self._cond.notify_all()
        return reclaimed

    def acquire_gpu(
        self,
        requester: str,
        peak_gb: float,
        *,
        engine: str = "comfy",
        timeout_s: float = 300.0,
        yield_policy: str | None = None,
    ) -> GpuLease:
        """Acquire a GPU lease for an external workload (co-resident or exclusive after LLM yield)."""
        policy = self._read_policy()
        eff_policy = str(yield_policy or policy.get("yield_policy") or "auto").strip().lower()
        if eff_policy not in ("auto", "always", "never"):
            eff_policy = "auto"
        margin = policy.get("safety_margin_gb", None)
        need_gb = max(0.0, float(peak_gb or 0.0))

        with self._lock:
            now = self._clock()
            deadline = now + float(timeout_s)
            wall_deadline = time.monotonic() + float(timeout_s)
            loaded_vram = self._loaded_vram_locked()
            snap = self._snapshot()
            fits, reason = self._can_fit_mem(
                need_gb,
                0.0,
                snap=snap,
                safety_margin_gb=margin,
                extra_used_vram_gb=self._loading_footprint_locked()[0],
                committed_vram_gb=loaded_vram,
            )

            any_llm_active = any(
                rt.state in ("loaded", "loading", "unloading") for rt in self._states.values()
            )
            if eff_policy == "never" or (
                eff_policy == "auto" and fits and not self._gpu_yield_active and not self._gpu_waiters
            ):
                lease = GpuLease(
                    lease_id=uuid.uuid4().hex,
                    requester=str(requester),
                    engine=str(engine),
                    peak_gb=need_gb,
                    exclusive=False,
                    acquired_at=now,
                    waited_s=0.0,
                    yielded_models=[],
                    _broker=self,
                )
                self._gpu_leases[lease.lease_id] = lease
                return lease

            if eff_policy == "always" and not any_llm_active and not self._gpu_yield_active and not self._gpu_waiters:
                lease = GpuLease(
                    lease_id=uuid.uuid4().hex,
                    requester=str(requester),
                    engine=str(engine),
                    peak_gb=need_gb,
                    exclusive=True,
                    acquired_at=now,
                    waited_s=0.0,
                    yielded_models=[],
                    _broker=self,
                )
                self._gpu_yield_active = True
                self._gpu_leases[lease.lease_id] = lease
                return lease

            # Exclusive yield path: gate new LLM turns and drain/evict loaded LLMs.
            gpu_waiter = _GpuWaiter(
                waiter_id=uuid.uuid4().hex,
                requester=str(requester),
                engine=str(engine),
                peak_gb=need_gb,
                enqueued_at=now,
            )
            self._gpu_waiters.append(gpu_waiter)
            self._gpu_yield_active = True
            self._cond.notify_all()
            yielded: list[str] = []

            try:
                while True:
                    now = self._clock()
                    if now >= deadline or time.monotonic() >= wall_deadline:
                        raise LeaseTimeoutError(
                            f"Timed out waiting to acquire GPU lease for {requester!r}"
                        )

                    other_exclusive = any(g.exclusive for g in self._gpu_leases.values())
                    is_head = bool(self._gpu_waiters and self._gpu_waiters[0] is gpu_waiter)

                    if is_head and not other_exclusive:
                        # Wait until all loaded LLMs have drained active_turns == 0 and none are mid-transition.
                        busy_llms = any(
                            rt.active_turns > 0 or rt.state in ("loading", "unloading")
                            for rt in self._states.values()
                        )
                        if not busy_llms:
                            snap = self._snapshot()
                            loaded_vram = self._loaded_vram_locked()
                            fits_now, _ = self._can_fit_mem(
                                need_gb,
                                0.0,
                                snap=snap,
                                safety_margin_gb=margin,
                                committed_vram_gb=loaded_vram,
                            )
                            need_more_yield = (eff_policy == "always" and any(
                                rt.state == "loaded" for rt in self._states.values()
                            )) or (not fits_now)

                            if need_more_yield:
                                # Pick unpinned LRU first, then pinned LRU (loaded only).
                                cands = [
                                    mid for mid in self._eviction_candidates_locked(
                                        now, policy, allow_batch_protected=True
                                    )
                                    if self._states[mid].state == "loaded"
                                ]
                                if cands:
                                    cand_id = cands[0]
                                    self._lock.release()
                                    try:
                                        evicted = self._evict_or_sleep_one(cand_id)
                                    finally:
                                        self._lock.acquire()
                                    if evicted:
                                        yielded.append(cand_id)
                                    continue

                            done_now = self._clock()
                            gpu_waiter.cancelled = True
                            if gpu_waiter in self._gpu_waiters:
                                self._gpu_waiters.remove(gpu_waiter)
                            if yielded:
                                self._stats["gpu_yields"] += 1
                            lease = GpuLease(
                                lease_id=uuid.uuid4().hex,
                                requester=str(requester),
                                engine=str(engine),
                                peak_gb=need_gb,
                                exclusive=True,
                                acquired_at=done_now,
                                waited_s=max(0.0, done_now - gpu_waiter.enqueued_at),
                                yielded_models=list(yielded),
                                _broker=self,
                            )
                            self._gpu_leases[lease.lease_id] = lease
                            self._gpu_yield_active = True
                            self._cond.notify_all()
                            return lease

                    wait_for = max(0.005, min(0.05, deadline - self._clock(), wall_deadline - time.monotonic()))
                    self._cond.wait(timeout=wait_for)
            finally:
                gpu_waiter.cancelled = True
                if gpu_waiter in self._gpu_waiters:
                    self._gpu_waiters.remove(gpu_waiter)
                if not any(g.exclusive for g in self._gpu_leases.values()) and not self._gpu_waiters:
                    self._gpu_yield_active = False
                self._cond.notify_all()

    def release_gpu(
        self,
        lease: GpuLease,
        *,
        still_resident: bool = False,
        reclaim_cb: Callable[[], Any] | None = None,
    ) -> dict[str, bool]:
        """Release a GPU lease, keeping the engine warm if idle or reclaiming immediately if an LLM waits."""
        run_reclaim_now = False
        with self._lock:
            llm_waiting = any(not w.cancelled for w in self._turn_waiters)
            if lease._released:
                return {"llm_waiting": llm_waiting, "released": True}
            lease._released = True
            self._gpu_leases.pop(lease.lease_id, None)
            self._gpu_yield_active = (
                any(g.exclusive for g in self._gpu_leases.values())
                or bool(self._gpu_waiters)
            )
            if still_resident and callable(reclaim_cb):
                if llm_waiting:
                    run_reclaim_now = True
                else:
                    self._reclaimable_gpu[lease.engine] = reclaim_cb
            elif not still_resident:
                self._reclaimable_gpu.pop(lease.engine, None)

        if run_reclaim_now and callable(reclaim_cb):
            try:
                reclaim_cb()
            except Exception as exc:
                logger.warning("Immediate GPU reclaim callback for %s failed: %s", lease.engine, exc)
            with self._lock:
                self._stats["reclaims"] += 1

        with self._lock:
            self._cond.notify_all()
        return {"llm_waiting": llm_waiting, "released": True}

    # ------------------------------------------------------------------ Idle Reaper

    def reap_idle_once(self) -> list[str]:
        """Sleep/unload any unpinned loaded model idle longer than `sleep_idle_s`."""
        policy = self._read_policy()
        sleep_idle_s = float(policy.get("sleep_idle_s", 300) or 0.0)
        if sleep_idle_s <= 0:
            return []

        now = self._clock()
        victims: list[str] = []
        with self._lock:
            for mid, rt in self._states.items():
                if (
                    rt.state == "loaded"
                    and not rt.pinned
                    and rt.active_turns == 0
                    and not self._active_waiters_for_locked(mid)
                    and (now - (rt.last_used or rt.loaded_at)) >= sleep_idle_s
                ):
                    victims.append(mid)

        reaped: list[str] = []
        for mid in victims:
            if self._evict_or_sleep_one(mid):
                reaped.append(mid)
        return reaped

    def _reaper_loop(self) -> None:
        while not self._stop_event.is_set():
            pol = self._read_policy()
            sleep_idle_s = float(pol.get("sleep_idle_s", 300) or 0.0)
            interval = min(5.0, max(0.2, sleep_idle_s / 4.0)) if sleep_idle_s > 0 else 5.0
            if self._stop_event.wait(interval):
                break
            try:
                self.reap_idle_once()
            except Exception as exc:
                logger.warning("Broker reaper error: %s", exc)

    # ------------------------------------------------------------------ Introspection & Shutdown

    @staticmethod
    def _launched_lora(worker: Any, model_id: str) -> dict | None:
        """The lora block the running engine for `model_id` started with (None when not running)."""
        fn = getattr(worker, "launched_spec", None)
        if not callable(fn):
            return None
        try:
            spec = fn(model_id)
        except Exception:
            return None
        lora = getattr(spec, "lora", None) if spec is not None else None
        if lora is None and isinstance(spec, dict):
            lora = spec.get("lora")
        return lora if isinstance(lora, dict) else ({} if spec is not None else None)

    def route_lora(self, lease: TurnLease, req_lora: Any) -> Any:
        """A request's "lora" list mapped onto the adapters the lease's engine loaded
        (see registry.route_lora_request); the active adapter is read from the current config."""
        current = self.registry.get_model(lease.model_id)
        current_lora = current.lora if current is not None else getattr(lease.spec, "lora", {})
        return registry.route_lora_request(req_lora, current_lora, self._launched_lora(lease.worker, lease.model_id))

    def status(self) -> dict[str, Any]:
        """Return a thread-safe snapshot of models, aliases, policy, memory, GPU leases, and stats.

        A model with LoRA adapters also carries "lora": {switchable, active, adapters: [{id, name,
        strength, loaded}]} (loaded is null while the model isn't running)."""
        policy = self._read_policy()
        aliases = self.registry.aliases()
        specs = self.registry.list_models()
        snap = self._snapshot()

        with self._lock:
            workers = {s.id: self._workers.get(s.id) for s in specs}
        loras = {s.id: registry.lora_summary(s.lora, self._launched_lora(workers.get(s.id), s.id)) for s in specs}

        with self._lock:
            for spec in specs:
                self._ensure_state_locked(spec)
            models_out = [{**self._states[s.id].to_dict(), "name": s.name, "engine": s.engine,
                           **({"lora": loras[s.id]} if loras.get(s.id) else {}),
                           **({"remote": True, "provider_id": s.provider} if getattr(s, "provider", "") else {})}
                          for s in specs]
            for mid, rt in self._states.items():
                if not any(s.id == mid for s in specs):
                    models_out.append(rt.to_dict())

            gpu_leases = [
                {
                    "lease_id": g.lease_id,
                    "requester": g.requester,
                    "engine": g.engine,
                    "peak_gb": g.peak_gb,
                    "exclusive": g.exclusive,
                    "acquired_at": g.acquired_at,
                    "yielded_models": list(g.yielded_models),
                }
                for g in self._gpu_leases.values()
            ]
            reclaimable = sorted(self._reclaimable_gpu.keys())
            queued_turns = sum(1 for w in self._turn_waiters if not w.cancelled)
            now = self._clock()
            job_holds = sum(1 for h in self._job_holds.values() if self._hold_live_locked(h, now, policy))
            stats = dict(self._stats)

        return {
            "models": models_out,
            "aliases": aliases,
            "default": self.registry.default_model_id(),
            "policy": policy,
            "memory": snap.to_dict(),
            "active_gpu_leases": gpu_leases,
            "reclaimable_gpu": reclaimable,
            "queued_turns": queued_turns,
            "job_holds": job_holds,
            "stats": stats,
        }

    def shutdown(self) -> None:
        """Stop the idle reaper and cleanly stop all engine workers."""
        self._stop_event.set()
        with self._lock:
            self._cond.notify_all()
        if self._reaper_thread is not None and self._reaper_thread.is_alive():
            self._reaper_thread.join(timeout=2.0)

        with self._lock:
            workers = list(self._workers.values())
        seen: set[int] = set()
        for w in workers:
            if w is None or id(w) in seen:
                continue
            seen.add(id(w))
            stop_fn = getattr(w, "stop_all", None)
            if callable(stop_fn):
                try:
                    stop_fn()
                except Exception as exc:
                    logger.warning("Worker stop_all failed during shutdown: %s", exc)
        factory_stop = getattr(self._worker_factory, "stop_all", None)
        if callable(factory_stop):
            try:
                factory_stop()
            except Exception as exc:
                logger.warning("WorkerFactory stop_all failed during shutdown: %s", exc)

        with self._lock:
            for rt in self._states.values():
                rt.state = "unloaded"
                rt.active_turns = 0
                rt.endpoint_url = ""
            self._leases.clear()
            self._gpu_leases.clear()
            self._gpu_yield_active = False
            self._draining_models.clear()
            self._cond.notify_all()
