"""Admin dashboard routes (/admin and /api/admin/...), open only to telemetry.is_admin accounts.
Everyone else gets 404, so other accounts don't learn the dashboard exists.

  GET /api/admin/overview?days=N     headline figures, what's running now, service health
  GET /api/admin/usage?days=N[&owner=]  tokens over time (by source), by account, source and model
  GET /api/admin/users?days=N        every account: sessions, requests, replies, images, tokens
  GET /api/admin/sessions[?owner=&active=1]   sign-in sessions with device, address, last seen
  GET /api/admin/activity[?owner=&kind=&before=ID&limit=N]   the activity log, newest first
  GET /api/admin/telemetry?days=N    requests over time, per-route counts, errors and timing
  GET /api/admin/system?window=S     this computer: CPU, GPU, memory, network, disks, and S s of history
  GET /api/admin/export?table=usage|activity|sessions|requests&days=N   CSV download
  GET /api/admin/accounts            accounts, roles & wildcard policies (Cloudflare Access / config mode)
  POST /api/admin/accounts           pre-assign roles to an email address
  PUT /api/admin/accounts/:email     update an account's roles (is_admin, can_code, can_api)
  DELETE /api/admin/accounts/:email  clear an account's configured roles & revoke its API key
  POST /api/admin/accounts/:email/revoke-api-key   revoke an account's personal API key
  PUT /api/admin/policy              update wildcard Code/API access policies
  GET|POST /api/admin/providers, GET /api/admin/providers/:id/models, POST|DELETE /api/admin/providers/:id
                                     API keys for OpenAI, Anthropic, Google, OpenRouter or any OpenAI-compatible
                                     service (shiel/runtime/providers.py has the shapes; keys are never returned)
"""
import csv
import io
import json
import os
import re
import shutil
import time
import urllib.parse
import urllib.request

from shiel.accounts import api_keys
from shiel.accounts import auth
from shiel.ops import sysstats
from shiel.ops import telemetry
from shiel.runtime import providers

# Requests that change something become activity entries: (method, route pattern, kind).
# Replies, uploads and queued images are recorded where they happen, with more detail.
ACTIONS = [
    ("POST", r"/api/jobs/:id/cancel", "chat.stop"),
    ("POST", r"/api/jobs/:id/steer", "chat.steer"),
    ("DELETE", r"/api/chats/:id", "chat.delete"),
    ("DELETE", r"/api/chats", "chat.delete_all"),
    ("GET", r"/api/export", "data.export"),
    ("PUT", r"/api/settings", "settings.update"),
    ("POST", r"/api/profiles/:id/memories", "memory.add"),
    ("DELETE", r"/api/profiles/:id/memories(/:id)?", "memory.delete"),
    ("DELETE", r"/api/profiles/:id", "profile.delete"),
    ("POST", r"/api/image/jobs/:id/cancel", "image.cancel"),
    ("POST", r"/api/image/queue/clear", "image.queue_clear"),
    ("POST", r"/api/image/loras", "image.lora_add"),
    ("DELETE", r"/api/image/loras/:name", "image.lora_delete"),
    ("DELETE", r"/api/image/gallery/:id", "image.delete"),
    ("POST", r"/api/image/civitai-key", "settings.civitai_key"),
    ("DELETE", r"/api/image/civitai-key", "settings.civitai_key"),
    ("POST", r"/api/code/sessions", "code.session_new"),
    ("DELETE", r"/api/code/sessions/:id", "code.session_delete"),
    ("POST", r"/api/code/sessions/:id/prompt", "code.prompt"),
    ("POST", r"/api/code/sessions/:id/answer", "code.approval"),
    ("POST", r"/api/code/sessions/:id/cancel", "code.stop"),
    ("POST", r"/api/code/repos", "code.repo_clone"),
    ("DELETE", r"/api/code/repos", "code.repo_remove"),
    ("DELETE", r"/api/code/plugins/:name", "code.plugin_remove"),
    ("PUT", r"/api/code/projects", "code.projects"),
    ("PUT", r"/api/code/projects/name", "code.project_rename"),
]
_ACTIONS = [(m, re.compile("^" + p + "$"), k) for m, p, k in ACTIONS]


def action_kind(method, route):
    for m, pat, kind in _ACTIONS:
        if m == method and pat.match(route):
            return kind
    return None


def area_of(path):
    """Which part of the app a request belongs to, for "where are they now"."""
    for prefix, area in (("/api/code/", "Code"), ("/api/image/", "Image"), ("/api/jobs", "Chat"),
                         ("/api/chats", "Chat"), ("/api/settings", "Settings"), ("/api/profiles", "Settings"),
                         ("/api/admin/", "Admin")):
        if path.startswith(prefix):
            return area
    return None


def _ping(url, headers=None, timeout=2):
    t0 = time.time()
    try:
        req = urllib.request.Request(url, headers=headers or {})
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open(req, timeout=timeout) as r:
            body = r.read(200000)
            return {"ok": True, "ms": round((time.time() - t0) * 1000), "status": r.status, "body": body}
    except Exception as e:  # noqa: BLE001  (any failure means "down")
        status = getattr(e, "code", None)
        return {"ok": False, "ms": round((time.time() - t0) * 1000), "status": status,
                "error": type(e).__name__}


def services(cfg, api_key, codemode, imagegen):
    """Health of the pieces the app runs on."""
    auth = {"Authorization": f"Bearer {api_key}"}
    up = cfg["upstream"].rstrip("/")
    out = []
    h = _ping(up + "/health", auth)
    model = {"name": "Model server", "detail": "llama-server", "ok": h["ok"], "ms": h["ms"]}
    s = _ping(up + "/slots", auth)
    if s["ok"]:
        try:
            slots = json.loads(s["body"])
            model["slots"] = len(slots)
            model["busy"] = sum(1 for x in slots if x.get("is_processing"))
            model["detail"] = f"{model['busy']} of {len(slots)} slots busy"
            model["ctx"] = slots[0].get("n_ctx") if slots else None
        except (ValueError, AttributeError, TypeError):
            pass
    out.append(model)
    if cfg.get("api_models_from"):
        p = _ping(cfg["api_models_from"].rstrip("/") + "/v1/models", auth)
        out.append({"name": "API proxy", "detail": "coding agents and public API", "ok": p["ok"], "ms": p["ms"]})
    c = _ping(imagegen.CFG["comfy"].rstrip("/") + "/system_stats")
    img = {"name": "Image engine", "detail": "ComfyUI", "ok": c["ok"], "ms": c["ms"]}
    if c["ok"]:
        try:
            dev = (json.loads(c["body"]).get("devices") or [{}])[0]
            if dev.get("vram_total"):
                img["detail"] = f"ComfyUI · {dev['vram_free'] / 2**30:.0f} of {dev['vram_total'] / 2**30:.0f} GB free"
        except (ValueError, AttributeError, TypeError, IndexError):
            pass
    out.append(img)
    try:
        st, _ = codemode.hub().daemon.call("GET", "/health", timeout=2)
        code_ok = st == 200
    except Exception:  # noqa: BLE001
        code_ok = False
    out.append({"name": "Qwen Code", "detail": "qwen serve", "ok": code_ok})
    return out


def disk(data_dir, imagegen):
    total, used, free = shutil.disk_usage(data_dir)
    size = 0
    for root, _dirs, files in os.walk(data_dir):
        for f in files:
            try:
                size += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return {"free_gb": round(free / 2**30, 1), "total_gb": round(total / 2**30, 1),
            "data_mb": round(size / 2**20, 1), "image_free_gb": round(imagegen.free_gb(), 1)}


def live_work(jobs, jobs_lock, imagegen, codemode):
    """Replies being written, images queued or rendering, Code sessions open."""
    with jobs_lock:
        replies = [{"id": j.id, "owner": j.account, "chat": j.chat_id, "started": j.created,
                    "tokens": j.tokens[2], "tools": len(j.tools_used)} for j in jobs.values() if not j.done]
    svc = imagegen.SERVICE
    with svc.cond:
        images = [{"id": j.id, "owner": j.owner, "status": j.status, "source": j.source, "created": j.created,
                   "step": j.step, "steps": j.params.get("steps")} for j in svc.jobs if j.status in ("queued", "running")]
    code = []
    try:
        h = codemode.hub()
        with h.lock:
            sessions = list(h.sessions.values())
        for s in sessions:
            if getattr(s, "alive", False) and not getattr(s, "closed", False):
                code.append({"id": s.id, "owner": codemode._owners.get(s.id), "busy": bool(s.busy),
                             "project": os.path.basename(str(s.project or "")), "pending": len(s.pending)})
    except Exception:  # noqa: BLE001  (Code mode is optional)
        pass
    return {"replies": replies, "images": images, "code": code}


def _days(q, default=30, most=365):
    try:
        return max(1, min(most, int((q.get("days") or [default])[0])))
    except ValueError:
        return default


def _tz(q):
    """The browser's UTC offset in seconds (so days start at the viewer's midnight)."""
    try:
        return max(-14 * 3600, min(14 * 3600, int((q.get("tz") or ["0"])[0])))
    except ValueError:
        return 0


def _q1(q, k):
    v = (q.get(k) or [None])[0]
    return v.strip().lower() if isinstance(v, str) and v.strip() else None


def _is_wildcard(val):
    if isinstance(val, str):
        return val.strip() == "*"
    if isinstance(val, list):
        return any(isinstance(x, str) and x.strip() == "*" for x in val)
    return False


def _email_list(val):
    if not isinstance(val, list):
        return []
    out, seen = [], set()
    for x in val:
        if not isinstance(x, str):
            continue
        s = x.strip().lower()
        if s and s != "*" and s not in seen:
            seen.add(s)
            out.append(s)
    return out


def _store_emails(app_store):
    if not app_store:
        return set()
    try:
        with app_store.lock:
            rows = app_store.db.execute(
                "SELECT DISTINCT owner FROM settings UNION SELECT DISTINCT owner FROM chats"
            ).fetchall()
        return {e for (e,) in rows if isinstance(e, str) and auth.normalize_email(e)}
    except Exception:  # noqa: BLE001
        return set()


def _persist_cfg(ctx, updates):
    save = ctx.get("save_config")
    if callable(save):
        save(updates)
    else:
        ctx["cfg"].update(updates)
        cm = ctx.get("codemode")
        if cm and hasattr(cm, "sync_config"):
            cm.sync_config(updates)


def _accounts_snapshot(ctx, actor_email, now):
    cfg = ctx["cfg"]
    mode = auth.auth_mode(cfg)
    self_email = auth.normalize_email(actor_email) if actor_email else None
    code_all = _is_wildcard(cfg.get("code_users"))
    api_all = _is_wildcard(cfg.get("api_users"))
    if mode == "local":
        return {"auth_mode": mode, "self_email": None, "policy": {"code_all": True, "api_all": True}, "users": []}

    admins = set(_email_list(cfg.get("admins")))
    code_set = set(_email_list(cfg.get("code_users")))
    api_set = set(_email_list(cfg.get("api_users")))
    viewers = set(_email_list(cfg.get("api_key_viewers")))
    key_file = ctx.get("api_keys")
    key_map = key_file.accounts() if key_file else {}
    tele_rows = {r["owner"].strip().lower(): r for r in ctx["tele"].users(0, now)
                 if isinstance(r.get("owner"), str) and r["owner"].strip().lower() != "local"}
    store_set = _store_emails(ctx.get("store"))

    all_emails = admins | code_set | api_set | viewers | set(key_map.keys()) | set(tele_rows.keys()) | store_set
    if self_email:
        all_emails.add(self_email)

    users = []
    for e in all_emails:
        if not e or e == "local":
            continue
        tr = tele_rows.get(e) or {}
        configured = (e in admins) or (e in code_set) or (e in api_set) or (e in viewers)
        users.append({
            "email": e,
            "is_admin": e in admins,
            "can_code": code_all or (e in code_set),
            "can_api": api_all or (e in api_set),
            "code_explicit": e in code_set,
            "api_explicit": e in api_set,
            "shared_api_key": e in viewers,
            "has_api_key": e in key_map,
            "api_key_created": key_map.get(e),
            "online": bool(tr.get("online")),
            "last_seen": tr.get("last_seen"),
            "first_seen": tr.get("first_seen"),
            "sessions": int(tr.get("sessions") or 0),
            "configured": configured,
        })
    users.sort(key=lambda u: (not u["is_admin"], -(u["last_seen"] or 0), u["email"]))
    return {
        "auth_mode": mode,
        "self_email": self_email,
        "policy": {"code_all": code_all, "api_all": api_all},
        "users": users,
    }


def _apply_account_roles(ctx, actor_email, target_email, patch, *, require_role_if_new=False):
    cfg = ctx["cfg"]
    target = auth.normalize_email(target_email)
    if not target:
        raise ValueError("Enter a valid email address.")
    actor = auth.normalize_email(actor_email) if actor_email else None
    code_all = _is_wildcard(cfg.get("code_users"))
    api_all = _is_wildcard(cfg.get("api_users"))

    if "can_code" in patch and code_all:
        if not require_role_if_new:
            raise ValueError("Code access is enabled for everyone. Switch to selected accounts under Access policy first.")
    if "can_api" in patch and api_all:
        if not require_role_if_new:
            raise ValueError("API access is enabled for everyone. Switch to selected accounts under Access policy first.")

    admins = _email_list(cfg.get("admins"))
    code_list = _email_list(cfg.get("code_users"))
    api_list = _email_list(cfg.get("api_users"))

    if require_role_if_new:
        snap = _accounts_snapshot(ctx, actor_email, time.time())
        known = {u["email"] for u in snap["users"]}
        wants_any = bool(patch.get("is_admin")) or (bool(patch.get("can_code")) and not code_all) or (bool(patch.get("can_api")) and not api_all)
        if target not in known and not wants_any:
            raise ValueError("Select at least one role to assign.")

    updates = {}
    changes = {}

    if "is_admin" in patch:
        want_admin = bool(patch["is_admin"])
        was_admin = target in admins
        if actor and actor == target and was_admin and not want_admin:
            raise ValueError("You can't remove your own admin access.")
        if was_admin and not want_admin and len(admins) <= 1:
            raise ValueError("Keep at least one admin account.")
        new_admins = [a for a in admins if a != target]
        if want_admin:
            new_admins.append(target)
        updates["admins"] = sorted(new_admins)
        changes["is_admin"] = want_admin

    if "can_code" in patch and not code_all:
        want_code = bool(patch["can_code"])
        new_code = [u for u in code_list if u != target]
        if want_code:
            new_code.append(target)
        updates["code_users"] = sorted(new_code)
        changes["can_code"] = want_code

    revoke_key = False
    if "can_api" in patch and not api_all:
        want_api = bool(patch["can_api"])
        new_api = [u for u in api_list if u != target]
        if want_api:
            new_api.append(target)
        else:
            revoke_key = True
        updates["api_users"] = sorted(new_api)
        changes["can_api"] = want_api

    if updates:
        _persist_cfg(ctx, updates)
    if revoke_key and ctx.get("api_keys"):
        ctx["api_keys"].revoke(target)
    if changes:
        ctx["tele"].activity(actor or actor_email, "admin.user_update", {"target": target, "changes": changes})
    snap = _accounts_snapshot(ctx, actor_email, time.time())
    return next((u for u in snap["users"] if u["email"] == target), {"email": target, **changes})


def _handle_providers(h, method, sub, email, ctx):
    """/api/admin/providers*: connect, list, edit and remove model providers. Returns True if matched."""
    m = re.match(r"^providers(?:/([a-z0-9][a-z0-9-]*)(/models)?)?$", sub)
    if not m:
        return False
    pid, models_tail = m.group(1), bool(m.group(2))
    store = ctx.get("providers") or providers.default()
    http = ctx.get("provider_http")
    actor = auth.normalize_email(email) or email

    def refuse():
        h._json(405, {"error": "Method not allowed."})
        return True

    try:
        if pid is None:
            if method == "GET":
                h._json(200, store.listing())
                return True
            if method != "POST":
                return refuse()
            body = h._json_body(8192)
            if body is None or not isinstance(body, dict):
                if body is not None:
                    h._json(400, {"error": "Expected an object."})
                return True
            prov, available = store.connect(body.get("preset"), body.get("key"), body.get("base_url"),
                                            body.get("label"), http=http)
            ctx["tele"].activity(actor, "admin.provider_connect", {"target": prov["label"]})
            h._json(200, {"provider": prov, "available": available,
                          "names": {n: providers.display_name(n) for n in available}})
            return True
        entry = store.get(pid)
        if entry is None:
            h._json(404, {"error": "Unknown provider."})
            return True
        if models_tail:
            if method != "GET":
                return refuse()
            available = store.available(pid, http=http) or []
            enabled = providers.public(pid, entry)["models"]
            h._json(200, {"available": available, "models": enabled,
                          "names": {n: providers.display_name(n) for n in dict.fromkeys(available + enabled)}})
            return True
        if method == "POST":
            body = h._json_body(65536)
            if body is None or not isinstance(body, dict):
                if body is not None:
                    h._json(400, {"error": "Expected an object."})
                return True
            prov = store.update(pid, models=body.get("models"), access=body.get("access"), label=body.get("label"))
            if prov is None:
                h._json(404, {"error": "Unknown provider."})
                return True
            ctx["tele"].activity(actor, "admin.provider_update", {"target": prov["label"]})
            h._json(200, dict(prov, provider=prov))   # the provider itself, also under "provider" like the connect reply
            return True
        if method == "DELETE":
            label = store.remove(pid)
            if label is None:
                h._json(404, {"error": "Unknown provider."})
                return True
            ctx["tele"].activity(actor, "admin.provider_remove", {"target": label})
            h._json(200, {"ok": True})
            return True
        return refuse()
    except providers.ProviderError as e:
        h._json(400, {"error": str(e)})
        return True
    except OSError:
        h._json(500, {"error": "Shiel couldn't save the providers file. Check that its folder is writable."})
        return True


def _handle_user_mgmt(h, method, sub, email, ctx, now):
    """Handle /api/admin/accounts* and /api/admin/policy routes. Returns True if matched."""
    mode = auth.auth_mode(ctx["cfg"])

    if sub == "accounts":
        if method == "GET":
            h._json(200, _accounts_snapshot(ctx, email, now))
            return True
        if method == "POST":
            if mode != "cloudflare":
                h._json(400, {"error": "This endpoint is only used in Cloudflare Access mode."})
                return True
            body = h._json_body(4096)
            if body is None or not isinstance(body, dict):
                return True
            try:
                patch = {}
                for k in ("is_admin", "can_code", "can_api"):
                    if k in body:
                        patch[k] = bool(body[k])
                rec = _apply_account_roles(ctx, email, body.get("email"), patch, require_role_if_new=True)
            except ValueError as e:
                h._json(400, {"error": str(e)})
                return True
            h._json(201, rec)
            return True
        h._json(405, {"error": "Method not allowed."})
        return True

    m_rev = re.match(r"^accounts/([^/]+)/revoke-api-key$", sub)
    if m_rev:
        if method != "POST":
            h._json(405, {"error": "Method not allowed."})
            return True
        target = auth.normalize_email(urllib.parse.unquote(m_rev.group(1)))
        if not target:
            h._json(400, {"error": "Invalid email address."})
            return True
        key_file = ctx.get("api_keys")
        revoked = bool(key_file.revoke(target)) if key_file else False
        if revoked:
            ctx["tele"].activity(auth.normalize_email(email) or email, "admin.api_key_revoke", {"target": target})
        h._json(200, {"ok": True, "revoked": revoked})
        return True

    m_acc = re.match(r"^accounts/([^/]+)$", sub)
    if m_acc:
        target_raw = urllib.parse.unquote(m_acc.group(1))
        if mode != "cloudflare":
            h._json(400, {"error": "This endpoint is only used in Cloudflare Access mode."})
            return True
        if method == "PUT":
            body = h._json_body(4096)
            if body is None or not isinstance(body, dict):
                return True
            patch = {k: bool(body[k]) for k in ("is_admin", "can_code", "can_api") if k in body}
            if not patch:
                h._json(400, {"error": "No role changes provided."})
                return True
            try:
                rec = _apply_account_roles(ctx, email, target_raw, patch)
            except ValueError as e:
                h._json(400, {"error": str(e)})
                return True
            h._json(200, rec)
            return True
        if method == "DELETE":
            target = auth.normalize_email(target_raw)
            if not target:
                h._json(400, {"error": "Invalid email address."})
                return True
            actor = auth.normalize_email(email) if email else None
            cfg = ctx["cfg"]
            admins = _email_list(cfg.get("admins"))
            if actor and actor == target and target in admins:
                h._json(400, {"error": "You can't remove your own admin access."})
                return True
            if target in admins and len(admins) <= 1:
                h._json(400, {"error": "Keep at least one admin account."})
                return True
            updates = {}
            if target in admins:
                updates["admins"] = sorted(a for a in admins if a != target)
            if not _is_wildcard(cfg.get("code_users")):
                code_list = _email_list(cfg.get("code_users"))
                if target in code_list:
                    updates["code_users"] = sorted(u for u in code_list if u != target)
            if not _is_wildcard(cfg.get("api_users")):
                api_list = _email_list(cfg.get("api_users"))
                if target in api_list:
                    updates["api_users"] = sorted(u for u in api_list if u != target)
            viewers = _email_list(cfg.get("api_key_viewers"))
            if target in viewers:
                updates["api_key_viewers"] = sorted(u for u in viewers if u != target)
            if updates:
                _persist_cfg(ctx, updates)
            if ctx.get("api_keys"):
                ctx["api_keys"].revoke(target)
            ctx["tele"].activity(actor or email, "admin.user_remove", {"target": target})
            h._json(200, {"ok": True})
            return True
        h._json(405, {"error": "Method not allowed."})
        return True

    if sub == "policy":
        if method != "PUT":
            h._json(405, {"error": "Method not allowed."})
            return True
        if mode != "cloudflare":
            h._json(400, {"error": "This endpoint is only used in Cloudflare Access mode."})
            return True
        body = h._json_body(4096)
        if body is None or not isinstance(body, dict):
            return True
        cfg = ctx["cfg"]
        admins = sorted(_email_list(cfg.get("admins")))
        updates = {}
        changes = {}
        if "code_all" in body:
            want = bool(body["code_all"])
            if want:
                updates["code_users"] = ["*"]
            elif _is_wildcard(cfg.get("code_users")):
                updates["code_users"] = admins
            changes["code_all"] = want
        prune_keys = False
        if "api_all" in body:
            want = bool(body["api_all"])
            if want:
                updates["api_users"] = "*"
            elif _is_wildcard(cfg.get("api_users")):
                updates["api_users"] = admins
                prune_keys = True
            changes["api_all"] = want
        if updates:
            _persist_cfg(ctx, updates)
        revoked_keys = 0
        if prune_keys and ctx.get("api_keys"):
            viewers = set(_email_list(cfg.get("api_key_viewers")))
            gone = ctx["api_keys"].prune(lambda e: e not in viewers and api_keys.allowed(e, cfg))
            revoked_keys = len(gone)
        if changes:
            ctx["tele"].activity(auth.normalize_email(email) or email, "admin.policy_update", changes)
        h._json(200, {
            "ok": True,
            "policy": {
                "code_all": _is_wildcard(cfg.get("code_users")),
                "api_all": _is_wildcard(cfg.get("api_users")),
            },
            "revoked_keys": revoked_keys,
        })
        return True

    return False


def handle(h, method, path, q, email, ctx):
    """ctx: dict with tele, cfg, api_key(), jobs, jobs_lock, imagegen, codemode, data_dir, html(path).
    Returns True when the request was an admin route (answered, or refused with 404)."""
    if not (path == "/admin" or path.startswith("/api/admin/")):
        return False
    if not telemetry.is_admin(email, ctx["cfg"]):
        if path == "/admin":
            h._send(404, b"Not found\n", "text/plain")
        else:
            h._json(404, {"error": "Not found."})
        return True
    if h.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
        h._json(403, {"error": "Cross-site request refused."})
        return True
    if path == "/admin":
        if method != "GET":
            h._json(405, {"error": "Read only."})
            return True
        ctx["html"]("/admin.html")
        return True
    tele = ctx["tele"]
    tele.flush(1)
    now = time.time()
    sub = path[len("/api/admin/"):]
    if _handle_providers(h, method, sub, email, ctx):
        return True
    if _handle_user_mgmt(h, method, sub, email, ctx, now):
        return True
    if method != "GET":
        h._json(405, {"error": "Read only."})
        return True
    days = _days(q)
    since = now - days * 86400
    tz = _tz(q)

    if sub == "overview":
        prev = tele.usage_totals(since - days * 86400, since)
        online = tele.online(now)
        work = live_work(ctx["jobs"], ctx["jobs_lock"], ctx["imagegen"], ctx["codemode"])
        users = tele.users(since, now)
        h._json(200, {
            "now": now, "days": days,
            "auth_mode": auth.auth_mode(ctx["cfg"]),
            "online": online,
            "online_people": len({s["owner"] for s in online}),
            "people": sum(1 for u in users if (u.get("last_seen") or 0) >= since),
            "people_total": len(users),
            "usage": tele.usage_totals(since), "usage_prev": prev,
            "usage_today": tele.usage_totals(now - ((now + tz) % 86400)),
            "kinds": tele.activity_kinds(since),
            "work": work,
            "services": services(ctx["cfg"], ctx["api_key"](), ctx["codemode"], ctx["imagegen"]),
            "disk": disk(ctx["data_dir"], ctx["imagegen"]),
            "recent": tele.activity_list(limit=12),
        })
        return True
    if sub == "usage":
        owner = _q1(q, "owner")
        bucket = 3600 if days <= 2 else 86400
        h._json(200, {
            "days": days, "bucket": bucket,
            "series": tele.usage_series(since, bucket, tz, owner),
            "by_owner": tele.usage_by("owner", since, owner),
            "by_source": tele.usage_by("source", since, owner),
            "by_model": tele.usage_by("model", since, owner),
            "model_id": ctx["cfg"].get("model_id") or "",
            "totals": tele.usage_totals(since, owner=owner),
        })
        return True
    if sub == "users":
        h._json(200, {"days": days, "users": tele.users(since, now), "devices": tele.device_mix(since),
                      "daily": tele.daily_people(max(since, now - telemetry.KEEP_REQUESTS_S), tz)})
        return True
    if sub == "sessions":
        mode = auth.auth_mode(ctx["cfg"])
        auth_ctl = ctx.get("auth")
        revocable = [s["id"] for s in auth_ctl.store.list_sessions(active_only=True)] if auth_ctl else []
        h._json(200, {"sessions": tele.sessions(_q1(q, "owner"), bool(_q1(q, "active")), 300, now),
                      "auth_mode": mode, "revocable": revocable})
        return True
    if sub == "activity":
        try:
            limit = max(1, min(500, int((q.get("limit") or ["100"])[0])))
            before = int((q.get("before") or ["0"])[0]) or None
        except ValueError:
            limit, before = 100, None
        kind = (q.get("kind") or [None])[0]
        h._json(200, {"activity": tele.activity_list(_q1(q, "owner"), kind, before, limit),
                      "kinds": tele.activity_kinds(now - telemetry.KEEP_HISTORY_S)})
        return True
    if sub == "telemetry":
        days = min(days, 30)
        since = now - days * 86400
        bucket = 3600 if days <= 2 else 86400
        h._json(200, {"days": days, "bucket": bucket, "series": tele.request_series(since, bucket, tz),
                      "routes": tele.routes(since)})
        return True
    if sub == "system":
        try:
            window = max(60, min(sysstats.KEEP_S, int((q.get("window") or ["3600"])[0])))
        except ValueError:
            window = 3600
        paths = {"data": ctx["data_dir"]}
        shared = getattr(ctx["imagegen"], "SHARED", None)
        if shared:
            paths["images"] = shared
        h._json(200, sysstats.get(paths).snapshot(window))
        return True
    if sub == "export":
        table = (q.get("table") or ["usage"])[0]
        if table not in ("usage", "activity", "sessions", "requests"):
            h._json(400, {"error": "Unknown table."})
            return True
        rows = tele.export(table, since)
        buf = io.StringIO()
        if rows:
            w = csv.DictWriter(buf, fieldnames=list(rows[0].keys()))
            w.writeheader()
            for r in rows:
                w.writerow({k: (time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(v))
                                if k in ("at", "first_seen", "last_seen") and isinstance(v, (int, float)) else v)
                            for k, v in r.items()})
        h._send(200, buf.getvalue().encode(), "text/csv; charset=utf-8", {
            "Cache-Control": "no-store",
            "Content-Disposition": f'attachment; filename="shiel-{table}-{time.strftime("%Y-%m-%d")}.csv"'})
        return True
    h._json(404, {"error": "Not found."})
    return True
