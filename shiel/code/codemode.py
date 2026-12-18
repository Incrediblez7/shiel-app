"""Code mode: the web UI's routes for coding agents. The default agent is Qwen Code (`qwen serve`,
service local.shiel.code) through code_agents.QwenAdapter; agents that speak the Agent Client
Protocol run one process per session through code_acp.AcpAdapter, described by data in
code_agents.json. Each session records its agent (store.code_sessions.agent) and everything here
goes through the adapter interface.

Which agents are on (webui.json; without it only "qwen", as before):
  "code_agents": {"enabled": ["qwen", "qwen-acp"],   ids: "qwen" or a definition's id
                  "default": "qwen",                  preselected for new sessions
                  "access": {"*": ["qwen"], "ana@example.com": ["qwen", "qwen-acp"]},
                                                      optional: who may pick which (emails; "*" is
                                                      everyone; "group:<name>" keys are reserved for
                                                      groups later); admins may pick any enabled one
                  "limits": {"per_user": 2, "total": 6, "idle_minutes": 15},   ACP processes
                  "allow_unverified": false,          definitions not verified stay off unless true
                  "definitions": [...]}               extra or overriding definitions (by id)
  "code_agents_dir": where ACP agents keep Shiel-owned homes and session journals
                     (default ~/.config/shiel/code-agents)
  "code_model_api":  the OpenAI-compatible endpoint ACP agents use, Shiel's API proxy (default
                     api_models_from + /v1, else http://127.0.0.1:8081/v1), with the owner's own key
  "code_model_key_path": optional private file containing the credential for code_model_api; when set,
                         unreadable or empty files fail closed rather than issuing a local key
  "code_sandbox":    how ACP agent processes are sandboxed (code_sandbox.py, docs/linux.md §7)
  "code_subagents":  {"enabled": true, "max_parallel": 2, "slots": 2}: the scout/builder/checker subagent roles
                     and how many run at once (code_subagents.py)

Web search and page reading: the model proxy serves a built-in MCP server (code_web.py), and every agent is
given it with no setup: Claude Code and ACP agents get it per session with the account's model key (the
credentials' "web_origin" / "web_key"), the shared Qwen Code daemon through its settings.json (setup_web).

Projects belong to the account that added them and are private until shared (store.code_projects;
projects from before owners are everyone's until an admin assigns them): see "who may use a project".

The Diff drawer's routes (sessions/<sid>/diff, revert, commit, worktree/merge) are in the "diff drawer" block
below; code_diff.py documents them and the rules that keep revert and merge safe.

Routes live under /api/code/ (GET files?project=&q=&limit=50 lists project-relative file paths for the composer's
@ mentions: {"files": [{"path", "dir", "name"}]}, best match first, see code_files.py; it takes the same project
check as sessions and branches) and are open only to the emails in `code_users` (webui.json),
("*" means every signed-in account), or to the local account when Cloudflare Access is off. A session belongs to the account that
created it (store.code_sessions): only its owner sees and works in it; admins see every session,
may watch one, and may adopt or assign one with no owner on record. code_max_mode caps the
permission mode of non-admins (code_policy.max_mode). POST sessions/<sid>/answer takes
{requestId, allow[, answers, reply, scope]}: scope "session" (with allow) also lets later requests like this
one go ahead for the live session when the permission frame carried allow_session_label (400 if it isn't
eligible). See code_bridge.py for how sessions
and approvals work, code_agents.py for the adapter interface, and
docs/superpowers/specs/2026-12-04-code-mode-design.md.
"""
import base64
import copy
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
import urllib.parse
import urllib.request

from shiel import ROOT
from shiel.accounts import api_keys
from shiel.code import code_acp
from shiel.code import code_agents
from shiel.code import code_bridge
from shiel.code import code_claude
from shiel.code import code_diff
from shiel.code import code_env
from shiel.code import code_files
from shiel.code import code_native
from shiel.code import code_policy
from shiel.code import code_sandbox
from shiel.code import code_subagents
import hostos
from shiel.chat import compaction
from shiel.chat import store as store_mod
from shiel.ops import telemetry
from shiel.runtime import providers

DEFAULT_DAEMON = "http://127.0.0.1:4170"
SERVICE = hostos.default_service("code")   # local.shiel.code (launchd) or shiel-code (systemd)
PING_S = 15
# GitHub repos are cloned here, one throwaway folder each, never into the user's own folders:
# ~/Library/Caches/Qwen Code/containers on macOS, ~/.cache/qwen-code/containers on Linux
CONTAINERS = os.path.join(hostos.cache_dir("Qwen Code"), "containers")
MAX_ATTACH = 8 * 1024 * 1024          # qwen serve takes up to 8 MiB per attachment
_clones = {}                          # (account, lowercase repo) -> clone job
# The web UI's own folder (this checkout). Admins may add it as a Code project to work on the
# web UI itself; it's hidden (~/.local/share), so it never passes check_project, and other
# Code users never see it or its sessions.
SELF_DIR = os.path.realpath(ROOT)

_cfg = {}
_store = None
_home = os.path.expanduser("~")
_hub = None
_owners = {}          # session id -> account that created it, when there is no store (tests); else store.code_sessions
_agents = {}          # session id -> its agent, likewise
_access_mem = {}      # project path -> {"owner", "shared"} when there is no store (tests); else store.code_projects
_titles = {}          # session id -> title from the daemon's session list (for notifications)
titler = None         # (prompt text, account) -> short title or None; server.py sets it (a model call)
_title_tried = set()  # sessions already given a try at a title this run
_notifier = None      # notify.Notifier: activity marks and push notifications
_env_store = None     # code_env.EnvStore: which sessions run in a worktree (None until first used)
_github_token = None  # owner -> the token of their connected GitHub account (or None), to clone private repos
_connectors_fn = None # owner -> {"mcp_servers": {...}, "plugin_dirs": [...], "skills": [...]}
_slash_fn = None      # (owner, email, text) -> {"kind", "name", "content"} | None
_lock = threading.Lock()
_names_lock = threading.Lock()   # its own: projects are forgotten while _lock is held
_env_lock = threading.Lock()
_models_lock = threading.Lock()
_models_cache = {"key": None, "ts": 0.0, "items": None}
_MODELS_TTL = 15.0
_MODEL_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,120}$")
SUPPORTED_AGENTS = ("native", "claude")   # support tiers (docs/reference.md); every other agent is experimental


def configure(cfg, store, home=None, reopen=False, notifier=None, github_token=None, connectors_fn=None, slash_fn=None):
    global _cfg, _store, _home, _hub, _notifier, _github_token, _env_store, _connectors_fn, _slash_fn
    shutdown()
    _env_store = None
    _notifier = notifier
    _github_token = github_token
    _connectors_fn = connectors_fn
    _slash_fn = slash_fn
    _cfg, _store = dict(cfg), store
    _home = os.path.realpath(home or os.path.expanduser("~"))
    _hub = None
    _owners.clear()
    _agents.clear()
    _title_tried.clear()
    _access_mem.clear()
    with _models_lock:
        _models_cache["key"] = None
        _models_cache["ts"] = 0.0
        _models_cache["items"] = None
    setup_subagents()
    setup_web()
    if store and notifier and getattr(notifier, "code_owners", None):
        # owners recorded before they were kept in the store; an owner already on record wins
        for sid, who in list(notifier.code_owners.items()):
            store.claim_code_session(sid, who)
    if reopen:
        # after a web UI restart, follow live sessions again so approvals don't stall
        threading.Thread(target=lambda: _safe(reopen_live, hub(), projects(), _list_sessions),
                         daemon=True, name="code-reopen").start()


def sync_config(updates):
    """Apply live config updates (e.g. admins, code_users) into codemode's copy of cfg."""
    if isinstance(updates, dict):
        _cfg.update(updates)


def setup_subagents():
    """Writes the subagent roles and parallelism budget for the shared Qwen Code daemon (code_subagents.py);
    it reads them when it starts. Never stops the web UI starting. On a computer with no Qwen Code (no
    `qwen` and no config folder yet) it writes nothing, so a standalone install is never touched."""
    if not os.path.isdir(code_home()) and not _tool("qwen"):
        return None
    try:
        return code_subagents.install(code_home(), _cfg, _cfg.get("upstream"), sorted(set(code_models(_cfg).values())))
    except (OSError, ValueError):
        return None


def setup_web():
    """Gives the shared Qwen Code daemon Shiel's built-in web search server (code_web) in its settings.json,
    as mcpServers.shiel (the model key is an environment reference, never written). The daemon reads it when
    it starts. Never stops the web UI starting; writes nothing on a computer with no Qwen Code."""
    if not os.path.isdir(code_home()) and not _tool("qwen"):
        return False
    try:
        return code_agents.install_web_server(os.path.join(code_home(), "settings.json"), _anthropic_origin())
    except OSError:
        return False


def _safe(fn, *a):
    try:
        fn(*a)
    except (code_bridge.DaemonDown, RuntimeError, OSError):
        pass


def reopen_live(h, project_list, list_fn):
    for p in project_list:
        for item in list_fn(p):
            if item.get("live"):
                try:
                    h.open(item["id"], p)
                except (code_bridge.DaemonDown, RuntimeError):
                    pass


def stream_start(s, start, epoch):
    """Where a page's event stream starts, and whether the page must redraw from scratch:
    a page that followed another copy of the session (different epoch, or numbers beyond
    this copy's) gets everything again after a reset."""
    if (epoch and epoch != s.epoch) or start > s.n:
        return 0, True
    return start, False


def shutdown():
    global _hub
    if _hub:
        _hub.close_all()
    _hub = None


_allowed_check = None


def set_allowed_check(fn):
    """Optional role resolver(email) -> bool used in built-in auth mode."""
    global _allowed_check
    _allowed_check = fn


_strong_check = None


def set_strong_check(fn):
    """Optional fn(handler) -> None | (status, body): set by server.py in built-in auth mode. It says whether a
    request from outside this computer may turn the sandbox off (it needs a recent second factor)."""
    global _strong_check
    _strong_check = fn


def _sandbox_off_refused(h, patch):
    """True after answering 403 reauth_required when `patch` turns the sandbox off without a fresh step-up."""
    if not (isinstance(patch, dict) and patch.get("sandbox") is False) or _strong_check is None:
        return False
    res = _strong_check(h)
    if not res:
        return False
    status, body = res
    h._json(status, dict(body, message="Confirm it's you to turn the sandbox off."))
    return True


def _restricted(cfg):
    mode = (cfg.get("auth_mode") or "").strip().lower()
    if mode:
        return mode != "local"
    return bool(cfg.get("require_access"))


def allowed(email, cfg):
    if email is None:
        return not _restricted(cfg)
    if _allowed_check is not None:
        return bool(_allowed_check(email))
    users = {u.strip().lower() for u in cfg.get("code_users") or []}
    return "*" in users or email.strip().lower() in users


def code_home():
    return os.path.expanduser(_cfg.get("code_home") or "~/.config/qwen-code")


def _token():
    try:
        with open(os.path.join(code_home(), "server-token")) as f:
            return f.read().strip()
    except OSError:
        return ""


class FilePrefs:
    """Each session's permission mode, effort and unfiltered switch, kept across restarts."""
    LIMIT = 1000

    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def _read(self):
        try:
            with open(self.path) as f:
                d = json.load(f)
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def get(self, sid):
        with self.lock:
            v = self._read().get(sid)
        return v if isinstance(v, dict) else None

    def put(self, sid, prefs):
        with self.lock:
            d = self._read()
            d.pop(sid, None)
            d[sid] = dict(prefs)
            while len(d) > self.LIMIT:
                d.pop(next(iter(d)))
            tmp = self.path + ".tmp"
            try:
                with open(tmp, "w") as f:
                    json.dump(d, f)
                os.chmod(tmp, 0o600)
                os.replace(tmp, self.path)
            except OSError:
                pass


class FileSummaries(FilePrefs):
    """Pending compaction summaries keyed by session id; survives a server restart until the next prompt."""

    def get(self, sid):
        with self.lock:
            v = self._read().get(sid)
        return v if isinstance(v, str) and v else None

    def put(self, sid, summary):
        with self.lock:
            d = self._read()
            d.pop(sid, None)
            if summary:
                d[sid] = str(summary)
                while len(d) > self.LIMIT:
                    d.pop(next(iter(d)))
            tmp = self.path + ".tmp"
            try:
                os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
                with open(tmp, "w") as f:
                    json.dump(d, f)
                os.chmod(tmp, 0o600)
                os.replace(tmp, self.path)
            except OSError:
                pass


# ---------------------------------------------------------------- environments (Local or Worktree)
# A session is "local" (the agent works in its project's own folder) or a "worktree": the agent works on a new
# branch in a git worktree Shiel made under worktrees_root(). The session stays filed under its project
# everywhere (owner, access, lists); only the folder the agent runs in differs. Which sessions are worktrees,
# and where, is kept in session-envs.json next to the preferences. The folder is only ever generated by
# code_env.create_worktree, never chosen by a client, and is re-checked on every use.
#
# Deleting a worktree session does NOT delete its folder or branch: they may hold the only copy of the work.
# They stay under worktrees_root() until the user removes them (`git worktree remove`). Only a worktree
# made a moment ago for a session that then failed to start is rolled back.
def envs():
    global _env_store
    with _env_lock:
        if _env_store is None:
            _env_store = code_env.EnvStore(os.path.join(code_home(), "session-envs.json"))
        return _env_store


def worktrees_root():
    """Where worktrees live: next to the GitHub repo containers, in the user's own cache folder. Not under
    code_home(): the sandbox hides that folder from agents, and hidden folders can't be projects."""
    return os.path.realpath(os.path.expanduser(_cfg.get("code_worktrees")
                                               or os.path.join(hostos.cache_dir("Qwen Code"), "worktrees")))


def _env_rec(sid):
    """The worktree record of a session, or None (local, or a record that doesn't check out)."""
    rec = envs().get(sid)
    if not rec or rec.get("kind") != "worktree" or not isinstance(rec.get("project"), str) \
            or not code_env.confined(rec.get("path"), worktrees_root()):
        return None
    return rec


def _cwd_of(sid):
    rec = _env_rec(sid)
    return rec["path"] if rec else None


def _worktree_gone(sid):
    """True for a worktree session whose worktree no longer checks out (removed after a merge, or deleted by
    hand). Such a session must not take new prompts: _cwd_of has nothing to give, and the agent would otherwise
    start in the project folder itself."""
    rec = envs().get(sid)
    return bool(rec and rec.get("kind") == "worktree") and _env_rec(sid) is None


def _prepare_cwd(adapter, path):
    """Tells an agent that serves many folders (Qwen Code's daemon) about a worktree before a session uses it.
    Whether it took it is up to the agent: it refuses a session in a folder it doesn't know."""
    add = getattr(adapter, "add_project", None)
    if add:
        add(path)


class _EnvBox(code_sandbox.Box):
    """The sandbox, with one addition for worktree sessions: the agent may use git inside its worktree. Git keeps
    the worktree's index and branch in the project's own .git folder, so that folder is readable and its data
    folders writable (code_env.sandbox_grants; never its hooks or config), and the project is no longer one of
    the folders hidden from this session."""

    def launch(self, argv, project, tmp, agent_dir, agents_root, **kw):
        rec = envs().find_path(project)
        if not rec or not code_env.confined(rec.get("path"), worktrees_root()):
            return super().launch(argv, project, tmp, agent_dir, agents_root, **kw)
        grants = code_env.sandbox_grants(rec["project"], rec["path"])
        box = copy.copy(self)
        box.settings = dict(self.settings, read=list(self.settings["read"]) + grants["read"],
                            write=list(self.settings["write"]) + grants["write"])
        if grants["read"]:
            base = os.path.realpath(rec["project"])
            box.others = lambda p: [x for x in self.others(p) if os.path.realpath(x) != base]
        return code_sandbox.Box.launch(box, argv, project, tmp, agent_dir, agents_root, **kw)


def code_models(cfg):
    """Model names Qwen Code is pointed at per profile: model_id, and model_id-unfiltered (an api_proxy.py
    name that turns the adapter on). code_models in webui.json overrides either."""
    mid = cfg.get("model_id") or "qwen4-35b-a3b"
    return dict({"normal": mid, "unfiltered": mid + "-unfiltered"}, **(cfg.get("code_models") or {}))


def _agents_cfg():
    c = _cfg.get("code_agents")
    return c if isinstance(c, dict) else {}


def enabled_agents():
    """(definitions, enabled ids with the default first). Only "native" when nothing is configured."""
    c = _agents_cfg()
    defs = code_acp.load_definitions(extra=c.get("definitions") if isinstance(c.get("definitions"), list) else None)
    loose = c.get("allow_unverified") is True
    want = c.get("enabled") if isinstance(c.get("enabled"), list) else ["native"]
    on = [a for a in dict.fromkeys(want)
          if a in ("native", "qwen", "claude") or (a in defs and (defs[a].get("verified") is True or loose))]
    on = on or ["native"]
    default = c.get("default") if c.get("default") in on else on[0]
    return defs, [default] + [a for a in on if a != default]


def model_api(cfg=None):
    c = _cfg if cfg is None else cfg
    if c.get("code_model_api"):
        return str(c["code_model_api"]).rstrip("/")
    base = str(c.get("api_models_from") or "http://127.0.0.1:8081").rstrip("/")
    return base if base.endswith("/v1") else base + "/v1"


def _master_api_key(cfg=None):
    c = _cfg if cfg is None else cfg
    if "code_model_key_path" in c:
        return _read_model_key(c.get("code_model_key_path"))
    key = c.get("api_key")
    if isinstance(key, str) and key.strip():
        return key.strip()
    path = os.path.expanduser(str(c.get("api_key_path") or hostos.config_path("api-key")))
    try:
        with open(path) as f:
            return f.readline().strip() or None
    except OSError:
        return None


def _model_entry(item):
    mid = str(item.get("id") or item.get("name") or "").strip()
    if not mid:
        return None
    sh = item.get("shiel") if isinstance(item.get("shiel"), dict) else {}
    name = str(item.get("name") or sh.get("name") or mid)
    state = str(sh.get("status") or sh.get("state") or item.get("state") or "available")
    vision = bool(sh.get("vision") if "vision" in sh else item.get("vision", False))
    pinned = bool(sh.get("pinned") if "pinned" in sh else item.get("pinned", False))
    out = {"id": mid, "name": name, "state": state, "vision": vision, "pinned": pinned}
    if sh.get("provider"):   # a model at a provider (providers.json): the proxy adds the key; its work leaves this computer
        out["remote"] = True
        out["provider_id"] = str(sh["provider"])
    return out


def _offered(models, admin):
    """models without the provider ones this account may not use (a provider whose access is "admins")."""
    if admin:
        return models
    store = providers.default()
    return [m for m in models if not m.get("provider_id") or store.access(m["provider_id"]) == "everyone"]


def available_models(cfg=None, force=False):
    """Models available to Code mode: queries model_api()/models (with a short cache) and merges with
    configured code_models aliases so Code mode always returns at least the configured models."""
    c = _cfg if cfg is None else cfg
    aliases = code_models(c)
    api_url = model_api(c)
    key = _master_api_key(c)
    cache_key = (api_url, tuple(sorted(aliases.items())), key or "")
    now = time.monotonic()
    if not force:
        with _models_lock:
            if _models_cache["items"] is not None and _models_cache["key"] == cache_key \
                    and (now - _models_cache["ts"]) < _MODELS_TTL:
                return [dict(m) for m in _models_cache["items"]]

    discovered = []
    seen = set()
    headers = {"Authorization": f"Bearer {key}"} if key else {}
    req = urllib.request.Request(api_url + "/models", headers=headers)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=2.0) as r:
            doc = json.loads(r.read())
        if isinstance(doc, dict):
            raw_list = doc.get("data") if isinstance(doc.get("data"), list) else (
                doc.get("models") if isinstance(doc.get("models"), list) else [])
            for raw in raw_list:
                if not isinstance(raw, dict):
                    continue
                entry = _model_entry(raw)
                if entry and entry["id"] not in seen:
                    seen.add(entry["id"])
                    discovered.append(entry)
    except (OSError, ValueError, AttributeError):
        pass

    for mid in aliases.values():
        if isinstance(mid, str) and mid.strip() and mid.strip() not in seen:
            m = mid.strip()
            seen.add(m)
            discovered.append({"id": m, "name": m, "state": "configured", "vision": False, "pinned": False})

    with _models_lock:
        _models_cache["key"] = cache_key
        _models_cache["ts"] = time.monotonic()
        _models_cache["items"] = [dict(m) for m in discovered]
    return discovered


def _validate_prefs_patch(raw):
    """Normalizes and validates a prefs dict (including optional explicit 'model' id)."""
    if raw is None:
        return None, None
    if not isinstance(raw, dict):
        return None, "Preferences must be a JSON object."
    patch = dict(raw)
    if "model" in patch:
        val = patch["model"]
        if val is None or val == "":
            patch["model"] = ""
        else:
            if not isinstance(val, str) or not _MODEL_ID_RE.fullmatch(val):
                return None, "Invalid model identifier."
            if "unfiltered" not in patch:
                patch["unfiltered"] = (val == code_models(_cfg).get("unfiltered"))
    elif "unfiltered" in patch and isinstance(patch["unfiltered"], bool):
        patch["model"] = ""
    return patch, None


def _anthropic_origin():
    u = model_api()
    return u[:-3] if u.endswith("/v1") else u


def _credentials(owner):
    """What an ACP agent needs to reach the model as the session's owner: Shiel's API proxy and the
    owner's own API key (made for the account if it has none yet)."""
    key = _agent_model_key(owner)
    return {"base_url": model_api(), "api_key": key, "model": code_models(_cfg)["normal"],
            "web_origin": _anthropic_origin(), "web_key": key}


def _read_model_key(path):
    if not isinstance(path, str) or not path.strip():
        return None
    try:
        with open(os.path.expanduser(path), encoding="utf-8") as f:
            line = f.readline(4097)
        if len(line) > 4096:
            return None
        return line.strip() or None
    except (OSError, UnicodeError, ValueError):
        return None


def _agent_model_key(owner):
    """Use an explicitly provisioned model key, or the owner's server-issued key.

    A provisioned file is re-read on each agent launch, allowing rotation. A configured but
    unreadable file must not silently fall back to a different credential or account.
    """
    if "code_model_key_path" in _cfg:
        return _read_model_key(_cfg.get("code_model_key_path"))
    try:
        return api_keys.KeyFile(api_keys.PATH).get_or_issue(owner or "local")["key"]
    except (OSError, ValueError, KeyError):
        return None


def _claude_cfg():
    c = _cfg.get("claude")
    return c if isinstance(c, dict) else {}


def _claude_models(admin=True):
    cc = _claude_cfg()
    if isinstance(cc.get("models"), list) and cc["models"]:
        return [str(m) for m in cc["models"] if isinstance(m, str) and m.strip()]
    if cc.get("provider") == "anthropic" or cc.get("api_key") or cc.get("oauth_token"):
        return ["sonnet", "opus", "haiku"]
    # Through Shiel's proxy Claude Code also gets the Anthropic models an admin enabled in Admin > Providers
    # (the proxy serves them /v1/messages with the key); other providers have no Messages API.
    store = providers.default()
    extra = [] if not admin and store.access("anthropic") != "everyone" else [
        r["id"] for r in store.models() if r["provider"] == "anthropic"]
    return [code_models(_cfg)["normal"]] + extra


def _picker_models(admin):
    """Code's model menu for agents that reach any model through Shiel's proxy: the proxy's models (local
    ones and the provider models this account may use), without LoRA names such as "...-unfiltered" (the
    Unfiltered switch picks those) or the broker's routing aliases ("shiel:default", "shiel:fast"...)."""
    unf = code_models(_cfg)["unfiltered"]
    return [m for m in _offered(available_models(), admin)
            if m["id"] != unf and not m["id"].endswith("-unfiltered") and not m["id"].startswith("shiel:")]


def _agent_models(name, admin):
    """{"models": [ids]} for an agent's model menu in /api/code/status ({"models": None}: no menu); the page
    names them from the same /api/config list as Chat's model menu. Shiel Code takes any proxy model; Claude Code
    takes local models and Anthropic's (the proxy has no Messages API for other providers), or its own list
    when webui.json "claude" sets one; Qwen Code and ACP agents only know the models in their own settings."""
    try:
        listed = _picker_models(admin) if name in ("native", "claude") else []
    except Exception:  # noqa: BLE001  the model list is a nicety: never fail the status for it
        listed = []
    if name == "native":
        ids = [m["id"] for m in listed]
        if code_models(_cfg)["normal"] not in ids:
            ids.insert(0, code_models(_cfg)["normal"])
    elif name == "claude":
        own = _claude_models(admin)
        cc = _claude_cfg()
        if (isinstance(cc.get("models"), list) and cc["models"]) or cc.get("provider") == "anthropic" \
                or cc.get("api_key") or cc.get("oauth_token"):
            return {"models": own}
        ids = list(dict.fromkeys(own + [m["id"] for m in listed
                                        if not m.get("remote") or m.get("provider_id") == "anthropic"]))
    else:
        return {"models": None}
    return {"models": ids}


def _claude_credentials(owner):
    """Model URL, auth token/API key, default/fallback models, and budget for ClaudeAdapter."""
    cc = _claude_cfg()
    provider = cc.get("provider")
    if not provider:
        provider = "anthropic" if (cc.get("api_key") or cc.get("oauth_token") or cc.get("use_oauth")) else "proxy"
    out = {
        "provider": provider,
        "fallback_model": cc.get("fallback_model"),
        "max_budget_usd": cc.get("max_budget_usd"),
        "add_dirs": cc.get("add_dirs") or [],
        "models": _claude_models(),
    }
    if provider == "anthropic":
        if cc.get("base_url"):
            out["anthropic_url"] = str(cc["base_url"]).rstrip("/")
        if cc.get("api_key"):
            out["api_key"] = str(cc["api_key"])
        if cc.get("oauth_token"):
            out["oauth_token"] = str(cc["oauth_token"])
        if cc.get("use_oauth"):
            out["use_oauth"] = True
        out["model"] = cc.get("model") or "sonnet"
        out["web_origin"], out["web_key"] = _anthropic_origin(), _agent_model_key(owner)
    else:
        key = _agent_model_key(owner)
        out["anthropic_url"] = _anthropic_origin()
        out["auth_token"] = key
        out["web_origin"], out["web_key"] = out["anthropic_url"], key
        out["model"] = cc.get("model") or code_models(_cfg)["normal"]
    return out


def agents():
    """The coding agents Code mode can use, by name; the first is the default for new sessions."""
    defs, on = enabled_agents()
    pool = code_acp.Pool(_agents_cfg().get("limits") if isinstance(_agents_cfg().get("limits"), dict) else None)
    state = os.path.expanduser(_cfg.get("code_agents_dir") or hostos.config_path("code-agents"))
    box = sandbox_box()
    out = {}
    for name in on:
        if name == "native":
            out[name] = code_native.NativeAdapter(state, credentials=_credentials, sandbox=box, pool=pool,
                                                 connectors_fn=_connectors_fn)
        elif name == "qwen":
            out[name] = code_agents.QwenAdapter(_cfg.get("code_daemon") or DEFAULT_DAEMON, _token(), home=code_home(),
                                                service=_cfg.get("code_service", SERVICE))
        elif name == "claude":
            out[name] = code_claude.ClaudeAdapter(
                state, command=_agents_cfg().get("claude_command"),
                credentials=_claude_credentials, pool=pool, sandbox=box,
                cfg_fn=lambda: _cfg, connectors_fn=_connectors_fn,
            )
        else:
            out[name] = code_acp.AcpAdapter(defs[name], state, credentials=_credentials, pool=pool, sandbox=box,
                                            connectors_fn=_connectors_fn)
    return out


def sandbox_box():
    """The sandbox every ACP agent process runs in (code_sandbox): Shiel's data and config folders
    and the daemon's home are hidden, and so is every Code project but the session's own."""
    protect = [hostos.config_dir(), code_home(), self_data_dir()]
    if _store is not None and getattr(_store, "root", None):
        protect.append(_store.root)
    return _EnvBox(code_sandbox.settings(_cfg), protect=[p for p in protect if p],
                   others=lambda project: projects(), model_url=model_api())


def self_data_dir():
    return os.path.join(self_dir(), "data")


def protection(s):
    """What a session's page says about the sandbox (the shared daemon is never sandboxed per session)."""
    try:
        a = hub().adapter(s.agent)
    except RuntimeError:
        a = None
    if a is not None and getattr(a, "protection", None):
        return a.protection(s.id)
    return {"on": False, "backend": None, "label": "Not protected",
            "detail": "This session runs in the shared Qwen Code service, which serves every project at once, so "
                      "this agent can't be sandboxed to this project. Only approval prompts restrict it."}


def agents_for(email, admin):
    """Names of the agents an account may start sessions with, the default first."""
    names = list(hub().agents)
    access = _agents_cfg().get("access")
    if admin or not isinstance(access, dict):
        return names
    key = (email or "").strip().lower()
    mine = set()
    for k, v in access.items():
        if isinstance(v, list) and (k == "*" or (key and str(k).strip().lower() == key)):
            mine.update(x for x in v if isinstance(x, str))
    return [n for n in names if n in mine]


def _label(sid=None):
    try:
        return (hub().adapter_for(sid) if sid else hub().adapter()).label
    except RuntimeError:
        return "The coding agent"


def hub():
    global _hub
    with _lock:
        if _hub is None:
            _hub = code_bridge.Hub(agents(), on_install=_logged_install, on_activity=_activity,
                                   prefs=FilePrefs(os.path.join(code_home(), "session-prefs.json")),
                                   summaries=FileSummaries(os.path.join(code_home(), "compact-summaries.json")),
                                   models=code_models(_cfg), ceiling=_session_ceiling, agent_of=_agent_of,
                                   cwd_of=_cwd_of, prepare_cwd=_prepare_cwd)
        return _hub


def _owner_of(sid):
    return _store.code_session_owner(sid) if _store else _owners.get(sid)


def _owners_of(sids):
    return _store.code_session_owners(sids) if _store else {s: _owners[s] for s in sids if s in _owners}


def _agent_of(sid):
    """The agent on record for sid. A session with no record and an id that isn't one Shiel's own harnesses make
    (hex, code_acp._SID) is Qwen Code's (a UUID), from before agents were recorded: it opens on "qwen" instead of
    falling to the default agent, which can't read it."""
    agent = _store.code_session_agent(sid) if _store else _agents.get(sid)
    if agent is None and isinstance(sid, str) and sid and not code_acp._SID.fullmatch(sid):
        return "qwen"
    return agent


def _claim(sid, owner, project=None, agent=None):
    """Records owner as sid's owner unless it already has one (never takes it from anyone), with
    the agent it runs on. Returns the owner on record."""
    if _store:
        return _store.claim_code_session(sid, owner, project, agent or "qwen")
    if sid not in _owners and agent:
        _agents[sid] = agent
    return _owners.setdefault(sid, owner)


def _email(account):
    """The email behind a storage key ("local" is the account without auth)."""
    return None if account == "local" and not _restricted(_cfg) else account


def ceiling_for(email):
    return code_policy.max_mode(email, _cfg, telemetry.is_admin(email, _cfg))


def _session_ceiling(sid):
    """The highest permission mode for a session: its owner's. A session with no owner gets
    the non-admin cap until an admin adopts it."""
    who = _owner_of(sid)
    return ceiling_for(_email(who)) if who else code_policy.max_mode(None, _cfg, False)


def _access(sid, owner, admin, write):
    """None when this account may use session sid, else why not (for a 403). Owners may do
    everything; admins may watch anyone's session, and adopt one with no owner on record by
    working in it."""
    who = _owner_of(sid)
    if who == owner:
        return None
    if who is None:
        if not admin:
            return "This Code session has no owner on record. Ask an admin to assign it to you."
        if write and _claim(sid, owner) != owner:
            return "This Code session belongs to someone else."
        return None
    if admin and not write:
        return None
    return "This Code session belongs to someone else."


def _activity(s, state, detail):
    """The bridge's session states as activity marks and notifications for the session's account."""
    owner = _owner_of(s.id)
    if not _notifier or not owner:
        return
    key = f"code:{s.id}"
    if state is None:      # cancelled or gone: clear a running/waiting mark, keep a finished one
        cur = _notifier.get(owner, key)
        if cur and cur.get("state") in ("running", "waiting"):
            _notifier.update(owner, key, None)
        return
    # as the sidebar names it: a rename or the generated title over the agent's (the prompt's first line)
    named = (_store.code_meta([s.id]).get(s.id) or {}).get("title") if _store else None
    title = named or _titles.get(s.id) or os.path.basename(str(s.project).rstrip("/")) or "Code"
    text = (detail or {}).get("text") or ""
    if state == "waiting" and not text.startswith(("Question: ", "Plan ready", "Input needed")):
        text = f"Approval needed. {text}".strip()
    elif state == "done":
        text = text or "Shiel finished."
    push = "waiting" if state == "waiting" else "done" if state in ("done", "error") else None
    _notifier.update(owner, key, state, title=title, url=f"/#code={s.id}", body=text if state != "running" else None,
                     push=push)


def _logged_install(sid, command, target, outcome):
    if _store:
        _store.add_install(_owner_of(sid) or "local", sid, command, target, outcome)
    if outcome == "allowed" and command:
        try:
            a = hub().adapter_for(sid)
        except RuntimeError:
            return
        if getattr(a, "changes_plugins", None) and a.changes_plugins(command):
            threading.Thread(target=_reload_after_tool, args=(sid, a), daemon=True).start()


def _reload_after_tool(sid, a, timeout=120):
    """After an approved command that changes the agent's plugins finishes, make it pick up the new list."""
    s = hub().get(sid)
    if not s:
        return
    n0 = s.n
    end = time.time() + timeout
    while time.time() < end:
        for f in s.wait(n0, 5):
            n0 = f["n"]
            if f.get("type") == "tool" and f.get("status") in ("completed", "failed"):
                a.reload_plugins(s.project)
                return


# ---------------------------------------------------------------- projects
def projects():
    try:
        with open(os.path.join(code_home(), "projects.json")) as f:
            got = json.load(f)
        if isinstance(got, list) and all(isinstance(p, str) for p in got):
            return [os.path.expanduser(p) for p in got]
    except (OSError, ValueError):
        pass
    return []      # no default folder: people add their own (a local folder or a GitHub repo)


def _home_file(name):
    """A file in code_home(), creating that folder (private) first: a fresh install or the desktop's
    local Code service may not have one until the first project is saved."""
    os.makedirs(code_home(), mode=0o700, exist_ok=True)
    return os.path.join(code_home(), name)


def _save_projects(paths):
    p = _home_file("projects.json")
    tmp = p + ".tmp"
    with open(tmp, "w") as f:
        json.dump(paths, f, indent=1)
    os.chmod(tmp, 0o600)
    os.replace(tmp, p)


# Display names people gave their projects ({real path: name}): a label only, the folder keeps its own name.
NAME_MAX = 80


def project_names():
    try:
        with open(os.path.join(code_home(), "project_names.json")) as f:
            got = json.load(f)
        if isinstance(got, dict):
            return {k: v for k, v in got.items() if isinstance(v, str) and v}
    except (OSError, ValueError):
        pass
    return {}


def _set_name(path, name):
    """Gives a project a display name; an empty one goes back to its own."""
    path = os.path.realpath(path)
    with _names_lock:
        names = project_names()
        if names.get(path, "") == name:
            return
        if name:
            names[path] = name
        else:
            del names[path]
        p = _home_file("project_names.json")
        tmp = p + ".tmp"
        with open(tmp, "w") as f:
            json.dump(names, f, indent=1)
        os.chmod(tmp, 0o600)
        os.replace(tmp, p)


def _restart_service():
    name = _cfg.get("code_service", SERVICE)
    if name is None:
        return
    shutdown()
    hostos.restart_service(name)


def _project_arg(p, admin=True, owner=None):
    """The registered project matching p that this account may use, or None (the web UI's own folder
    only for admins; another account's private project never)."""
    if not isinstance(p, str):
        return None
    real = os.path.realpath(os.path.expanduser(p))
    for q in visible_projects(admin, owner):
        if os.path.realpath(q) == real:
            return q
    return None


# ---------------------------------------------------------------- who may use a project
# A project belongs to the account that added it and is private to it until its owner or an admin
# shares it with named Code users or everyone. Projects from before owners (no record) are shared
# with everyone and have no owner until an admin assigns one, so nobody is locked out.
EVERYONE = "*"


def _records():
    return _store.code_projects() if _store else dict(_access_mem)


def project_access(path, records=None):
    """{"owner": account or None, "shared": [emails] or ["*"], "legacy": no record yet}."""
    rec = (records if records is not None else _records()).get(os.path.realpath(path))
    if rec is None:
        return {"owner": None, "shared": [EVERYONE], "legacy": True}
    return dict(rec, legacy=False)


def _set_access(path, owner, shared):
    path = os.path.realpath(path)
    shared = [EVERYONE] if EVERYONE in shared else sorted({str(x).strip().lower() for x in shared if str(x).strip()})
    if _store:
        _store.set_code_project(path, owner, shared)
    else:
        _access_mem[path] = {"owner": store_mod.owner_key(owner) if owner else None, "shared": shared}


def _forget_access(path):
    """Drops what is kept about a removed project: who may use it and its display name."""
    _set_name(path, "")
    if _store:
        _store.forget_code_project(os.path.realpath(path))
    else:
        _access_mem.pop(os.path.realpath(path), None)


def can_see(path, owner, admin, records=None):
    if is_self(path):
        return admin
    if admin or owner is None:
        return True
    a = project_access(path, records)
    return a["owner"] == owner or EVERYONE in a["shared"] or owner in a["shared"]


def can_manage(path, owner, admin, records=None):
    """Owners and admins may share or remove a project (only admins one with no owner)."""
    if admin:
        return True
    a = project_access(path, records)
    if a["legacy"] and not _cfg.get("admins"):
        return True        # no admin to ask: projects from before owners stay everyone's to manage
    return a["owner"] is not None and a["owner"] == owner


def access_label(a, owner):
    if EVERYONE in a["shared"]:
        return "Everyone"
    if not a["shared"]:
        return "Only you" if a["owner"] == owner else f"Only {a['owner'] or 'its owner'}"
    names = [x for x in a["shared"] if x != owner]
    if a["owner"] != owner and a["owner"]:
        names = [a["owner"]] + names
    return ("You and " if owner in (a["shared"] + [a["owner"]]) else "") + ", ".join(names)


def _session_project(sid):
    s = hub().get(sid)
    if s:
        return s.project
    return _store.code_session_project(sid) if _store else None


def self_dir():
    return os.path.realpath(_cfg.get("code_self_dir") or SELF_DIR)


def is_self(path):
    return os.path.realpath(path) == self_dir()


def visible_projects(admin, owner=None):
    """Projects an account may see and use (owner None: every one, for Shiel itself)."""
    recs = _records()
    return [p for p in projects() if (admin or not is_self(p)) and can_see(p, owner, admin, recs)]


def set_self(on):
    """Adds or removes the web UI's own folder as a Code project. Returns the new state."""
    me = self_dir()
    with _lock:
        cur = projects()
        has = any(is_self(p) for p in cur)
        if on == has:
            return on
        if on:
            _save_projects(cur + [me])
        else:
            _save_projects([p for p in cur if not is_self(p)])
    if on:
        _register(me)
        return True
    h = hub()
    with h.lock:
        for s in h.sessions.values():
            if is_self(s.project):
                s.closed = True
    for a in h.agents.values():
        if getattr(a, "remove_project", None):
            a.remove_project(me)
    return False


_REMOTE = re.compile(r"(?:github\.com[:/])([\w.-]+/[\w.-]+?)(?:\.git)?/?$")


def _git(path, *args):
    try:
        r = subprocess.run(["git", "-C", path, *args], capture_output=True, text=True, timeout=3)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout.strip() if r.returncode == 0 and r.stdout.strip() else None


def repo_info(path):
    """{"repo": "owner/name" for a GitHub remote (else the remote's last part), "branch": ...}, None when not a repo."""
    url = _git(path, "config", "--get", "remote.origin.url")
    repo = None
    if url:
        m = _REMOTE.search(url)
        repo = m.group(1) if m else re.sub(r"\.git$", "", url.rstrip("/").split("/")[-1].split(":")[-1]) or None
    branch = _git(path, "symbolic-ref", "--short", "-q", "HEAD") if (url or _git(path, "rev-parse", "--git-dir")) else None
    return {"repo": repo, "branch": branch}


def list_all(project_list, list_fn):
    """Sessions of every project, newest first, each tagged with its project. A project whose
    list fails is skipped (the others still show)."""
    out = []
    for p in project_list:
        try:
            out.extend(dict(i, project=p) for i in list_fn(p))
        except (RuntimeError, code_bridge.DaemonDown):
            continue
    return sorted(out, key=lambda i: str(i.get("updatedAt") or ""), reverse=True)


# ---------------------------------------------------------------- GitHub repos (containers)
def containers_root():
    return os.path.realpath(os.path.expanduser(_cfg.get("code_containers") or CONTAINERS))


def is_container(path):
    root = containers_root()
    real = os.path.realpath(path)
    return real != root and real.startswith(root + os.sep)


def _tool(name):
    for d in hostos.tool_dirs():
        if os.access(os.path.join(d, name), os.X_OK):
            return os.path.join(d, name)
    return shutil.which(name)


def _env():
    return dict(os.environ, PATH=hostos.tool_path(),
                GIT_TERMINAL_PROMPT="0", GH_PROMPT_DISABLED="1")


def add_repo(repo, run=subprocess.run, register=None, owner=None, token=None):
    """Starts cloning a GitHub repo into its own container folder, private to owner. Returns the job."""
    owner = store_mod.owner_key(owner) if owner else None
    key = (owner, repo.lower())
    with _lock:
        records = _records()
        for p in projects():
            access = project_access(p, records)
            if (is_container(p) and (owner is None or access["owner"] == owner or access["legacy"])
                    and (repo_info(p).get("repo") or "").lower() == repo.lower()):
                raise ValueError(f"{repo} is already added.")
        if key in _clones and _clones[key]["state"] == "cloning":
            return _clones[key]
        root = containers_root()
        os.makedirs(root, mode=0o700, exist_ok=True)
        # Separate accounts' new clones without moving existing projects. Hashing keeps
        # account identifiers out of folder names; project access remains authoritative.
        if owner:
            root = os.path.join(root, "account-" + hashlib.sha256(owner.encode("utf-8")).hexdigest())
        os.makedirs(root, mode=0o700, exist_ok=True)
        dest = os.path.join(root, f"{repo.replace('/', '-')}-{secrets.token_hex(3)}")
        job = _clones[key] = {"repo": repo, "path": dest, "state": "cloning", "error": None, "owner": owner}
    threading.Thread(target=_clone, args=(job, run, register or _register, token), daemon=True, name="code-clone").start()
    return job


def _clone(job, run, register, token=None):
    repo, dest = job["repo"], job["path"]
    gh = _tool("gh")
    env = _env()
    if token:
        # the connected account's token, for this one clone: through git's environment config, so it
        # is never in the command line or written into the repo's .git/config
        basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0="http.https://github.com/.extraheader",
                   GIT_CONFIG_VALUE_0=f"Authorization: Basic {basic}")
        cmd = ["git", "clone", f"https://github.com/{repo}.git", dest]
    else:
        cmd = [gh, "repo", "clone", repo, dest] if gh else ["git", "clone", f"https://github.com/{repo}.git", dest]
    try:
        r = run(cmd, capture_output=True, text=True, timeout=900, env=env)
        ok = r.returncode == 0 and os.path.isdir(os.path.join(dest, ".git"))
        err = (r.stderr or r.stdout or "").strip().splitlines()[-1:] if not ok else []
    except (OSError, subprocess.TimeoutExpired) as e:
        ok, err = False, [str(e)]
    if not ok:
        shutil.rmtree(dest, ignore_errors=True)
        job.update(state="error", error=(err[0] if err else "git clone failed")[:300])
        return
    if gh and not token:   # a connected account's clone must not inherit the host's gh identity
        run(["git", "-C", dest, "config", "credential.https://github.com.helper", ""], capture_output=True, timeout=10)
        run(["git", "-C", dest, "config", "--add", "credential.https://github.com.helper", f"!{gh} auth git-credential"],
            capture_output=True, timeout=10)
    with _lock:
        cur = projects()
        if job.get("owner"):
            _set_access(dest, job["owner"], [])
        _save_projects(cur + [dest] if dest not in cur else cur)
    register(dest)
    with _lock:
        key = (job.get("owner"), repo.lower())
        if _clones.get(key) is job:
            _clones.pop(key, None)


def _register(path):
    """Tells running agents about a new project folder; restarts one that can't add it live
    (one that is down reads projects.json when it starts)."""
    for a in hub().agents.values():
        if getattr(a, "add_project", None) and a.add_project(path) is False:
            _restart_service()


def remove_repo(path):
    """Removes a GitHub repo's container: the project, its folder and the work in it."""
    real = os.path.realpath(path)
    if not is_container(real):
        return False
    with _lock:
        cur = [p for p in projects() if os.path.realpath(p) != real]
        if len(cur) == len(projects()):
            return False
        _save_projects(cur)
        _forget_access(real)
    h = hub()
    with h.lock:
        for s in h.sessions.values():
            if os.path.realpath(s.project) == real:
                s.closed = True
    # Restarting an agent now would end live sessions in every other project.
    for a in h.agents.values():
        if getattr(a, "remove_project", None):
            a.remove_project(real)
    shutil.rmtree(real, ignore_errors=True)
    return True


# ---------------------------------------------------------------- plugins
def _call_with_owner(fn, owner, *args):
    try:
        return fn(*args, owner=owner or "local")
    except TypeError:
        return fn(*args)


def plugins(owner=None):
    out, seen = [], set()
    for a in hub().agents.values():
        fn = getattr(a, "plugins", None)
        if not fn:
            continue
        for p in _call_with_owner(fn, owner) or []:
            key = (p.get("name"), p.get("command"))
            if key not in seen:
                seen.add(key)
                out.append(p)
    return out


def _remove_plugin(name, owner=None):
    removed = False
    for a in hub().agents.values():
        fn = getattr(a, "remove_plugin", None)
        if fn and _call_with_owner(fn, owner, name):
            removed = True
            if getattr(a, "reload_plugins", None):
                a.reload_plugins()
    return removed


# ---------------------------------------------------------------- sessions
def _list_sessions(project):
    """Every agent's sessions in a project, each tagged with its agent."""
    out, down = [], None
    for name, a in hub().agents.items():
        if a.capabilities.get("list"):
            try:
                out.extend(dict(i, agent=name) for i in a.list(project))
            except (RuntimeError, code_bridge.DaemonDown) as e:
                down = e          # one agent being down doesn't hide the others' sessions
    if down is not None and len(hub().agents) == 1:
        raise down
    # Qwen Code's daemon files a worktree session under the worktree's folder, so ask there too
    # (an ACP agent's sessions are filed under the project and are already in the list)
    seen = {i["id"] for i in out}
    for name, a in hub().agents.items():
        if isinstance(a, code_agents.QwenAdapter):
            for wt in envs().paths_for(project):
                if not code_env.confined(wt, worktrees_root()):
                    continue
                try:
                    out.extend(dict(i, agent=name) for i in a.list(wt) if i["id"] not in seen)
                except (RuntimeError, code_bridge.DaemonDown):
                    continue
    for it in out:
        if it["title"] and it["title"] != "New session":
            _titles[it["id"]] = it["title"]
    return out


def search_sessions(query, owner, limit=20):
    """Code sessions of `owner` (and only theirs, admin or not) with `query` in a user or agent message:
    see code_search. Sessions come from each agent's journal, titles from a rename if there is one."""
    from shiel.code import code_search
    journals, items = [], []
    for a in list(hub().agents.values()):
        j = getattr(a, "journal", None)
        if j is not None:
            journals.append(j)
            items.extend(j.sessions())
    items = [i for i in items if isinstance(i.get("id"), str)]
    owners = _owners_of([i["id"] for i in items])
    items = [i for i in items if owners.get(i["id"]) == owner]
    meta = _store.code_meta([i["id"] for i in items]) if _store is not None else {}
    items = [dict(i, title=(meta.get(i["id"]) or {}).get("title") or i.get("title") or "Session",
                  updated=(i.get("updated") or 0) * 1000) for i in items
             if not (meta.get(i["id"]) or {}).get("archived")]
    return code_search.search(journals, items, query, limit)


def _auto_title(sid, text, owner):
    """Gives a session that has no title yet a short one, written by the model from its first message
    (the agent files the message itself as the title). Runs off the request, once per session; a
    session already listed with a title of its own, or one a person renamed, is left alone."""
    if not titler or not _store or not text or sid in _title_tried:
        return
    if _titles.get(sid) or (_store.code_meta([sid]).get(sid) or {}).get("title"):
        return
    _title_tried.add(sid)

    def run():
        try:
            title = titler(text, owner)
            if title and _store.set_auto_code_title(sid, title) and _notifier:
                _notifier.retitle(_owner_of(sid), f"code:{sid}", title)
        except Exception:  # noqa: BLE001  (the session keeps the agent's own title)
            pass
    threading.Thread(target=run, daemon=True, name="code-title").start()


def visible_sessions(items, owner, admin):
    """The sessions an account may see: its own. Admins see every one, tagged with its owner
    (None: no owner on record yet)."""
    owners = _owners_of([i["id"] for i in items])
    items = items if admin else [i for i in items if owners.get(i["id"]) == owner]
    meta = _store.code_meta([i["id"] for i in items]) if _store is not None else {}
    out = []
    for i in items:
        m = meta.get(i["id"]) or {}
        i = dict(i, pinned=bool(m.get("pinned")), archived=m.get("archived") or 0)
        if m.get("title"):
            i["title"] = m["title"]
        out.append(dict(i, owner=owners.get(i["id"])) if admin else i)
    return out


def _session(sid, project, admin=True, owner=None):
    s = hub().get(sid)
    if s and s.alive:
        return s
    p = _project_arg(project, admin, owner)
    if not p:
        return None
    return hub().open(sid, p)


def _history(h, sid, project, admin, owner, start, epoch=None):
    """Read-only JSON snapshot of a Code session's frames (used by desktop offline sync).
    Reads an ACP disk journal directly when the session isn't already open, avoiding process wakeups."""
    s = hub().get(sid)
    if s is None:
        ag_name = _agent_of(sid)
        ag = hub().agents.get(ag_name) if ag_name else None
        journal = getattr(ag, "journal", None)
        if journal is not None:
            raw_frames = journal.frames(sid)
            if raw_frames:
                frames = []
                for idx, f in enumerate(raw_frames, 1):
                    d = dict(f)
                    if d.get("type") == "permission":
                        d["settled"] = True
                    d["n"] = idx
                    frames.append(d)
                j_epoch = "journal"
                reset = bool(epoch and epoch != j_epoch) or start > len(frames)
                if reset:
                    start = 0
                p = _project_arg(project, admin, owner) or project or ""
                state = {"id": sid, "epoch": j_epoch, "project": p, "alive": False, "busy": False,
                         "pending": [], "prefs": hub().prefs.get(sid) or dict(code_bridge.DEFAULT_PREFS),
                         "agent": ag_name, "protection": None,
                         "environment": "worktree" if _env_rec(sid) else "local"}
                return h._json(200, {"state": state, "frames": [f for f in frames if f["n"] > start],
                                     "reset": reset})
        s = _session(sid, project, admin, owner)
        if not s:
            return h._json(404, {"error": "No such Code session."})
    start, reset = stream_start(s, start, epoch)
    return h._json(200, {"state": _state(s), "frames": s.since(start), "reset": reset})


def _events(h, s, start, epoch=None):
    """Stream state and frames; replay_until marks the initial history's last frame."""
    start, reset = stream_start(s, start, epoch)
    with s.cond:
        replay_until = s.n
    h.send_response(200)
    h.send_header("Content-Type", "text/event-stream")
    h.send_header("Cache-Control", "no-cache, no-transform")
    h.send_header("X-Accel-Buffering", "no")
    for k, v in getattr(h, "SECURITY", {}).items():
        h.send_header(k, v)
    h.end_headers()
    n = start
    try:
        h.wfile.write(f": connected\n\n".encode())
        h.wfile.write(f"event: state\ndata: {json.dumps(dict(_state(s), reset=reset, replay_until=replay_until))}\n\n".encode())
        h.wfile.flush()
        while not s.closed:
            new = s.wait(n, PING_S)
            out = []
            for f in new:
                out.append(f"id: {f['n']}\ndata: {json.dumps(f, default=str)}\n\n")
                n = f["n"]
            h.wfile.write("".join(out).encode() if out else b": ping\n\n")
            h.wfile.flush()
    except (BrokenPipeError, ConnectionResetError, TimeoutError):
        pass
    finally:
        h.close_connection = True


def _state(s):
    with s.cond:
        pending = [{"requestId": k, "install": v.get("install")} for k, v in s.pending.items()]
    return {"id": s.id, "epoch": s.epoch, "project": s.project, "alive": s.alive, "busy": s.busy, "pending": pending,
            "prefs": s.prefs, "agent": s.agent, "protection": protection(s),
            "environment": "worktree" if s.cwd else "local"}


MODE_LABELS = {"manual": "Manual", "auto": "Auto", "full": "Full access"}


def _environment(h, sid, project, admin, owner):
    """The session panel's report: where the agent works, what changed there, its model, context and tokens."""
    s = hub().get(sid) or _session(sid, project, admin, owner)
    if not s:
        return h._json(404, {"error": "No such Code session."})
    rec = _env_rec(sid) if s.cwd else None
    path = rec["path"] if rec else s.project
    env, changes = code_env.report(path, s.project, rec)
    env.update(host=socket.gethostname(), sandboxed=bool((protection(s) or {}).get("on")),
               mode=MODE_LABELS.get((s.prefs or {}).get("mode")))
    try:
        a = hub().adapter(s.agent)
    except RuntimeError:
        a = None
    models = hub().models
    model = None
    if a is not None:
        if (s.prefs or {}).get("model"):
            model = s.prefs["model"]
        elif s.applied.get("model"):
            model = s.applied["model"]
        elif a.name == "claude":
            model = _claude_credentials(owner)["model"]
        else:
            model = models["unfiltered" if (s.prefs or {}).get("unfiltered") else "normal"] \
                if a.capabilities.get("models") else code_models(_cfg)["normal"]
    with s.cond:
        usage, ctx, seen = dict(s.usage), dict(s.context) if s.context else None, s.usage_seen
        frames_n = s.n

    def tail():
        with s.cond:
            return list(s.frames[-code_env.MAX_FRAMES:])
    usage["available"] = bool(seen or getattr(a, "reports_usage", False))
    context = {"used": ctx["used"], "size": ctx["size"], "pct": round(ctx["used"] * 100 / ctx["size"], 1)} if ctx \
        else {"used": None, "size": None, "pct": None}
    # where the context went, and the tools and connectors used: estimated from the session's frames (the
    # Hub's copy of its transcript, replayed from the agent's history when the session was opened)
    agent_home = a.home(owner or "local") if (a is not None and callable(getattr(a, "home", None))) else code_home()
    breakdown, tools, connectors = code_env.insights(sid, s.epoch, frames_n, tail, context["used"], context["size"],
                                                       code_env.loaded_parts(agent_home, s.project))
    scheduled = hub().schedules(sid)
    return h._json(200, {"environment": env, "changes": changes,
                         "session": {"agent": s.agent, "label": getattr(a, "label", None), "model": model,
                                     "alive": bool(s.alive), "busy": bool(s.busy)},
                         "context": context, "usage": usage,
                         "breakdown": breakdown, "tools": tools, "connectors": connectors,
                         "tasks": hub().tasks(sid), **({"schedules": scheduled} if scheduled else {})})


def _attach(h, sid, admin=True, owner=None):
    s = hub().get(sid)
    if not s or not s.alive:
        project = urllib.parse.unquote(h.headers.get("X-Code-Project") or "")
        s = _session(sid, project, admin, owner) if project else None
    if not s or not s.alive:
        return h._json(404, {"error": "Open the session before attaching files."})
    try:
        length = int(h.headers.get("Content-Length") or 0)
    except ValueError:
        length = 0
    if length > MAX_ATTACH:
        return h._json(413, {"error": f"Files for Code mode can be up to {MAX_ATTACH // 1048576} MB."})
    data = h._body(MAX_ATTACH) if length else b""
    if data is None:
        return h._json(400, {"error": "The file is empty."})
    name = os.path.basename(urllib.parse.unquote(h.headers.get("X-File-Name") or "file")).strip()[:200] or "file"
    ctype = (h.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    if not re.fullmatch(r"[a-z0-9.+-]+/[a-z0-9.+-]+", ctype):
        ctype = "application/octet-stream"
    try:
        h._json(201, hub().attach(sid, data, ctype, name))
    except RuntimeError as e:
        h._json(400, {"error": f"{_label(sid)} didn't take this file: {e}"})


# ---------------------------------------------------------------- routes
# ---------------------------------------------------------------- the diff drawer: diff, revert, commit, merge
# GET sessions/<sid>/diff and POST sessions/<sid>/revert | commit | worktree/merge (code_diff.py has the git work and
# the safety rules). Same access checks as the other session routes. The folder acted on is the session's own (its
# project, or its re-verified worktree), never a client-chosen path. The changing routes refuse while the session's
# agent is working.
def _diff_route(h, method, sid, action, project_arg, file_arg, admin, owner, body_obj):
    if (method == "GET") != (action == "diff"):
        return h._json(405, {"error": "Method not allowed."})
    if not admin:
        open_s = hub().get(sid)
        if open_s and is_self(open_s.project):
            return h._json(404, {"error": "No such Code session."})
    why = _access(sid, owner, admin, write=method != "GET") or _project_gone(sid, owner, admin)
    if why:
        return h._json(403, {"error": why})
    body = {}
    if method == "POST":
        body = body_obj()
        if body is None:
            return None
        project_arg = project_arg or body.get("project")
    project = _session_project(sid) or _project_arg(project_arg, admin, owner)
    if not project or not _project_arg(project, admin, owner):
        return h._json(404, {"error": "No such Code session."})
    raw = envs().get(sid)
    rec = _env_rec(sid)
    if raw and raw.get("kind") == "worktree" and (rec is None or not code_env.links_to(project, rec["path"])):
        return h._json(409, {"error": "This session's worktree is missing or has moved, so there is nothing to show "
                                      "or change. Its branch may still hold the work."})
    path = rec["path"] if rec else project
    if method == "POST":
        s = hub().get(sid)
        if s and s.busy:
            return h._json(409, {"error": "The agent is working in this session. Wait for it to finish, or stop it, then try again."})
    try:
        if action == "diff":
            out = code_diff.diff(path, rec.get("base_branch") if rec else None, file_arg or None)
            out["environment"] = "worktree" if rec else "local"
            return h._json(200, out)
        if action == "revert":
            return h._json(200, code_diff.revert(path, body.get("path")))
        if action == "commit":
            return h._json(200, code_diff.commit(path, body.get("message"), body.get("files")))
        if not rec:
            return h._json(400, {"error": "Only worktree sessions can be merged. This session works in the project folder itself."})
        return h._json(200, code_diff.merge(project, rec, worktrees_root(), envs().count_path(rec["path"]) - 1,
                                            body.get("cleanup") is True))
    except code_env.EnvError as e:
        return h._json(409 if action == "worktree/merge" else 400, {"error": str(e)})


def handle(h, method, path, query, email, owner, read_json):
    """Routes /api/code/*. Returns True if it handled the request."""
    if not path.startswith("/api/code/"):
        return False
    if not allowed(email, _cfg):
        h._json(403, {"error": "Code mode isn't available for this account."})
        return True
    sub = path[len("/api/code/"):]
    admin = telemetry.is_admin(email, _cfg)
    q1 = lambda k: (query.get(k) or [None])[0]  # noqa: E731

    def body_obj():
        b = read_json()
        if b is not None and not isinstance(b, dict):
            h._json(400, {"error": "Request body must be a JSON object."})
            return None
        return b
    try:
        if method == "GET" and sub == "status":
            return _status(h, admin, ceiling_for(email), agents_for(email, admin), owner) or True
        if method == "GET" and sub == "models":
            return h._json(200, {"default": code_models(_cfg)["normal"], "models": _offered(available_models(), admin),
                                 "aliases": code_models(_cfg)}) or True
        if method == "GET" and sub == "branches":
            p = _project_arg(q1("project"), admin, owner)
            if not p or not code_env.is_git_root(p):
                return h._json(400, {"error": "That folder isn't a Git project."}) or True
            return h._json(200, code_env.list_branches(p)) or True
        if method == "GET" and sub == "files":
            p = _project_arg(q1("project"), admin, owner)
            if not p:
                return h._json(400, {"error": "That folder isn't a Code project."}) or True
            try:
                limit = int(q1("limit") or 50)
            except ValueError:
                limit = 50
            return h._json(200, {"files": code_files.search(p, q1("q") or "", limit)}) or True
        if method == "GET" and sub == "sessions" and q1("project") == "all":
            hub().adapter().ping()   # raises AgentDown -> 503 when it's down
            items = list_all(visible_projects(admin, owner), _list_sessions)
            return h._json(200, {"sessions": visible_sessions(items, owner, admin)}) or True
        if method == "GET" and sub == "sessions":
            p = _project_arg(q1("project"), admin, owner)
            if not p:
                return h._json(400, {"error": "That folder isn't a Code project."}) or True
            return h._json(200, {"sessions": visible_sessions(_list_sessions(p), owner, admin)}) or True
        if method == "POST" and sub == "sessions":
            body = body_obj()
            if body is None:
                return True
            p = _project_arg(body.get("project"), admin, owner)
            if not p:
                return h._json(400, {"error": "That folder isn't a Code project."}) or True
            mine = agents_for(email, admin)
            agent = body.get("agent")
            if agent is None and mine:
                agent = mine[0]
            if not isinstance(agent, str) or agent not in mine:
                return h._json(400, {"error": "That coding agent isn't available for your account."}) or True
            kind = body.get("environment", "local")
            if kind is None:
                kind = "local"
            if kind not in ("local", "worktree"):
                return h._json(400, {"error": "Choose Local or Worktree for where the session works."}) or True
            branch = body.get("branch")
            if branch is not None and not isinstance(branch, str):
                return h._json(400, {"error": "Use a branch name like shiel/fix-login."}) or True
            base = body.get("base")        # the branch the session starts from (Local: checked out; Worktree: branched off)
            if base is not None and not isinstance(base, str):
                return h._json(400, {"error": "Choose a branch from the list."}) or True
            base = (base or "").strip() or None
            wt = None
            try:
                if kind == "worktree":
                    wt = code_env.create_worktree(p, worktrees_root(), (branch or "").strip() or None, base)
                elif base:
                    code_env.switch_branch(p, base)
            except code_env.EnvError as e:
                return h._json(400, {"error": str(e)}) or True
            session_prefs, prefs_err = _validate_prefs_patch(body.get("prefs"))
            if prefs_err:
                return h._json(400, {"error": prefs_err}) or True
            if _sandbox_off_refused(h, session_prefs):
                return True
            try:
                s = hub().open_new(p, session_prefs, ceiling_for(email), agent, owner=owner,
                                   cwd=wt["path"] if wt else None)
            except BaseException:
                if wt:
                    code_env.remove_fresh_worktree(p, wt, worktrees_root())
                raise
            if wt:
                envs().put(s.id, dict(wt, kind="worktree", project=p))
            _claim(s.id, owner, s.project, s.agent)
            return h._json(200, {"id": s.id, "project": s.project, "prefs": s.prefs, "agent": s.agent,
                                 "environment": "worktree" if wt else "local",
                                 "path": wt["path"] if wt else s.project,
                                 "branch": wt["branch"] if wt else None}) or True
        m = re.fullmatch(r"sessions/([\w-]{8,80})", sub)
        if m and method == "DELETE":
            p = _project_arg(q1("project"), admin, owner)
            if not p:
                return h._json(400, {"error": "That folder isn't a Code project."}) or True
            why = _access(m.group(1), owner, admin, write=True) or _project_gone(m.group(1), owner, admin)
            if why:
                return h._json(403, {"error": why}) or True
            ok = hub().delete(m.group(1), p)
            if ok and _store:
                _store.forget_code_session(m.group(1))
            if ok:
                envs().forget(m.group(1))     # the worktree folder and its branch stay (see "environments" above)
            return (h._json(200, {"ok": True}) if ok else
                    h._json(409, {"error": f"{_label(m.group(1))} couldn't delete this session. Stop it first, then try again."})) or True
        m = re.fullmatch(r"sessions/([\w-]{8,80})/meta", sub)
        if m and method == "PUT":
            body = body_obj()
            if body is None or _store is None:
                return True
            why = _access(m.group(1), owner, admin, write=True) or _project_gone(m.group(1), owner, admin)
            if why:
                return h._json(403, {"error": why}) or True
            for k, t in (("pinned", bool), ("archived", (int, float, bool)), ("title", str)):
                if k in body and (not isinstance(body[k], t) or (k == "archived" and isinstance(body[k], bool) and body[k])):
                    return h._json(400, {"error": f"Bad value for {k}."}) or True
            at = body.get("archived")
            return h._json(200, _store.set_code_meta(m.group(1), pinned=body.get("pinned"), title=body.get("title"),
                                                     archived=None if at is None else (at or 0))) or True
        m = re.fullmatch(r"sessions/([\w-]{8,80})/(diff|revert|commit|worktree/merge)", sub)
        if m:
            return _diff_route(h, method, m.group(1), m.group(2), q1("project"), q1("file"), admin, owner, body_obj) or True
        m = re.fullmatch(r"sessions/([\w-]{8,80})/(events|history|prompt|cancel|answer|state|settings|prefs|attachments|owner|environment|rewind|fork)", sub)
        if m:
            sid, action = m.groups()
            if not admin:
                open_s = hub().get(sid)
                if open_s and is_self(open_s.project):
                    return h._json(404, {"error": "No such Code session."}) or True
            if method == "POST" and action == "owner":
                return _assign(h, sid, admin, body_obj) or True
            why = _access(sid, owner, admin, write=method != "GET") or _project_gone(sid, owner, admin)
            if why:
                return h._json(403, {"error": why}) or True
            if method == "POST" and action == "attachments":
                return _attach(h, sid, admin, owner) or True
            if method == "GET" and action == "events":
                s = _session(sid, q1("project"), admin, owner)
                if not s:
                    return h._json(404, {"error": "No such Code session."}) or True
                try:
                    start = max(0, int(q1("from") or 0))
                except ValueError:
                    start = 0
                return _events(h, s, start, q1("epoch")) or True
            if method == "GET" and action == "history":
                try:
                    start = max(0, int(q1("from") or 0))
                except ValueError:
                    start = 0
                return _history(h, sid, q1("project"), admin, owner, start, q1("epoch")) or True
            if method == "GET" and action == "environment":
                return _environment(h, sid, q1("project"), admin, owner) or True
            if method == "GET" and action == "state":
                s = hub().get(sid)
                return (h._json(200, _state(s)) if s else h._json(404, {"error": "Not open."})) or True
            if method == "GET" and action == "rewind":
                if not _session(sid, q1("project"), admin, owner):
                    return h._json(404, {"error": "No such Code session."}) or True
                return h._json(200, {"points": hub().rewind_points(sid)}) or True
            if method == "POST" and action in ("rewind", "fork"):
                body = body_obj()
                if body is None:
                    return True
                src = _session(sid, body.get("project"), admin, owner)
                if not src:
                    return h._json(404, {"error": "No such Code session."}) or True
                if action == "rewind":
                    pid = body.get("prompt")
                    if not isinstance(pid, str) or not pid or len(pid) > 200:
                        return h._json(400, {"error": "Choose the message to rewind to."}) or True
                    return h._json(200, hub().rewind(sid, pid, body.get("files") is not False)) or True
                return _fork(h, hub(), src, body, owner) or True
            if method == "POST":
                body = body_obj()
                if body is None:
                    return True
                if action == "prompt":
                    text = str(body.get("text") or "").strip()
                    files = body.get("attachments") or []
                    if not isinstance(files, list) or len(files) > 20 or not all(isinstance(f, str) for f in files):
                        return h._json(400, {"error": "Attach up to 20 files."}) or True
                    if not text and not files:
                        return h._json(400, {"error": "Write a message first."}) or True
                    if _worktree_gone(sid):
                        return h._json(409, {"error": "This session's worktree was removed. Start a new session to keep working."}) or True
                    if not _session(sid, body.get("project"), admin, owner):
                        return h._json(404, {"error": "No such Code session."}) or True
                    if body.get("prefs"):
                        p_patch, p_err = _validate_prefs_patch(body["prefs"])
                        if p_err:
                            return h._json(400, {"error": p_err}) or True
                        if _sandbox_off_refused(h, p_patch):
                            return True
                        hub().set_prefs(sid, p_patch)
                    focus = compaction.code_command(text) if text else None
                    if focus is not None:
                        if files:
                            return h._json(400, {"error": "Send /compact without attachments."}) or True
                        return h._json(200, hub().compact(
                            sid, focus, display_text=text,
                            on_new=lambda src, _s: _compact_new_session(owner, src, _s))) or True
                    exp = _slash_fn(owner, email or "", text) if (text.startswith("/") and _slash_fn) else None
                    _auto_title(sid, text, owner)
                    if exp:
                        expanded = text + "\n\n<!-- shiel:slash -->\n" + exp["content"]
                        return h._json(200, hub().prompt(sid, expanded[:100000], files, display_text=text)) or True
                    return h._json(200, hub().prompt(sid, text[:100000], files)) or True
                if action in ("settings", "prefs"):
                    patch, err = _validate_prefs_patch(body)
                    if err:
                        return h._json(400, {"error": err}) or True
                    if _sandbox_off_refused(h, patch):
                        return True
                    if patch.get("project"):
                        _session(sid, patch["project"], admin, owner)
                    prefs = hub().set_prefs(sid, patch)
                    if hub().get(sid) is None and ("model" in patch or "unfiltered" in patch):
                        a = hub().adapter_for(sid)
                        if a.capabilities.get("models"):
                            m_val = (code_models(_cfg)["unfiltered"] if prefs.get("unfiltered")
                                     else (prefs.get("model") or code_models(_cfg)["normal"]))
                            try:
                                a.set_model(sid, m_val)
                            except (code_bridge.DaemonDown, RuntimeError):
                                pass
                    return h._json(200, {"prefs": prefs}) or True
                if action == "cancel":
                    if body.get("task"):     # one background task's Stop button
                        return h._json(200, {"ok": hub().stop_task(sid, str(body["task"])[:200])}) or True
                    if body.get("agent"):    # one subagent's Stop button: its tool call id
                        return h._json(200, {"ok": hub().cancel_agent(sid, str(body["agent"])[:200])}) or True
                    return h._json(200, {"ok": hub().cancel(sid)}) or True
                if action == "answer":
                    try:
                        ok = hub().answer(sid, str(body.get("requestId") or ""), bool(body.get("allow")), email or "local",
                                          body.get("answers"), body.get("reply"),
                                          body.get("scope") if body.get("scope") in ("once", "session") else None)
                    except ValueError as e:
                        return h._json(400, {"error": str(e)}) or True
                    return (h._json(200, {"ok": True}) if ok else
                            h._json(409, {"error": "This request was already answered or has ended."})) or True
        if method == "GET" and sub == "plugins":
            return h._json(200, {"plugins": plugins(owner), "installs": _store.list_installs(owner, 50) if _store else []}) or True
        m = re.fullmatch(r"plugins/([\w.@/-]{1,200})", sub)
        if m and method == "DELETE":
            if not _remove_plugin(m.group(1), owner):
                return h._json(404, {"error": "No such plugin."}) or True
            return h._json(200, {"ok": True}) or True
        if method == "POST" and sub == "repos":
            body = body_obj()
            if body is None:
                return True
            repo = code_policy.parse_repo(body.get("repo"))
            if not repo:
                return h._json(400, {"error": "Enter a GitHub repository like owner/name, or its github.com link."}) or True
            try:
                job = add_repo(repo, owner=owner, token=_github_token(owner) if _github_token else None)
            except ValueError as e:
                return h._json(409, {"error": str(e)}) or True
            return h._json(202, {"repo": job["repo"], "state": job["state"]}) or True
        if method == "DELETE" and sub == "repos":
            path = q1("path") or ""
            real = os.path.realpath(path) if path else ""
            if not (real and is_container(real) and any(os.path.realpath(p) == real for p in projects())
                    and can_see(real, owner, admin)):
                return h._json(404, {"error": "That isn't a GitHub repo added to Code mode."}) or True
            if not can_manage(real, owner, admin):
                return h._json(403, {"error": "Only its owner or an admin can remove this repo."}) or True
            if not remove_repo(path):
                return h._json(404, {"error": "That isn't a GitHub repo added to Code mode."}) or True
            return h._json(200, {"ok": True}) or True
        if method == "PUT" and sub == "self":
            if not admin:
                return h._json(403, {"error": "Only admins can work in Shiel's own folder."}) or True
            body = body_obj()
            if body is None:
                return True
            return h._json(200, {"on": set_self(bool(body.get("on"))), "path": self_dir()}) or True
        if method == "PUT" and sub == "projects":
            body = body_obj()
            if body is None:
                return True
            return _put_projects(h, body.get("projects"), owner, admin) or True
        if method == "PUT" and sub == "projects/access":
            body = body_obj()
            if body is None:
                return True
            return _put_access(h, body, owner, admin) or True
        if method == "PUT" and sub == "projects/name":
            body = body_obj()
            if body is None:
                return True
            return _put_name(h, body, owner, admin) or True
        return h._json(404, {"error": "Not found."}) or True
    except code_bridge.DaemonDown:
        return h._json(503, {"error": "Code mode isn't running right now. It may still be starting; try again in a moment."}) or True
    except code_acp.AgentBusy as e:
        return h._json(429, {"error": str(e)}) or True
    except RuntimeError as e:
        m = re.match(r"sessions/([\w-]{8,80})", sub)
        return h._json(502, {"error": f"{_label(m.group(1) if m else None)} refused: {e}"}) or True


def _compact_new_session(owner, src, _summary):
    new = hub().open_new(src.project, src.prefs, _session_ceiling(src.id), src.agent, owner=owner, cwd=src.cwd)
    if src.cwd:
        rec = _env_rec(src.id)
        if rec:
            envs().put(new.id, rec)
    _claim(new.id, owner, src.project, src.agent)
    if _store:
        title = (_store.code_meta([src.id]).get(src.id) or {}).get("title") or _titles.get(src.id)
        if title:
            _store.set_auto_code_title(new.id, title)
    return new


def _fork(h, hb, src, body, owner):
    """A new session with the conversation of src up to the turn body["at"]. It is its creator's, runs on the
    same agent, and shares src's folder (a worktree session's fork works in the same worktree)."""
    at = body.get("at")
    if not isinstance(at, str) or not at or len(at) > 200:
        return h._json(400, {"error": "Choose the reply to fork from."})
    new = hb.fork(src.id, src.project, at)
    _claim(new, owner, src.project, src.agent)
    rec = _env_rec(src.id)
    if rec:
        envs().put(new, rec)
    s = hb.open(new, src.project)
    return h._json(200, {"id": s.id, "project": s.project, "prefs": s.prefs, "agent": s.agent,
                         "environment": "worktree" if rec else "local",
                         "path": rec["path"] if rec else s.project, "branch": rec.get("branch") if rec else None})


def _assign(h, sid, admin, body_obj):
    """An admin gives a session with no owner on record to a Code user ({"owner": email})."""
    if not admin:
        return h._json(403, {"error": "Only admins can assign Code sessions."})
    body = body_obj()
    if body is None:
        return None
    who = str(body.get("owner") or "").strip().lower()
    if not who or not allowed(_email(who), _cfg):
        return h._json(400, {"error": "Assign it to someone who can use Code mode."})
    if _claim(sid, who) != who:
        return h._json(409, {"error": "This Code session already belongs to someone."})
    return h._json(200, {"id": sid, "owner": who})


def _project_gone(sid, owner, admin):
    """Why an account can't use a session because of its project (unshared since), else None."""
    if admin:
        return None
    p = _session_project(sid)
    if p and not can_see(p, owner, admin):
        return "This session's project isn't shared with you."
    return None


def _status(h, admin=True, max_mode="full", mine=None, owner=None):
    mine = list(hub().agents) if mine is None else mine
    up, version = (hub().adapter(mine[0]) if mine else hub().adapter()).health()
    recs = _records()
    names = project_names()
    projs = []
    for p in visible_projects(admin, owner):
        a = project_access(p, recs)
        projs.append(dict({"path": p, "name": os.path.basename(p.rstrip("/")) or p, "container": is_container(p),
                           "self": is_self(p), "git": code_env.is_git_root(p), "owner": a["owner"], "shared": a["shared"], "legacy": a["legacy"],
                           "who": "Admins" if is_self(p) else access_label(a, owner),
                           "manage": not is_self(p) and can_manage(p, owner, admin, recs),
                           "label": names.get(os.path.realpath(p)),
                           "rename": can_manage(p, owner, admin, recs)}, **repo_info(p)))
    people = sorted({u.strip().lower() for u in _cfg.get("code_users") or [] if isinstance(u, str)} - {owner, "*"})
    box = sandbox_box()
    acp = [n for n, a in hub().agents.items() if getattr(a, "protection", None)]
    h._json(200, {"up": up, "version": version, "agent": mine[0] if mine else None,
                  "agents": [{"name": n, "label": a.label, "description": getattr(a, "description", ""),
                              "capabilities": a.capabilities, "protected": n in acp and box.active,
                              # support tier (L0.8): Shiel Code and Claude Code are supported, the rest experimental
                              "support": "supported" if n in SUPPORTED_AGENTS else "experimental",
                              **_agent_models(n, admin),
                              "commands": a.slash_commands(owner) if hasattr(a, "slash_commands") else None}
                             for n, a in hub().agents.items() if n in mine],
                  "projects": projs, "people": people if any(x["manage"] for x in projs) or admin else [],
                  "me": owner,
                  "host": socket.gethostname(),
                  "cloning": [{k: v for k, v in j.items() if k != "owner"} for j in _clones.values()
                              if admin or j.get("owner") in (None, owner)],
                  "sandbox": (dict(box.describe(), agents=acp, daemon_covered=False) if admin
                              else _public_sandbox(box)),
                  "admin": admin, "self_dir": self_dir() if admin else None, "max_mode": max_mode})


def _public_sandbox(box):
    """What every Code user sees of the sandbox: on or off and why, without paths or settings."""
    d = box.describe()
    out = {"on": bool(d["on"]), "label": d["label"], "detail": d["detail"]}
    if not d["on"] and d["mode"] == "on" and not d.get("backend"):
        out["label"] = "No sandbox on this computer"
    return out


def _put_access(h, body, owner, admin):
    """Shares a project: {"path", "shared": "private" | "everyone" | [emails], "owner": email (admins)}."""
    p = _project_arg(body.get("path"), admin, owner)
    if not p or is_self(p):
        return h._json(404, {"error": "That isn't a Code project you can see."})
    if not can_manage(p, owner, admin):
        return h._json(403, {"error": "Only the project's owner or an admin can share it."})
    a = project_access(p)
    who = a["owner"]
    if body.get("owner") is not None:
        if not admin:
            return h._json(403, {"error": "Only admins can give a project to someone else."})
        who = str(body.get("owner") or "").strip().lower()
        if not who or not allowed(_email(who), _cfg):
            return h._json(400, {"error": "Give it to someone who can use Code mode."})
    sh = body.get("shared", a["shared"])
    if sh == "private":
        sh = []
    elif sh == "everyone":
        sh = [EVERYONE]
    if not isinstance(sh, list) or len(sh) > 200 or not all(isinstance(x, str) for x in sh):
        return h._json(400, {"error": "Share with everyone, nobody, or a list of people."})
    sh = [x.strip().lower() for x in sh if x.strip()]
    bad = [x for x in sh if x != EVERYONE and not allowed(x, _cfg)]
    if bad:
        return h._json(400, {"error": f"{bad[0]} can't use Code mode, so the project can't be shared with them."})
    if who is None and EVERYONE not in sh:
        who = owner          # an admin narrowing a project from before owners takes it on
    _set_access(p, who, [x for x in sh if x != who])
    a = project_access(p)
    return h._json(200, {"path": p, "owner": a["owner"], "shared": a["shared"], "who": access_label(a, owner)})


def _put_name(h, body, owner, admin):
    """Renames how a project is shown: {"path", "name": "" to use its own name again}."""
    p = _project_arg(body.get("path"), admin, owner)
    if not p:
        return h._json(404, {"error": "That isn't a Code project you can see."})
    if not can_manage(p, owner, admin):
        return h._json(403, {"error": "Only the project's owner or an admin can rename it."})
    name = body.get("name")
    name = " ".join(name.split()) if isinstance(name, str) else None
    if name is None or len(name) > NAME_MAX:
        return h._json(400, {"error": f"Use a name of {NAME_MAX} characters or fewer."})
    _set_name(p, name)
    return h._json(200, {"path": p, "label": name or None})


def _put_projects(h, paths, owner=None, admin=True):
    """Saves the folder projects an account sees: new ones become its own (private), removed ones must
    be its own (or it's an admin); projects it can't see, GitHub repos and Shiel's folder stay."""
    if not isinstance(paths, list) or len(paths) > 20:
        return h._json(400, {"error": "Add at most 20 projects."})
    special = lambda p: is_container(p) or is_self(p)  # noqa: E731
    clean = []
    for p in paths:
        if isinstance(p, str) and special(p):
            continue       # GitHub repos and the web UI's own folder are added and removed on their own
        err = code_policy.check_project(p, _home)
        if err:
            return h._json(400, {"error": f"{p}: {err}"})
        real = os.path.realpath(os.path.expanduser(p))
        if real not in clean:
            clean.append(real)
    cur = projects()
    recs = _records()
    real_cur = [os.path.realpath(p) for p in cur]
    seen = [os.path.realpath(p) for p in cur if not special(p) and can_see(p, owner, admin, recs)]
    removed = [p for p in seen if p not in clean]
    added = [p for p in clean if p not in real_cur]
    keep = [r for r, p in zip(real_cur, cur) if r not in removed and not special(p)]
    final = list(dict.fromkeys(keep + added))
    for a in final:   # Qwen Code won't start with one project inside another
        for b in final:
            if a != b and os.path.commonpath([a, b]) == a:
                return h._json(400, {"error": f"{b} is inside {a}. Projects can't be inside each other."})
    final += [r for r, p in zip(real_cur, cur) if special(p) and os.path.isdir(p)]
    for p in removed:
        if not can_manage(p, owner, admin, recs):
            return h._json(403, {"error": f"{os.path.basename(p)} is shared with you; only its owner or an admin "
                                          "can remove it."})
    _save_projects(final)
    for p in added:
        _set_access(p, owner if owner is not None else None, [] if owner is not None else [EVERYONE])
    for p in removed:
        _forget_access(p)
    _restart_service()
    h._json(200, {"projects": [p for p in final if not special(p) and can_see(p, owner, admin)]})
