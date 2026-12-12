// Side panel, Code mode: "Overview". Where the open session works (folder or worktree, branch,
// permissions), how full its context is, the session's token usage, what is still running in the
// background, and which files it changed. A "Privacy" section (rows from privacy.js) follows the environment
// and repaints on the "shiel:privacy" event.
// Data: GET /api/code/sessions/<sid>/environment?project=<path>. code.js sends "shiel:codestate"
// {sid, project, busy, alive, reason} when a session opens or closes, when it starts or stops
// working, and (throttled) when a step that can change files finishes. Background processes outlive
// the turn that started them and send no event, so the panel also polls while the agent works or
// something is running.
(() => {
  "use strict";
  const C = window.PanelCommon;
  const { el, isNum, fmtN, full, clampPct, fmtPct, section, row, num, chip, empty, meter, collapsible, line, plural } = C;
  const tidy = (p) => String(p || "").replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
  // on a phone the panel is a card over the session: an action that shows something in the session closes it first
  const closeCard = () => { if (!matchMedia("(min-width: 861px)").matches) window.SidePanel?.close(); };
  // a long path keeps its start and its end: ~/Developer/…/projects/shiel
  function midTrunc(s, max = 40) {
    if (s.length <= max) return s;
    const head = Math.ceil((max - 1) * 0.4), tail = max - 1 - head;
    return s.slice(0, head) + "…" + s.slice(s.length - tail);
  }
  const MODES = { plan: "Plan", manual: "Manual", auto: "Auto", full: "Full access" };

  // ---------------------------------------------------------------- state
  const S = {
    body: null, active: false,
    code: { sid: null, project: null, busy: false, alive: true, unfiltered: false, protection: null, mode: null },
    data: null, error: null, loaded: false, forKey: "", shown: "",
    seq: 0, ctrl: null, timer: 0, last: 0,
    allFiles: false,
    fin: { busy: false, msg: null, error: false, cleanup: false },   // the Finish worktree section
  };
  const key = (c) => `${c.sid}|${c.project}`;
  const codeOf = (d) => ({ sid: d.sid || null, project: d.project || null, busy: !!d.busy, alive: d.alive !== false,
    unfiltered: !!d.unfiltered, protection: d.protection || null, mode: d.mode || null });

  // ---------------------------------------------------------------- building blocks
  async function copy(text) {
    try { await navigator.clipboard.writeText(text); window.appShell?.toast?.("Path copied."); }
    catch { window.appShell?.toast?.(text, { ms: 6000 }); }
  }

  // ---------------------------------------------------------------- sections
  const COPY = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h9a1 1 0 0 1 1 1"/></svg>';
  // The top of the panel. No heading: the panel's title already says "Overview".
  function environment(d) {
    const sec = el("section", "sp-section pc-env");
    sec.setAttribute("aria-label", "Where this session works");
    const e = d.environment;
    if (!e) { sec.append(empty("No environment details for this session.")); return sec; }
    const wt = e.kind === "worktree";
    const lead = el("div", "pc-lead");
    const name = e.name || (e.path ? String(e.path).split("/").filter(Boolean).pop() : "") || "Project";
    const n = el("span", "pc-name", name); n.title = name;
    const tags = el("span", "pc-tags");
    tags.append(chip(wt ? "Worktree" : "Local", wt ? "accent" : null,
      wt ? "Working on its own branch in a separate folder; your project stays untouched." : "Working in your project folder."));
    if (e.sandboxed) tags.append(chip("Sandboxed", "ok", "Commands run in a sandbox that limits what they can reach."));
    lead.append(n, tags);
    sec.append(lead);

    if (e.path) {
      const p = el("div", "pc-path");
      const t = el("span", "pc-mono", midTrunc(tidy(e.path))); t.title = e.path;
      const b = el("button", "icon-btn pc-copy"); b.type = "button"; b.innerHTML = COPY;
      b.setAttribute("aria-label", `Copy path ${e.path}`);
      b.dataset.tooltip = "Copy path";
      b.onclick = () => copy(e.path);
      p.append(t, b);
      sec.append(p);
    }

    const facts = el("dl", "pc-facts");
    const fact = (label, value, cls) => {
      const dd = el("dd", cls);
      dd.append(value);
      facts.append(el("dt", null, label), dd);
      return dd;
    };
    const head = e.head ? String(e.head).slice(0, 8) : "";
    if (e.is_git !== false && e.branch) {
      const dd = fact("Branch", el("span", "pc-mono", e.branch));
      if (head) { const h = el("span", "pc-mono pc-muted", head); h.title = `Head ${e.head}`; dd.append(h); }
      if (e.upstream != null && isNum(e.ahead) && isNum(e.behind)) {
        const ab = el("span", "pc-num pc-muted", `↑${e.ahead} ↓${e.behind}`);
        ab.title = `${e.ahead} ahead of and ${e.behind} behind ${e.upstream}`;
        dd.append(ab);
      }
    } else if (head) fact("Head", el("span", "pc-mono", head));
    if (wt && e.base_branch) fact("Based on", el("span", "pc-mono", e.base_branch));
    if (e.repo) fact("Repository", e.repo);
    if (e.mode) fact("Permissions", MODES[e.mode] || e.mode, e.mode === "full" ? "pc-sig" : null);
    if (facts.childNodes.length) sec.append(facts);
    return sec;
  }

  // ---------------------------------------------------------------- background processes
  const KINDS = { shell: "Command", agent: "Subagent", monitor: "Monitor", workflow: "Workflow" };
  const elapsed = (s) => (!isNum(s) ? "" : s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${Math.round(s % 60)}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
  const tasksOf = (d) => (Array.isArray(d?.tasks) ? d.tasks : []);
  function running(d) {
    const list = tasksOf(d);
    if (!list.length) return null;
    const ul = el("ul", "sp-list");
    for (const t of list) {
      const li = el("li", "sp-item pc-task");
      const top = el("div", "pc-task-top");
      const dot = el("span", "door sm live"); dot.setAttribute("aria-hidden", "true");
      const name = el("span", "pc-task-name", t.label); name.title = t.label;
      const time = el("span", "pc-task-time pc-num", elapsed(t.seconds));
      top.append(dot, name, time);
      if (d.session?.agent === "claude") {
        const stop = el("button", "sp-more pc-task-stop", "Stop"); stop.type = "button";
        stop.setAttribute("aria-label", `Stop ${t.label}`);
        stop.onclick = async () => {
          stop.disabled = true;
          try { await window.Api.req("POST", window.CodeRoute?.path(`/api/code/sessions/${encodeURIComponent(S.code.sid)}/cancel`) || `/api/code/sessions/${encodeURIComponent(S.code.sid)}/cancel`, { task: t.id, project: S.code.project }); schedule(300); }
          catch (e) { window.appShell?.toast?.(e.message, { error: true }); stop.disabled = false; }
        };
        top.append(stop);
      }
      li.append(top);
      const kind = KINDS[t.kind] || "Task";
      const sub = el("span", t.command && t.command !== t.label ? "pc-task-sub pc-mono" : "pc-task-sub", t.command && t.command !== t.label ? t.command : kind);
      sub.title = t.command || kind;
      li.append(sub);
      ul.append(li);
    }
    return section("Background tasks", list.length, ul);
  }

  // prompts the agent set for itself (Claude Code's /loop, cron and wake-ups)
  function scheduled(d) {
    const list = Array.isArray(d.schedules) ? d.schedules : [];
    if (!list.length) return null;
    const ul = el("ul", "sp-list");
    for (const j of list) {
      const li = el("li", "sp-item pc-task");
      const top = el("div", "pc-task-top");
      const name = el("span", "pc-task-name", j.prompt || "Scheduled prompt"); name.title = j.prompt || "";
      top.append(name);
      li.append(top, el("span", "pc-task-sub", `${j.when}${j.once ? ", once" : ""}`));
      ul.append(li);
    }
    return section("Scheduled", list.length, ul, el("p", "pc-note", "These end if the session's agent stops."));
  }

  const STATUS = { M: "Modified", A: "Added", D: "Deleted", R: "Renamed", "?": "Untracked", U: "Conflict" };
  const JUMP = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M5 6h14M5 12h14M5 18h8"/></svg>';
  // the diff drawer needs the server to see the session's files
  const canDiff = () => !!(window.DiffView && window.DiffView.available() && S.code.sid);
  const openDiff = (path) => window.DiffView.open({ sid: S.code.sid, project: S.code.project, path });
  function fileRow(f) {
    const path = String(f.path || "");
    const i = path.lastIndexOf("/");
    const dir = i >= 0 ? path.slice(0, i + 1) : "", name = i >= 0 ? path.slice(i + 1) : path;
    const st = STATUS[f.status] ? f.status : "M";
    // a file is shown in the transcript only when the transcript really has its diff
    const canJump = !!window.CodeView?.hasFile?.(path);
    const drawer = canDiff();
    const r = el(drawer || canJump ? "button" : "div", "pc-file-row");
    if (drawer) { r.type = "button"; r.setAttribute("aria-label", `Review changes in ${path}`); r.onclick = () => openDiff(path); }
    else if (canJump) { r.type = "button"; r.setAttribute("aria-label", `Show ${path} in the session`); r.onclick = () => { closeCard(); window.CodeView.revealFile(path); }; }
    else r.title = path;
    const s = el("span", "pc-st s-" + (st === "?" ? "q" : st), st);
    s.title = (STATUS[st] || "") + (f.staged ? ", staged" : "");
    s.setAttribute("aria-label", s.title);
    const fp = el("span", "pc-fpath");
    fp.append(el("span", "pc-fname", name));
    if (dir) fp.append(el("span", "pc-fdir", dir));
    r.append(s, fp);
    const c = el("span", "pc-fcount");
    if (isNum(f.added) && f.added > 0) c.append(el("span", "pc-add", `+${fmtN(f.added)}`));
    if (isNum(f.removed) && f.removed > 0) c.append(el("span", "pc-del", `−${fmtN(f.removed)}`));
    if (c.childNodes.length) r.append(c);
    if (f.staged) { const dot = el("span", "pc-staged"); dot.title = "Staged"; r.append(dot); }
    const li = el("li", "sp-item pc-file");
    li.append(r);
    if (drawer && canJump) {     // the drawer is the main action; the transcript's own diff of this file stays one tap away
      const j = el("button", "icon-btn pc-jump"); j.type = "button"; j.innerHTML = JUMP;
      j.setAttribute("aria-label", `Show ${path} in the session`); j.dataset.tooltip = "Show in session";
      j.onclick = () => { closeCard(); window.CodeView.revealFile(path); };
      li.append(j);
    }
    return li;
  }
  function changes(d) {
    const TITLE = "Files changed";
    const e = d.environment, c = d.changes;
    if (e && e.is_git === false) return line(TITLE, "Not a git repository");
    const files = Array.isArray(c?.files) ? c.files : [];
    const total = isNum(c?.count) ? c.count : files.length;
    if (!c || !total) return line(TITLE, "None yet");
    // the closed section's one line: how many files, and the lines added and removed across all of them
    const summary = [plural(total, "file"),
      el("span", "pc-add", `+${fmtN(c.added || 0)}`), el("span", "pc-del", `−${fmtN(c.removed || 0)}`)];
    const LIMIT = 8;
    const open = S.allFiles;
    const list = el("ul", "sp-list");
    for (const f of open ? files : files.slice(0, LIMIT)) list.append(fileRow(f));
    const kids = [list];
    if (files.length > LIMIT) {
      const more = el("button", "sp-more", open ? "Show fewer" : `Show all ${total}`);
      more.type = "button"; more.setAttribute("aria-expanded", String(open));
      more.onclick = () => { S.allFiles = !S.allFiles; paint(); };
      kids.push(more);
    }
    if (c.truncated || total > files.length) kids.push(el("p", "pc-note", `Only the first ${files.length} files are listed.`));
    if (canDiff()) {
      const all = el("button", "btn-quiet small pc-review", "Review all changes");
      all.type = "button"; all.onclick = () => openDiff(null);
      kids.push(all);
    } else if (S.code.sid && window.CodeRoute?.isLocal?.()) {
      kids.push(el("p", "pc-note", "The full diff isn't available for a session that runs on this desktop. Use the diffs in the session."));
    }
    return collapsible("files", TITLE, null, kids, { summary });
  }

  // ---------------------------------------------------------------- finish a worktree: commit, merge back
  async function finishAct(fn, done) {
    const sid = S.code.sid;
    S.fin.busy = true; S.fin.msg = null; paint();
    try {
      const r = await fn();
      if (S.code.sid !== sid) return;
      S.fin.msg = done(r); S.fin.error = false;
      if (r?.removed) window.DiffView?.close();
      else if (window.DiffView?.sid === sid) window.DiffView.open({ sid, project: S.code.project });
      window.appShell?.toast?.(S.fin.msg);
    } catch (e) {
      if (S.code.sid !== sid) return;
      S.fin.msg = e.message || "That didn't work."; S.fin.error = true;
    }
    S.fin.busy = false;
    paint();
    load();
  }
  const finUrl = (a) => `/api/code/sessions/${encodeURIComponent(S.code.sid)}/${a}`;
  async function commitAll(e, count) {
    const msg = await window.Dialog.prompt({ title: "Commit changes", label: "Commit message", placeholder: "What changed and why",
      hint: `Commits ${plural(count, "file")} on ${e.branch || "this branch"}. Nothing is pushed.`, multiline: true, ok: "Commit",
      validate: (v) => (v ? "" : "Write a commit message.") });
    if (!msg) return;
    finishAct(() => window.Api.req("POST", finUrl("commit"), { message: msg, project: S.code.project }), (r) => `Committed ${r.commit}.`);
  }
  async function mergeBack(e) {
    const cleanup = S.fin.cleanup;
    const ok = await window.Dialog.confirm(
      `This merges ${e.branch} into ${e.base_branch} in your project folder${cleanup ? ", then removes the worktree and its branch" : ""}. `
      + `If it doesn't merge cleanly, nothing changes. Nothing is pushed.`,
      { title: `Merge into ${e.base_branch}`, ok: "Merge" });
    if (!ok) return;
    finishAct(() => window.Api.req("POST", finUrl("worktree/merge"), { cleanup, project: S.code.project }),
      (r) => `Merged ${r.branch} into ${r.base}.` + (r.removed ? " The worktree was removed. Start a new session to keep working." : "") + (r.note ? ` ${r.note}` : ""));
  }
  function finishWorktree(d) {
    if (!canDiff()) return null;
    const e = d.environment, c = d.changes;
    const count = c?.count || 0, ahead = e?.base_ahead || 0;
    const live = e && e.kind === "worktree" && e.is_git && (count || ahead);
    if (!live && !S.fin.msg) return null;
    const sec = el("section", "sp-section pc-finish");
    const hd = el("div", "sp-h", "Finish worktree");
    hd.setAttribute("role", "heading"); hd.setAttribute("aria-level", "3");
    sec.append(hd);
    if (live) {
      const parts = [];
      if (count) parts.push(`${plural(count, "file")} not committed`);
      if (ahead) parts.push(`${plural(ahead, "commit")} ahead of ${e.base_branch || "its base"}`);
      sec.append(el("p", "pc-fin-sum", parts.join(", ")));
      const working = !!S.code.busy;
      const acts = el("div", "btn-row pc-fin-acts");
      if (count) {
        const b = el("button", "btn-quiet small", "Commit changes"); b.type = "button";
        b.disabled = S.fin.busy || working; b.onclick = () => commitAll(e, count);
        acts.append(b);
      }
      let why = "";
      if (!e.base_branch) why = "This worktree doesn't record its base branch. Merge it in a terminal.";
      else if (count) why = "Commit the changes first. A merge only brings the commits.";
      else if (working) why = "The agent is working. Merge when it finishes.";
      if (e.base_branch) {
        const m = el("button", "btn-primary small", `Merge into ${e.base_branch}`); m.type = "button";
        m.disabled = S.fin.busy || working || !!count; m.onclick = () => mergeBack(e);
        acts.append(m);
      }
      sec.append(acts);
      if (e.base_branch) {
        const lab = el("label", "switch-row pc-fin-opt");
        const cb = el("input", "switch"); cb.type = "checkbox"; cb.checked = S.fin.cleanup;
        cb.onchange = () => { S.fin.cleanup = cb.checked; };
        lab.append(el("span", "switch-text", "Remove worktree after merge"), cb);
        sec.append(lab);
      }
      if (why) sec.append(el("p", "pc-note", why));
    }
    if (S.fin.msg) {
      const p = el("p", "pc-fin-msg" + (S.fin.error ? " error" : ""), S.fin.msg);
      p.setAttribute("role", S.fin.error ? "alert" : "status");
      sec.append(p);
    }
    return sec;
  }

  // the plain meter, used until the server sends a breakdown
  function contextMeter(d) {
    const c = d.context;
    const unavailable = d.usage?.available === false;
    if (!c || !isNum(c.used)) {
      return unavailable ? section("Context window", null, empty("Not reported by this agent.")) : null;
    }
    if (!isNum(c.size) || c.size <= 0) {
      const r = el("div", "sp-rows"); r.append(row("In context", el("span", "pc-num", `${fmtN(c.used)} tokens`)));
      return section("Context window", null, r);
    }
    const pct = clampPct(isNum(c.pct) ? c.pct : (c.used / c.size) * 100);
    const line = el("div", "pc-meter-line");
    const l = el("span", "pc-num", `${fmtN(c.used)} of ${fmtN(c.size)}`);
    l.title = `${full(c.used)} of ${full(c.size)} tokens`;
    line.append(l, el("span", "pc-num pc-pct" + (pct > 80 ? " pc-sig" : ""), fmtPct(pct)));
    return section("Context window", null, line, meter(pct, "Context used"),
      pct > 80 ? el("p", "pc-note pc-sig", "Close to full. The agent may compact earlier steps.") : null);
  }
  function contextUsage(d) {
    const diagram = C.contextDiagram(d.breakdown, d.context?.size);
    const sec = diagram ? section("Context window", null, diagram) : contextMeter(d);
    if (sec && S.code.sid) {
      const b = el("button", "sp-more", "Compact now");
      b.type = "button";
      b.disabled = !!S.code.busy || S.code.alive === false;
      b.onclick = () => { closeCard(); window.CodeView?.prefill?.("/compact "); };
      sec.append(b);
    }
    return sec;
  }

  function tokens(d) {
    const u = d.usage;
    if (u && u.available === false) return section("Session tokens", null, empty("Not reported by this agent."));
    if (!u) return null;
    return section("Session tokens", null, C.stackBar(u), C.usageRows(u, "Calls"));
  }

  function agent(d) {
    const s = d.session;
    if (!s) return null;
    const rows = el("div", "sp-rows");
    if (s.label || s.agent) rows.append(row("Agent", s.label || s.agent));
    if (s.model) rows.append(row("Model", s.model));
    const state = s.alive === false ? "Stopped" : s.busy ? "Working" : "Idle";
    const v = el("span", "pc-value-line");
    if (state === "Working") v.append(el("span", "door sm live"));
    v.append(el("span", state === "Working" ? "live-text" : null, state));
    if (state === "Working") v.lastChild.setAttribute("aria-label", "Working");
    rows.append(row("State", v, { muted: state !== "Working" }));
    return section("Agent", null, rows);
  }

  // What the session header used to carry as chips: anything that makes this session riskier than usual.
  // Nothing here when the session is protected, not in Full access, and not unfiltered.
  function warnList() {
    const c = S.code, items = [];
    if (!c.sid) return items;
    const pr = c.protection;
    if (pr && !pr.on) items.push(["Not protected", pr.detail || pr.label || "Only approval prompts restrict this agent."]);
    if ((c.mode || S.data?.environment?.mode) === "full") items.push(["Full access", "The agent can run commands and edit files without asking."]);
    if (c.unfiltered) items.push(["Unfiltered", "This session uses the unfiltered adapter."]);
    return items;
  }
  // The flags live in their own pill under the panel (#spFlags); the plain explanation is each chip's tooltip.
  // It follows the open session whether or not the panel is showing, so the dot on the panel button and the pill agree.
  const flagsEl = () => document.getElementById("spFlags");
  function paintFlags() {
    const items = warnList(), host = flagsEl();
    document.body.toggleAttribute("data-code-warn", items.length > 0);
    if (!host) return;
    host.replaceChildren(...items.map(([t, why]) => chip(t, null, why)));
  }
  // a vertical wheel scrolls the row sideways
  flagsEl()?.addEventListener("wheel", (e) => {
    const h = e.currentTarget;
    if (h.scrollWidth <= h.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    h.scrollLeft += e.deltaY; e.preventDefault();
  }, { passive: false });

  // ---------------------------------------------------------------- paint
  function paint() {
    if (!S.body) return;
    const out = [];
    if (!S.code.sid) {
      S.body.replaceChildren(empty("Open or start a session to see its environment."));
      return;
    }
    if (S.error) { const p = el("p", "pc-error", S.error); p.setAttribute("role", "status"); out.push(p); }
    if (!S.data) {
      if (!S.error) out.push(empty(S.loaded ? "Nothing to show yet." : "Loading environment…"));
    } else {
      for (const f of [environment, () => C.privacySection("code"), contextUsage, tokens, running, scheduled, (x) => C.toolsSection(x.tools), (x) => C.connectorsSection(x.connectors), changes, finishWorktree, agent]) {
        try { const n = f(S.data); if (n) out.push(n); } catch (e) { console.error("panel-code", e); }
      }
    }
    if (!S.data) { const pv = C.privacySection("code"); if (pv) out.push(pv); }
    S.body.replaceChildren(...out);
  }
  // what stays here and what goes outside changed: swap that one section in place
  addEventListener("shiel:privacy", () => { if (S.active) C.repaintPrivacy(S.body, "code"); });

  // ---------------------------------------------------------------- loading
  async function load() {
    if (!S.active || !S.code.sid || !window.Api) return;
    S.last = Date.now();
    const seq = ++S.seq;
    S.ctrl?.abort();
    const ctrl = S.ctrl = new AbortController();
    const k = key(S.code);
    try {
      const url = `/api/code/sessions/${encodeURIComponent(S.code.sid)}/environment?project=${encodeURIComponent(S.code.project || "")}`;
      const data = await window.Api.req("GET", window.CodeRoute?.path(url) || url, undefined, { signal: ctrl.signal });
      if (seq !== S.seq || k !== key(S.code)) return;
      S.data = data && typeof data === "object" ? data : null; S.error = null;
    } catch (e) {
      if (e.name === "AbortError" || seq !== S.seq) return;
      S.error = e.signedOut ? "You've been signed out." : "Couldn't load the environment. It will try again shortly.";
    }
    S.loaded = true; S.forKey = k;
    // A poll that only moved the clocks updates them in place: a repaint would drop focus and hover.
    const shown = JSON.stringify([S.error, S.data && { ...S.data, tasks: tasksOf(S.data).map((t) => ({ ...t, seconds: 0 })) }]);
    const clocks = S.body?.querySelectorAll(".pc-task-time") || [];
    if (shown === S.shown && S.body?.querySelector(".pc-env")) tasksOf(S.data).forEach((t, i) => { if (clocks[i]) clocks[i].textContent = elapsed(t.seconds); });
    else paint();
    S.shown = shown;
    if (S.code.busy || tasksOf(S.data).length) schedule(4000);
  }
  // at most every 3 s while the agent works; otherwise soon after the last change
  function schedule(ms = 600) {
    clearTimeout(S.timer);
    if (!S.active || !S.code.sid) return;
    let wait = ms;
    if (S.code.busy) wait = Math.max(ms, S.last + 3000 - Date.now());
    S.timer = setTimeout(load, wait);
  }

  addEventListener("shiel:codestate", (e) => {
    const d = e.detail || {};
    const was = S.code;
    S.code = codeOf(d);
    paintFlags();   // also puts a dot on the panel's button while it is closed
    if (key(was) !== key(S.code)) { S.data = null; S.error = null; S.loaded = false; S.allFiles = false; S.fin = { busy: false, msg: null, error: false, cleanup: false }; S.ctrl?.abort(); S.seq++; if (S.active) paint(); }
    // a turn that just ended is worth showing right away
    schedule(was.busy && !S.code.busy ? 300 : 600);
  });

  addEventListener("shiel:diffchanged", () => schedule(0));

  // ---------------------------------------------------------------- register
  const provider = {
    title: "Overview",
    mount(body) {
      if (document.body.classList.contains("shiel-desktop") && window.LocalTerminal) {
        S.body = window.LocalTerminal.mount(body);
        // terminals start in the session's folder: its worktree or project, when that is a local path
        window.LocalTerminal.setCwd(() => (window.CodeRoute?.isLocal?.() && (S.data?.environment?.path || S.code.project)) || "");
      } else S.body = body;
      S.body.classList.add("pc-code"); paint();
    },
    show() {
      S.active = true;
      const cur = window.CodeView?.state?.();
      if (cur) S.code = codeOf(cur);
      if (S.forKey !== key(S.code)) { S.data = null; S.error = null; S.loaded = false; }
      paint();
      load();
      window.LocalTerminal?.show();
    },
    hide() { S.active = false; clearTimeout(S.timer); S.ctrl?.abort(); S.seq++; window.LocalTerminal?.hide(); },
    refresh() { schedule(0); },
  };
  function register() { window.SidePanel.register("code", provider); }
  if (window.SidePanel) register();
  else addEventListener("DOMContentLoaded", () => window.SidePanel?.register && register(), { once: true });
})();
