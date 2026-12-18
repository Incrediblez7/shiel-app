// Code mode: a coding agent (today Qwen Code) working in a project folder on the Mac, or in a GitHub
// repo cloned into a throwaway container folder. Each session has a permission mode:
// Manual (edits in the project go ahead), Auto (commands that stay in the project too) or
// Full access (everything in the project); whatever the mode doesn't cover shows here as a
// card to Allow or Reject. Also per session: thinking effort and the unfiltered adapter.
// The page reads only Shiel frames (code_agents.py documents them), never an agent's own events.
// Device-local state (localStorage, text only): unsent composer text per session (shiel.codeDrafts.v1) and
// messages queued while a reply runs (shiel.codeQueues.v1); see "device-local drafts and queues" below.
// window.CodeView offers isBusy() and stop() to the global Esc handler in app.js, and newSession() to ⌘/Ctrl+Shift+O.
(() => {
  "use strict";
  const root = document.getElementById("view-code");
  const tab = document.querySelector('.modes [data-mode="code"]');
  if (!root || !tab) return;

  // ---------------------------------------------------------------- helpers
  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v == null || v === false) continue;
      if (k === "class") n.className = v;
      else if (k === "text") n.textContent = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (k === "html") n.innerHTML = v;  // only ever used with static SVG strings
      else n.setAttribute(k, v === true ? "" : v);
    }
    for (const c of kids.flat()) if (c != null && c !== false) n.append(c.nodeType ? c : String(c));
    return n;
  }
  let msgSearch = null;   // the "In messages" group of the session search (msgsearch.js)
  const toast = (t, o) => window.appShell?.toast ? window.appShell.toast(t, o) : console.log(t);
  const localCode = () => document.body.classList.contains("shiel-desktop") && localStorage.getItem("shiel.code.location") === "desktop";
  const codePath = (path) => localCode() && path.startsWith("/api/code/") ? path.replace("/api/code/", "/_desktop/local-code/") : path;
  // Starts the desktop's local Code service when it is selected (a no-op otherwise). Throws with
  // the service's own message if it can't start; callers never fall back to the server.
  async function ensureLocal() {
    if (!localCode()) return;
    const response = await fetch("/_desktop/local-code-start", { method: "POST", headers: { "X-Shiel-Local-Code": "1" } });
    const info = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(info.error || "Could not start local Code.");
  }
  window.CodeRoute = { path: codePath, isLocal: localCode, ensure: ensureLocal };
  async function api(method, path, body, retried) {
    const init = { method, cache: "no-store", headers: {} };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
    let r;
    try { r = await fetch(codePath(path), init); } catch { throw new Error("Couldn't reach the server. Check your connection and try again."); }
    if (r.status === 401) {
      dispatchEvent(new Event("shiel:signedout"));
      throw Object.assign(new Error("You've been signed out."), { status: 401, signedOut: true });
    }
    let data = null;
    try { data = await r.json(); } catch {}
    if (r.status === 403 && window.Stepup && await Stepup.gate(data, { retried: !!retried })) return api(method, path, body, true);   // two-step gate (stepup.js)
    if (!r.ok) throw Object.assign(new Error(data?.error || `The server returned ${r.status}.`), { status: r.status });
    return data;
  }
  // One icon voice with the chat view (same glyphs where the two share a meaning). Tool kinds each
  // have their own: read (a page), edit (a pencil), run (a prompt), search, think, fetch, delete, move.
  const ICON = {
    term: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7l5 5-5 5M12 17h7"/></svg>',
    edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    read: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>',
    search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
    think: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 00-3.6 10.8c.6.5 1 1.2 1.1 2V17h5v-1.2c.1-.8.5-1.5 1.1-2A6 6 0 0012 3z"/></svg>',
    fetch: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>',
    move: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12h15M14 7l5 5-5 5"/></svg>',
    plug: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3v5M15 3v5M6.5 8h11v3.5a5.5 5.5 0 01-11 0zM12 17v4"/></svg>',
    sliders: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h9M17 7h3M4 17h3M11 17h9"/><circle cx="15" cy="7" r="2"/><circle cx="9" cy="17" r="2"/></svg>',
    tool: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.5 6.5a4 4 0 00-5.3 5.3L4 17l3 3 5.2-5.2a4 4 0 005.3-5.3l-2.5 2.5-2.5-2.5z"/></svg>',
    warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.5v.01"/></svg>',
    trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
    chevron: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>',
    back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>',
    repo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4.5A2.5 2.5 0 017.5 2H19v16H7.5A2.5 2.5 0 005 20.5zM5 20.5A2.5 2.5 0 007.5 23H19v-5"/></svg>',
    branch: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6.5" cy="5.5" r="2"/><circle cx="6.5" cy="18.5" r="2"/><circle cx="17.5" cy="7.5" r="2"/><path d="M6.5 7.5v9M17.5 9.5c0 4-4 4.5-9.2 7.4"/></svg>',
    archive: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v4H4zM5.5 9v9a1.5 1.5 0 001.5 1.5h10a1.5 1.5 0 001.5-1.5V9M10 13h4"/></svg>',
    pin: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 4h6l-1 5 3 3H7l3-3zM12 12v8"/></svg>',
    rename: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    link: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/></svg>',
    read: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>',
    up: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 15l-6-6-6 6"/></svg>',
    down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
    more: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r=".9"/><circle cx="12" cy="12" r=".9"/><circle cx="18" cy="12" r=".9"/></svg>',
    people: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="3.25"/><path d="M3.5 19c.6-3.2 2.8-5 5.5-5s4.9 1.8 5.5 5"/><path d="M15.5 5.2a3.2 3.2 0 0 1 0 5.6M17.5 14.4c1.7.7 2.7 2.3 3 4.6"/></svg>',
    plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
    // the same copy / edit / check glyphs as Chat's message actions, and Rewind (an arrow turning back)
    copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>',
    check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    undo: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 010 11H11"/></svg>',
    image: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>',
    clip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 11.5l-8.2 8.2a5 5 0 01-7.1-7.1l8.5-8.5a3.3 3.3 0 014.7 4.7l-8.5 8.5a1.7 1.7 0 01-2.4-2.4l7.8-7.8"/></svg>',
    shield: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z"/></svg>',
    bulb: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18h6M10 21h4M12 3a6 6 0 00-3.6 10.8c.6.5 1 1.2 1.1 2V17h5v-1.2c.1-.8.5-1.5 1.1-2A6 6 0 0012 3z"/></svg>',
    fork: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="5.5" r="2"/><circle cx="18" cy="5.5" r="2"/><circle cx="12" cy="18.5" r="2"/><path d="M6 7.5v1a3 3 0 003 3h6a3 3 0 003-3v-1M12 11.5v5"/></svg>',
    chev: '<svg class="menu-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>',
  };
  const MODES = [["plan", "Plan", "Read-only exploration and planning; no file edits or commands run"],
                 ["manual", "Manual", "Edits inside the project go ahead; commands and everything else ask you first"],
                 ["auto", "Auto", "Also runs commands that stay inside the project; installs, pushes, and anything outside it ask"],
                 ["full", "Full access", "Runs every command, install, and edit inside the project without asking; only files outside it ask"]];
  const EFFORTS = [["none", "Off", "Fastest, no thinking"],
                   ["low", "Low", "Brief thinking"],
                   ["medium", "Medium", "Balanced thinking"],
                   ["high", "High", "Thorough thinking"],
                   ["xhigh", "Extra high", "Deep thinking"],
                   ["max", "Max", "Maximum thinking"]];
  const DEFAULT_PREFS = { mode: "manual", effort: "xhigh", unfiltered: false, restricted: false, sandbox: true };
  const ENVS = [["local", "Local", "Edits your project folder directly."],
                ["worktree", "Worktree", "Works on its own branch in a separate folder; your project stays untouched."]];
  const ADD_REPO = "__add_repo__", ADD_FOLDER = "__add_folder__";
  const MAX_FILE = 8 * 1024 * 1024;
  const base = (p) => String(p || "").split("/").filter(Boolean).pop() || p || "";
  // a folder on the Mac, shortened the way a terminal would show it
  const tidyPath = (p) => String(p || "").replace(/^\/(Users|home)\/[^/]+(?=\/|$)/, "~");
  const svg = (s) => { const t = document.createElement("template"); t.innerHTML = s; return t.content.firstChild; };

  // ---------------------------------------------------------------- layout
  const els = {};
  let sel = null;       // ⌘/Shift-click selection in the session list (ctxmenu.js)
  let following = true, followTop = 0;   // the thread follows new output (see build)
  let jump = null;                       // the floating "Jump to latest" button (window.JumpLatest, app.js)
  const side = document.getElementById("drawerCode");
  function build() {
    // sidebar: same pieces and classes as the chat list. Grouped by repo (like Claude Code) or by date.
    els.group = h("div", { class: "profile-modes", role: "radiogroup", "aria-label": "Group sessions by" });
    els.newBtn = h("button", { type: "button", class: "new-chat", html: ICON.plus });
    els.newBtn.append("New session");
    els.search = h("input", { type: "search", placeholder: "Search sessions", "aria-label": "Search sessions", autocomplete: "off" });
    els.list = h("nav", { class: "chat-list", "aria-label": "Code sessions" });
    side.replaceChildren(els.newBtn,
      h("label", { class: "chat-search", html: ICON.search }, els.search), els.group, els.list);
    els.search.addEventListener("input", paintSessions);
    msgSearch = window.MsgSearch?.create({ scope: "code", input: els.search, onChange: paintSessions, enabled: () => !localCode() });
    sel = window.RowSelect.create({ container: els.list, row: ".chat-item", onMenu: (ids, at) => sessionMenu(ids, at) });
    els.group.addEventListener("keydown", (e) => {
      if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      e.preventDefault(); setGroup(st.groupBy === "repo" ? "recent" : "repo"); els.group.querySelector('[aria-checked="true"]')?.focus();
    });
    els.banner = h("div", { class: "code-banner", role: "status", hidden: true });
    els.msgs = h("div", { class: "column" });
    els.msgs.addEventListener("click", (e) => {
      const b = e.target.closest("[data-copy]");
      const code = b?.closest(".code")?.querySelector("pre code");
      if (code) copyText(code.textContent, b);
    });
    // where this session works: repo, branch, folder; its mode; whether it's working right now
    els.headRepo = h("span", { class: "code-session-repo" });
    els.headBranch = h("span", { class: "code-session-branch", html: ICON.branch });
    els.headPath = h("span", { class: "code-session-path" });
    els.headBusy = h("span", { class: "code-session-busy", hidden: true },
      h("span", { class: "door live", "aria-hidden": "true" }), h("span", { class: "live-text", text: "Working" }));
    els.headEnded = h("span", { class: "tag code-session-ended", text: "Ended", hidden: true });
    els.headMode = h("span", { class: "tag code-session-mode code-session-side" });
    els.headEnv = h("span", { class: "tag code-session-env code-session-side", text: "Worktree", hidden: true, title: "This session works on its own branch in a separate folder; your project stays untouched." });
    els.headAgent = h("span", { class: "tag code-session-agent code-session-side", hidden: true });
    els.headUnf = h("span", { class: "tag code-session-unf code-session-side", text: "Unfiltered", hidden: true });
    // the sandbox: "Protected" or "Not protected"; pressing it says what that means, in one line
    els.headProt = h("button", { type: "button", class: "tag code-session-prot code-session-side", hidden: true, "aria-expanded": "false" });
    els.headProtWhy = h("p", { class: "code-session-why code-session-side", hidden: true, id: "code-prot-why" });
    els.headProt.setAttribute("aria-controls", "code-prot-why");
    els.headProt.onclick = () => {
      const open = els.headProtWhy.hidden; els.headProtWhy.hidden = !open; els.headProt.setAttribute("aria-expanded", String(open));
    };
    els.head = h("header", { class: "code-session", hidden: true },
      h("div", { class: "code-session-in" },
        h("div", { class: "code-session-where" }, els.headRepo, els.headBranch, els.headPath),
        h("div", { class: "code-session-state" }, els.headBusy, els.headEnded, els.headProt, els.headAgent, els.headEnv, els.headMode, els.headUnf)),
      els.headProtWhy);
    els.emptyTitle = h("h1", {}, "What are you working on?");
    els.emptyText = h("p");
    // phones (chat.css shows these only at ≤ 860px): where a new session starts, ways to start, the
    // sessions touched last (greeting-home.js)
    els.emptyWhere = h("button", { type: "button", class: "greet-where", hidden: true, "aria-haspopup": "listbox" });
    els.emptyWhere.onclick = () => els.wherePill?.click();
    els.emptyStarters = h("div", { class: "starters scroll-x code-starters", role: "group", "aria-label": "Ways to start" });
    els.emptyRecent = h("section", { class: "greet-recent", hidden: true });
    els.empty = h("div", { class: "empty code-empty" },
      h("div", { class: "empty-door", "aria-hidden": "true" }, h("div", { class: "empty-door-light" })),
      els.emptyTitle, els.emptyText, els.emptyWhere, els.emptyStarters, els.emptyRecent);
    window.GreetHome?.fadeRow(els.emptyStarters);
    paintGreeting();
    window.addEventListener("shiel:greeting", (e) => paintGreeting(e.detail));
    els.thread = h("section", { class: "thread", "aria-live": "polite" }, els.head, els.msgs, els.empty);
    window.GreetingDoor?.attach(els.empty);
    els.thread.addEventListener("scroll", paintScrolled, { passive: true });
    // follow new output while the reader is at the end; any move up lets go until they come back down
    els.thread.addEventListener("scroll", () => {
      const t = els.thread, gap = t.scrollHeight - t.scrollTop - t.clientHeight;
      if (t.scrollTop < followTop - 1) following = gap < 2;
      else if (gap < 120) following = true;
      followTop = t.scrollTop;
      jump?.update();
    }, { passive: true });
    els.pending = h("div", { class: "code-pending", hidden: true });
    els.todos = h("div", { class: "code-todos", hidden: true });
    els.input = h("textarea", { rows: "1", placeholder: "Ask Shiel, type / for skills or @ for files", enterkeyhint: "send", "aria-label": "Message" });
    els.send = h("button", { type: "submit", class: "send", "aria-label": "Send", "data-tooltip": "Send", disabled: true,
      html: '<svg class="i-send" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg><svg class="i-stop" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>' });
    // a reply is running and there is a draft: stop moves out beside send, which becomes "queue"
    els.stopSend = h("button", { type: "button", class: "icon-btn stop-inline", "aria-label": "Stop", "data-tooltip": "Stop", hidden: true,
      html: '<svg class="i-stop" viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>' });
    els.stopSend.onclick = () => stop();
    els.queued = h("section", { class: "chat-queue", "aria-label": "Queued messages", hidden: true });
    // which repo a new session starts in; fixed once the session exists
    els.wherePill = h("button", { type: "button", class: "pill menu-pill code-where-pill", "aria-label": "Repository for this session", "aria-haspopup": "listbox", "aria-expanded": "false" },
      svg(ICON.repo), h("span", { class: "menu-val", text: "No repository" }), svg(ICON.chev));
    els.whereMenu = window.appShell.pillMenu(els.wherePill, {
      heading: "Repository",
      top: whereTop,
      options: [],
      value: "",
      onSelect: (v) => {
        if (v === ADD_REPO) { addRepo(); return; }
        if (v === ADD_FOLDER) { addFolder(); return; }
        st.project = v; localStorage.setItem("code.project", st.project); paintWhere();
      },
    });
    // which coding agent a new session runs on, when an admin turned on more than one; fixed once it exists
    els.agentPill = h("button", { type: "button", class: "pill menu-pill code-where-pill code-agent-pill code-fold", "aria-label": "Coding agent for this session", "aria-haspopup": "listbox", "aria-expanded": "false", hidden: true },
      svg(ICON.tool), h("span", { class: "menu-val", text: "Agent" }), svg(ICON.chev));
    els.agentMenu = window.appShell.pillMenu(els.agentPill, {
      heading: "Coding agent",
      options: [],
      value: "",
      onSelect: (v) => { st.agent = v; localStorage.setItem("code.agent", st.agent); paintAgent(); paintPrefs(); },
    });
    // which branch a new session starts from (Local: checked out first; Worktree: its own branch is cut from it)
    els.branchPill = h("button", { type: "button", class: "pill menu-pill code-branch-pill code-fold", "aria-label": "Branch for this session", "aria-haspopup": "listbox", "aria-expanded": "false", hidden: true },
      svg(ICON.branch), h("span", { class: "menu-val", text: "" }), svg(ICON.chev));
    els.branchMenu = window.appShell.pillMenu(els.branchPill, {
      heading: "Branch",
      search: 8,
      options: [],
      value: "",
      note: branchNote,
      onSelect: (v) => { if (st.project) st.base[st.project] = v; paintBranch(); },
    });
    // attachments, permission mode, thinking effort, unfiltered adapter
    els.file = h("input", { type: "file", multiple: true, hidden: true });
    els.file.onchange = () => { addFiles([...els.file.files]); els.file.value = ""; };
    els.attach = h("label", { class: "icon-btn attach", "aria-label": "Attach files", "data-tooltip": "Attach files", html: ICON.clip }, els.file);
    els.files = h("div", { class: "attachments", hidden: true });
    els.modePill = h("button", { type: "button", class: "pill menu-pill code-mode-pill", "aria-label": "Permission mode", "aria-haspopup": "listbox", "aria-expanded": "false" },
      svg(ICON.shield), h("span", { class: "menu-val", text: "Manual" }), svg(ICON.chev));
    els.modeMenu = window.appShell.pillMenu(els.modePill, {
      heading: "Permission mode",
      top: permissionsToggles,
      options: MODES.map(([v, t, d]) => ({ value: v, label: t, desc: d, spicy: v === "full" })),
      value: DEFAULT_PREFS.mode,
      onSelect: (v) => setPrefs({ mode: v }),
    });
    els.effortPill = h("button", { type: "button", class: "pill menu-pill code-effort-pill code-fold", "aria-label": "Thinking level", "aria-haspopup": "listbox", "aria-expanded": "false" },
      svg(ICON.bulb), h("span", { class: "lbl", text: "Thinking" }), h("span", { class: "menu-val", text: "Max" }), svg(ICON.chev));
    els.effortMenu = window.appShell.pillMenu(els.effortPill, {
      heading: "Thinking",
      options: EFFORTS.map(([v, t, d]) => ({ value: v, label: t, desc: d })),
      value: DEFAULT_PREFS.effort,
      onSelect: (v) => setPrefs({ effort: v }),
    });
    els.unf = h("button", { type: "button", class: "pill toggle code-unf code-fold", "aria-pressed": "false", hidden: true }, h("span", { class: "knob", "aria-hidden": "true" }), "Unfiltered");
    els.unf.onclick = () => setPrefs({ unfiltered: els.unf.getAttribute("aria-pressed") !== "true" });
    els.modelPill = h("button", { type: "button", class: "pill menu-pill code-model-pill code-fold", "aria-label": "Model", "aria-haspopup": "listbox", "aria-expanded": "false", hidden: true },
      h("span", { class: "menu-val", text: "Model" }), svg(ICON.chev));
    els.modelMenu = window.appShell.pillMenu(els.modelPill, {
      heading: "Model",
      options: [],
      value: "",
      search: window.appShell.modelSearch || 6,   // the same search field as Chat's model menu
      onSelect: (v) => setPrefs({ model: v }),
    });
    // phones: Branch, Agent, Thinking, Model and Unfiltered fold into this one pill, which opens a sheet listing them
    // (code.css hides the folded pills at <= 860px; they stay in the DOM, so their menus and state work as ever)
    els.optsPill = h("button", { type: "button", class: "pill menu-pill code-opts-pill", "aria-label": "More options", "aria-haspopup": "listbox", "aria-expanded": "false", hidden: true },
      svg(ICON.sliders), h("span", { text: "Options" }), svg(ICON.chev));
    els.optsMenu = window.appShell.pillMenu(els.optsPill, { heading: "Options", top: optionsSheet, options: [] });
    els.suggest = h("div", { class: "code-suggest", hidden: true });
    els.form = h("form", { class: "composer", autocomplete: "off" },
      els.todos,
      els.pending,
      els.suggest,
      h("div", { class: "composer-bar" },
        h("div", { class: "tools" }, els.wherePill, els.branchPill, els.agentPill, els.modePill, els.optsPill, els.effortPill, els.modelPill, els.unf)),
      h("div", { class: "box" }, els.files, els.attach, els.input,
        h("div", { class: "box-actions" }, els.stopSend, els.send)));
    root.replaceChildren(els.banner, els.thread, els.queued, els.form);
    jump = window.JumpLatest?.attach(els.thread, { onJump: () => { following = true; } }) || null;
    els.input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    root.addEventListener("dragover", (e) => { if (e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
    root.addEventListener("drop", (e) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault(); e.stopPropagation(); addFiles([...e.dataTransfer.files]);
    });
    els.newBtn.onclick = () => newSession();
    els.input.addEventListener("input", () => { autosize(); paintSend(); saveDraftSoon(); });
    els.input.addEventListener("keydown", (e) => {
      // ArrowUp in an empty message box takes the last queued message back to edit (as in Chat)
      if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && window.Api?.settings?.defaults?.upArrowEditsQueue !== false
          && !els.input.value && !st.files.length && els.input.selectionStart === 0 && els.input.selectionEnd === 0) {
        const q = st.sid && queues.get(st.sid);
        if (q?.length) { e.preventDefault(); editQueued(q[q.length - 1]); return; }
      }
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover: hover)").matches) { e.preventDefault(); els.form.requestSubmit(); }
    });
    els.form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (st.sending || st.loading) return;
      // a reply is running: a draft queues for the next turn, an empty composer stops it
      if (st.busy) { hasDraft() ? queueDraft() : stop(); }
      else send();
    });
    window.Connectors?.attachSlash?.(els.input, els.form, {
      idPrefix: "code-slash",
      newDesc: "Start a new session",
      onNew: () => newSession(),
      disabled: () => !!(st.sid && st.final),
      extra: agentCommands,
    });
    window.Mentions?.attach(els.input, els.form, {
      idPrefix: "code-mention",
      slashMenuId: "code-slashMenu",
      project: () => st.project,
      disabled: () => !!(st.sid && st.final),
    });
  }
  // the pill row's fade (app.js keeps it in step while it scrolls): set it again whenever a pill changes width
  function paintRowEnd() {
    paintOpts();
    const t = els.form?.querySelector(".tools");
    if (t) requestAnimationFrame(() => {
      t.classList.toggle("scrolled", t.scrollLeft > 2);
      t.classList.toggle("at-end", t.scrollWidth - t.clientWidth - t.scrollLeft < 2);
    });
  }
  // The phone's "Options" sheet: one row per folded pill that is showing. A row opens that pill's own menu (a sheet
  // in turn); Unfiltered is a switch and flips in place.
  const FOLDED = [["Branch", () => els.branchPill], ["Agent", () => els.agentPill], ["Thinking", () => els.effortPill],
                  ["Model", () => els.modelPill], ["Unfiltered", () => els.unf]];
  const foldedShown = () => FOLDED.filter(([, p]) => p() && !p().hidden);
  function paintOpts() {
    if (!els.optsPill) return;
    els.optsPill.hidden = !foldedShown().length;
    els.optsPill.classList.toggle("on", !els.unf.hidden && els.unf.getAttribute("aria-pressed") === "true");
  }
  function optionsSheet({ close }) {
    const list = h("div", { class: "code-opts-list" });
    for (const [label, get] of foldedShown()) {
      const pill = get();
      const row = h("button", { type: "button", class: "pill-opt", role: "menuitem" });
      const desc = h("span", { class: "pill-opt-desc" });
      row.append(h("span", { class: "pill-opt-body" }, h("span", { class: "pill-opt-label", text: label }), desc));
      if (pill === els.unf) {
        const paint = () => { const on = pill.getAttribute("aria-pressed") === "true"; desc.textContent = on ? "On" : "Off"; row.setAttribute("aria-pressed", String(on)); };
        paint();
        row.onclick = () => { pill.click(); paint(); };
      } else {
        desc.textContent = pill.querySelector(".menu-val")?.textContent || "";
        row.onclick = () => { close(); setTimeout(() => pill.click(), 0); };   // after this click, or its menu closes again
        row.append(svg(ICON.chevron));
      }
      list.append(row);
    }
    return list;
  }
  function paintScrolled() { els.head.classList.toggle("scrolled", els.thread.scrollTop > 2); }
  function autosize() { els.input.style.height = "auto"; els.input.style.height = Math.min(els.input.scrollHeight, 220) + "px"; }

  // ---------------------------------------------------------------- state
  const savedPrefs = () => { try { return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem("code.prefs") || "{}") }; } catch { return { ...DEFAULT_PREFS }; } };
  const st = { prefs: savedPrefs(), base: {}, branches: {}, files: [], lora: false, cloning: [], maxMode: "full", agents: [], agent: null, sessAgent: null, final: false,
               epoch: "", started: false, up: null, projects: [], project: null, list: [], sid: null, es: null, lastN: 0, loading: false,
               items: [], tools: new Map(), busy: false, alive: true, trimmed: false, compacting: false, openSteps: new Set(), openOut: new Set(), sending: false,
               todos: [], status: "", todosOpen: false, turns: 0,
               groupBy: localStorage.getItem("code.groupBy") === "recent" ? "recent" : "repo",
               collapsed: new Set(JSON.parse(localStorage.getItem("code.collapsed") || "[]")) };
  let browseOk = false;   // whether the server can open the OS folder chooser (for "Add local folder…")
  // messages drafted while a reply is running, per session; sent in order once the session goes idle
  const queues = new Map();
  let flushBusy = false;    // a queued send is in flight; don't re-enter
  const queuePaused = new Set();
  let flushFailedAt = 0;    // last failed flush; back off briefly so a rejected prompt isn't retried in a loop
  let queuedSid = null;     // the session the queue strip was last drawn for
  let queuedSig = null;    // last painted queue signature; render() runs every frame, the strip must not rebuild needlessly

  // ---------------------------------------------------------------- device-local drafts and queues
  // What was typed but not sent survives a session switch and a reload. Both are kept on this device only,
  // as in Chat (app.js, "composer drafts"), and as text only: attachments are never written.
  //   DRAFT_KEY  { [slot]: { text, at } }  slot = the session's id, or "new" for the composer of a session that
  //              doesn't exist yet. at = last edit: untouched for 30 days it goes, and at most 100 stay.
  //   QUEUE_KEY  { [sid]: [{ id, text }] }  messages queued while a reply runs. A queued message that carries
  //              files stays in this page's memory only (files can't be stored); its row says so.
  const DRAFT_KEY = "shiel.codeDrafts.v1", QUEUE_KEY = "shiel.codeQueues.v1";
  const DRAFT_TTL = 30 * 864e5, DRAFT_MAX = 100, DRAFT_MAX_TEXT = 100000, QUEUE_MAX_SESSIONS = 50, QUEUE_MAX_ITEMS = 20;
  let drafts = {};          // slot -> { text, at }: this page's copy of DRAFT_KEY
  let draftSlot = null;     // the slot the composer currently belongs to
  // Pure: the drafts worth keeping at `now` (well-formed, not blank, not expired, the newest DRAFT_MAX).
  function pruneDrafts(all, now) {
    const keep = Object.entries(all && typeof all === "object" ? all : {})
      .filter(([, d]) => d && typeof d.text === "string" && typeof d.at === "number" && now - d.at < DRAFT_TTL)
      .map(([k, d]) => [k, { text: d.text.slice(0, DRAFT_MAX_TEXT), at: d.at }])
      .filter(([, d]) => d.text.trim())
      .sort((a, b) => b[1].at - a[1].at);
    return Object.fromEntries(keep.slice(0, DRAFT_MAX));
  }
  function loadDrafts() {
    try { drafts = pruneDrafts(JSON.parse(localStorage.getItem(DRAFT_KEY) || "{}"), Date.now()); } catch { drafts = {}; }
  }
  function storeDrafts() {
    drafts = pruneDrafts(drafts, Date.now());
    try {
      if (Object.keys(drafts).length) localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
      else localStorage.removeItem(DRAFT_KEY);
    } catch {}   // storage full or off: the draft still lives in this page
  }
  // Writes the composer into its slot now. Unchanged text keeps its date; an empty composer frees the slot.
  function saveDraft() {
    clearTimeout(saveDraft.t);
    if (!draftSlot || !els.input) return;
    const text = els.input.value.slice(0, DRAFT_MAX_TEXT), had = drafts[draftSlot];
    if (!text.trim()) { if (!had) return; delete drafts[draftSlot]; }
    else if (had?.text === text) return;
    else drafts[draftSlot] = { text, at: Date.now() };
    storeDrafts();
  }
  const saveDraftSoon = () => { clearTimeout(saveDraft.t); saveDraft.t = setTimeout(saveDraft, 400); };
  // Puts a slot's draft in the composer (empty when it has none), after saving what was there.
  function loadDraft(slot) {
    saveDraft();
    if (slot === draftSlot) return;
    draftSlot = slot;
    const text = drafts[slot]?.text || "";
    if (els.input.value !== text) els.input.value = text;
    autosize(); paintSend();
  }
  // A deleted session's draft goes with it; if the composer holds it, it isn't saved back on the way out.
  function dropDraft(slot) {
    if (draftSlot === slot) { clearTimeout(saveDraft.t); draftSlot = null; }
    if (drafts[slot]) { delete drafts[slot]; storeDrafts(); }
  }
  const hasSavedDraft = (sid) => !!drafts[sid] && sid !== st.sid;
  addEventListener("pagehide", saveDraft);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveDraft(); });
  // another tab changed a draft or a queue: take its copy (rows' labels follow), keeping this composer's own text
  addEventListener("storage", (e) => {
    if (e.key !== DRAFT_KEY && e.key !== QUEUE_KEY && e.key !== null) return;
    if (e.key !== QUEUE_KEY) { loadDrafts(); if (st.started) paintSessions(); }
  });
  // the queue: loaded once, written after every change
  function saveQueues() {
    try {
      const out = {};
      for (const [sid, arr] of [...queues].slice(-QUEUE_MAX_SESSIONS)) {
        // only text-only items: files can't be stored, and the text of an item that has files isn't sent without them
        const keep = arr.filter((x) => !x.files?.length && String(x.text || "").trim()).slice(0, QUEUE_MAX_ITEMS)
          .map((x) => ({ id: x.id, text: String(x.text).slice(0, DRAFT_MAX_TEXT) }));
        if (keep.length) out[sid] = keep;
      }
      if (Object.keys(out).length) localStorage.setItem(QUEUE_KEY, JSON.stringify(out));
      else localStorage.removeItem(QUEUE_KEY);
    } catch {}
  }
  loadDrafts();
  (function loadQueues() {
    try {
      const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || "{}");
      if (!raw || typeof raw !== "object") return;
      for (const [sid, arr] of Object.entries(raw)) {
        const items = (Array.isArray(arr) ? arr : []).filter((x) => x && typeof x.id === "string" && typeof x.text === "string" && x.text.trim())
          .map((x) => ({ id: x.id, text: x.text, files: [] }));
        if (items.length) queues.set(sid, items);
      }
    } catch {}
  })();

  function topSegmented(label, options, getVal, setVal) {
    const hint = h("div", { class: "pill-env-hint" });
    const seg = h("div", { class: "segmented pill-env", role: "radiogroup", "aria-label": label },
      ...options.map(([v, t]) => h("button", { type: "button", role: "radio", "data-v": v, "data-pm-focus": "", text: t, onclick: () => { setVal(v); paint(); } })));
    const paint = () => {
      const cur = getVal();
      for (const b of seg.children) { const on = b.dataset.v === cur; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; }
      hint.textContent = (options.find(([v]) => v === cur) || options[0])[2];
    };
    seg.addEventListener("keydown", (e) => {
      if (!["ArrowRight", "ArrowLeft"].includes(e.key)) return;
      e.preventDefault(); e.stopPropagation();
      const idx = options.findIndex(([v]) => v === getVal());
      const next = options[(idx + (e.key === "ArrowRight" ? 1 : options.length - 1)) % options.length][0];
      setVal(next); paint(); seg.querySelector('[aria-checked="true"]')?.focus();
    });
    paint();
    return h("div", { class: "pill-env-wrap" }, h("div", { class: "pill-env-label", text: label }), seg, hint);
  }

  // Local | Worktree for a new session, offered at the top of the repository menu; remembered in this browser,
  // for git projects only
  let envChoice = localStorage.getItem("code.env") === "worktree" ? "worktree" : "local";
  const canEnv = () => !st.sid && projectOf(st.project)?.git === true;
  function setEnv(v) { envChoice = v === "worktree" ? "worktree" : "local"; localStorage.setItem("code.env", envChoice); paintBranch(); }
  // Shiel server | This computer, offered at the top of the repository menu in the desktop app. Not a project choice:
  // it only changes where Code runs, then reloads into Code on the other side.
  const LOCATIONS = [["desktop", "This computer", "Runs agents on folders on this computer."],
                     ["server", "Shiel server", "Runs agents on the Shiel server."]];
  function locationPicker(close) {
    if (!document.body.classList.contains("shiel-desktop")) return null;
    return topSegmented("Run on", LOCATIONS, () => (localCode() ? "desktop" : "server"), (v) => {
      if ((v === "desktop") === localCode()) { close?.(); return; }
      localStorage.setItem("shiel.code.location", v);
      location.hash = "#code";
      location.reload();
    });
  }
  function whereTop({ close } = {}) {
    const nodes = [locationPicker(close), envPicker()].filter(Boolean);
    if (!nodes.length) return null;
    const frag = document.createDocumentFragment();
    frag.append(...nodes);
    return frag;
  }
  function envPicker() {
    if (!canEnv()) return null;
    return topSegmented("Work in", ENVS, () => envChoice, setEnv);
  }
  function permissionsToggles() {
    const caps = capsNow();
    if (!caps?.restricted && !caps?.sandbox) return null;
    const wrap = h("div", { class: "pill-env-wrap" });
    function add(label, hint, key, checked) {
      const input = h("input", { type: "checkbox", class: "switch", "data-pm-focus": "" });
      input.checked = checked;
      input.addEventListener("change", () => setPrefs({ [key]: input.checked }));
      wrap.append(h("label", { class: "switch-row" },
        h("span", { class: "switch-text" }, h("span", { text: label }), h("span", { class: "pill-env-hint", text: hint })), input));
    }
    if (caps.sandbox) add("Sandbox", "Limits access to files and the network. Changes apply on the next turn.", "sandbox", st.prefs.sandbox !== false);
    if (caps.restricted) add("Restricted tool scope", "Removes Bash and WebFetch, confines files to the workspace, and ignores project settings.", "restricted", !!st.prefs.restricted);
    return wrap;
  }

  // the branch picker: only for a new session in a git project
  const currentBranch = (p) => st.branches[p]?.current ?? projectOf(p)?.branch ?? null;
  const chosenBranch = (p) => st.base[p] || currentBranch(p);
  function branchNote() {
    const sel = chosenBranch(st.project), cur = currentBranch(st.project);
    if (!sel) return "";
    if (envChoice === "worktree") return `The worktree starts from ${sel}; your project folder stays as it is.`;
    return sel === cur ? `The session runs on ${sel}, the branch checked out now.` : `The project folder switches to ${sel} when the session starts. This needs a clean folder.`;
  }
  function paintBranch() {
    if (!els.branchPill) return;
    const p = st.project, on = canEnv();
    els.branchPill.hidden = !on;
    if (on) {
      const info = st.branches[p], cur = currentBranch(p), sel = chosenBranch(p);
      const names = info?.branches?.length ? info.branches : (cur ? [{ name: cur, remote: false }] : []);
      els.branchMenu.setOptions(names.map((b) => ({ value: b.name, label: b.name, title: b.name,
        desc: b.name === cur ? "Checked out now" : b.remote ? "On the remote only" : "" })));
      els.branchMenu.setValue(sel || "");
      els.branchPill.hidden = !names.length;
      // a fork glyph while a worktree is chosen: its own branch is cut from this one
      if (els.branchPill.dataset.env !== envChoice) els.branchPill.firstChild.replaceWith(svg(envChoice === "worktree" ? ICON.fork : ICON.branch));
      els.branchPill.dataset.env = envChoice;
    }
    paintRowEnd();
    paintGreetWhere();
  }
  // a project's branches, fetched when it is picked (and again after a session started, which may have moved them)
  async function loadBranches(p) {
    if (!p || projectOf(p)?.git !== true) return;
    try {
      const r = await api("GET", "/api/code/branches?project=" + encodeURIComponent(p));
      st.branches[p] = r;
      if (st.base[p] && !r.branches.some((b) => b.name === st.base[p])) delete st.base[p];
      if (p === st.project) paintBranch();
    } catch { /* the pill falls back to the branch the status listed */ }
  }

  async function start() {
    if (!st.started) {
      st.started = true; build(); paintPrefs(); window.Activity?.on(() => paintSessions());
      window.Browse?.available?.().then((v) => { browseOk = !!v; if (!st.sid) paintWhere(); }).catch(() => {});
    }
    await refreshStatus();
  }

  async function refreshStatus() {
    try {
      await ensureLocal();
      const s = await api("GET", "/api/code/status");
      st.up = s.up; st.host = s.host; st.projects = s.projects; st.cloning = s.cloning || [];
      st.people = s.people || []; st.me = s.me || null;
      st.maxMode = s.max_mode || "full";
      st.agents = s.agents || [];
      const savedAgent = localStorage.getItem("code.agent");
      if (!st.agents.some((a) => a.name === st.agent))
        st.agent = st.agents.some((a) => a.name === savedAgent) ? savedAgent : (s.agent || st.agents[0]?.name || null);
      paintAgent(); paintPrefs();
      const saved = localStorage.getItem("code.project");
      if (!st.project || !st.projects.some((p) => p.path === st.project))
        st.project = st.projects.find((p) => p.path === saved)?.path || st.projects[0]?.path || null;
      paintGroup(); paintWhere();
      banner(st.up ? null : "Code mode isn't running right now. It may still be starting.", "warn");
      if (st.up) await loadSessions(); else paintSessions();   // offline: the projects still show
    } catch (e) {
      if (e.status === 403) banner("Code mode isn't available for this account.", "warn");
      else banner(e.message);
    }
  }

  // the agent picker: only when there is a choice, and only before the session exists
  const agentOf = (name) => st.agents.find((a) => a.name === name);
  function paintAgent() {
    const many = st.agents.length > 1;
    els.agentMenu.setOptions(st.agents.map((a) => ({ value: a.name, label: a.label, desc: (a.support === "experimental" ? "Experimental · " : "") + (a.description || "") })));
    els.agentMenu.setValue(st.agent || "");
    els.agentPill.hidden = !many || !!st.sid;
    paintRowEnd();
  }
  // what the session (or the agent picked for a new one) can do
  function capsNow() { return agentOf(st.sid ? (st.sessAgent || st.agent) : st.agent)?.capabilities || null; }

  // kind: "warn" (signal: not ready yet) or the default, an error
  function banner(text, kind) {
    els.banner.hidden = !text;
    if (!text) return;
    els.banner.dataset.kind = kind || "error";
    els.banner.replaceChildren(svg(ICON.warn), h("span", { class: "code-banner-text", text }),
      h("button", { type: "button", class: "code-retry", text: "Retry", onclick: refreshStatus }));
  }

  // Shiel Desktop's script is added after this one: once it has loaded, the menu can offer "Add local folder…"
  addEventListener("load", () => { if (window.ShielDesktop?.pickFolder && els.whereMenu) paintWhere(); });
  const projectOf = (path) => st.projects.find((p) => p.path === path);
  // the pill has little room: the name without its owner; the menu and the tooltip carry the whole thing
  // a name someone gave the project (p.label) wins; ownName is what it is called without one
  const shortRepo = (p) => p.label || (p.self ? p.name : (p.repo || p.name).split("/").pop());
  const ownName = (p) => p.self ? `${p.name} (this app)` : (p.repo || p.name);
  const repoLabel = (p) => p ? (p.label || ownName(p)) : "";
  function paintGroup() {
    els.group.replaceChildren(...[["repo", "Repos"], ["recent", "Recent"]].map(([v, t]) => {
      const on = st.groupBy === v;
      const b = h("button", { type: "button", class: "mode-btn", role: "radio", "aria-checked": String(on), tabindex: on ? "0" : "-1", text: t });
      b.onclick = () => setGroup(v);
      return b;
    }));
  }
  function setGroup(v) {
    st.groupBy = v; localStorage.setItem("code.groupBy", v);
    paintGroup(); paintSessions();
  }
  function paintGreeting(detail) {
    if (!els.emptyTitle) return;
    // the shell's Code greeting: its line is always Normal's, never Unfiltered's
    const g = detail?.code || window.appShell?.codeGreeting?.() || { title: "What are you working on?", sub: "" };
    els.emptyTitle.textContent = g.title || "What are you working on?";
    els.emptyText.textContent = st.up && !st.projects.length
      ? "No projects configured yet. Add a local folder in Settings → Code, or select “Add GitHub repo…” below."
      : (g.sub || "");
    els.emptyText.hidden = !els.emptyText.textContent;
    paintGreetWhere();
    paintCodeStarters();
  }
  // the repository (and branch) a new session starts in; a tap opens the composer's repository menu
  function paintGreetWhere() {
    if (!els.emptyWhere) return;
    const p = projectOf(st.project);
    els.emptyWhere.hidden = !p;
    if (!p) return;
    // the branch the composer's branch pill shows, and only a name it knows (a stale saved choice shows none)
    const known = new Set((st.branches[st.project]?.branches || []).map((b) => b.name));
    const cur = currentBranch(st.project), sel = chosenBranch(st.project);
    const ok = (b) => typeof b === "string" && b && b !== "null" && (known.has(b) || b === cur);
    const branch = p.git === true ? (ok(sel) ? sel : ok(cur) ? cur : "") : "";
    els.emptyWhere.setAttribute("aria-label", `Repository: ${repoLabel(p)}${branch ? `, branch ${branch}` : ""}. Change repository`);
    els.emptyWhere.replaceChildren(svg(ICON.repo), h("span", { class: "greet-where-repo", text: repoLabel(p) }),
      ...(branch ? [h("span", { class: "greet-where-branch" }, svg(ICON.branch), h("code", { text: branch }))] : []),
      svg(ICON.chev));
  }
  // Ways to start a session: a tap fills the message box to finish; nothing is sent. With no project
  // yet, the ways to add one instead.
  const CODE_STARTERS = [
    ["Explain this project", "Give me a short tour of this project: what it does, how it is laid out, and where to start reading."],
    ["Fix a bug", "Find and fix this bug. What happens, and what should happen instead: "],
    ["Review my changes", "Review my uncommitted changes. Point out bugs and anything risky before I commit.", (p) => p?.git === true],
    ["Write tests", "Write tests for "],
    ["Plan a feature", "Plan this feature before changing any code. Ask what you need to know first. The feature: "],
  ];
  let codeStartersFor = null;
  function paintCodeStarters() {
    if (!els.emptyStarters) return;
    const p = projectOf(st.project);
    const none = st.up && !st.projects.length;
    const folder = !!(window.ShielDesktop?.pickFolder || browseOk);
    const key = none ? `none|${folder}` : `p|${p?.git === true}`;
    if (codeStartersFor === key) return;
    codeStartersFor = key;
    els.emptyStarters.scrollLeft = 0;
    const b = (label, run) => h("button", { type: "button", class: "btn-quiet small", text: label, onclick: run });
    els.emptyStarters.replaceChildren(...(none
      ? [b("Add GitHub repo", () => addRepo()), folder ? b("Add local folder", () => addFolder()) : null]
      : CODE_STARTERS.filter(([, , ok]) => !ok || ok(p)).map(([label, text]) => b(label, () => window.CodeView.prefill(text)))));
  }
  // the sessions touched last, newest first, across projects
  function paintGreetRecent() {
    if (!els.emptyRecent || !window.GreetHome) return;
    const many = st.projects.length > 1;
    const items = st.list
      .filter((s) => !(s.archived > 0) && s.id !== st.sid)
      .map((s) => ({ s, at: Date.parse(s.updatedAt) || 0 }))
      .sort((a, b) => b.at - a.at)
      .slice(0, 3)
      .map(({ s, at }) => ({
        id: s.id, title: s.title || "New session", href: "#code=" + s.id, at, kind: "session",
        sub: many ? shortRepo(projectOf(s.project) || { name: base(s.project) }) : "",
        mark: window.Activity?.mark("code:" + s.id) || (s.busy && !window.Activity?.get("code:" + s.id) ? "running" : null),
        onOpen: () => { nav("code=" + s.id); open(s.id); },
      }));
    window.GreetHome.recent(els.emptyRecent, { items, allLabel: "All sessions", onAll: () => window.appShell?.openDrawer() });
  }
  function paintWhere() {
    const opts = st.projects.length
      ? st.projects.map((p) => ({ value: p.path, label: repoLabel(p), shortLabel: shortRepo(p), desc: tidyPath(p.path), title: p.path }))
      : [{ value: "", label: "No repository", disabled: true }];
    if (!st.sid) {
      opts.push({ separator: true }, { value: ADD_REPO, label: "Add GitHub repo…", action: true });
      if (window.ShielDesktop?.pickFolder || browseOk) opts.push({ value: ADD_FOLDER, label: "Add local folder…", action: true });
    }
    els.whereMenu.setOptions(opts);
    els.whereMenu.setValue(st.project || "");
    els.whereMenu.setDisabled(!!st.sid);   // a session stays in the repo it started in
    const p = projectOf(st.project);
    paintBranch();
    if (!st.sid && p?.git === true && !st.branches[p.path]) loadBranches(p.path);
    paintGreeting();
    paintHead();
  }
  function paintHead() {
    const p = st.sid ? projectOf(st.project) : null;
    els.head.hidden = !p;
    if (!p) return;
    els.headRepo.textContent = st.list.find((x) => x.id === st.sid)?.title || "New session";   // the session's name; the repo is in the sidebar and the path chip
    const wt = st.sessEnv?.kind === "worktree", branch = (wt && st.sessEnv.branch) || p.branch;
    els.headEnv.hidden = !wt;
    els.headBranch.hidden = !branch;
    els.headBranch.replaceChildren(svg(ICON.branch), h("span", { text: branch || "" }));
    els.headBranch.title = branch ? `Branch ${branch}${wt ? " (worktree)" : ""}` : "";
    els.headPath.textContent = tidyPath(p.path);
    els.headPath.title = p.container ? `GitHub repo in a server cache folder: ${p.path}` : p.path;
    const mode = MODES.find(([v]) => v === st.prefs.mode) || MODES[0];
    els.headMode.textContent = mode[1]; els.headMode.title = mode[2];
    els.headMode.classList.toggle("signal", st.prefs.mode === "full");
    els.headUnf.hidden = !st.prefs.unfiltered;
    els.headBusy.hidden = !st.busy;
    els.headEnded.hidden = st.alive !== false || st.busy;
    const a = agentOf(st.sessAgent);
    els.headAgent.hidden = st.agents.length < 2 || !a;
    els.headAgent.textContent = a?.label || "";
    els.headAgent.title = a ? `This session runs on ${a.label}` : "";
    const pr = st.protection;
    els.headProt.hidden = !pr;
    if (pr) {
      els.headProt.textContent = pr.on ? "Protected" : "Not protected";
      els.headProt.classList.toggle("ok", !!pr.on); els.headProt.classList.toggle("signal", !pr.on);
      els.headProtWhy.textContent = pr.detail;
    } else els.headProtWhy.hidden = true;
    if (st.sid) emitCode("state");   // the side panel shows the warnings the header no longer does
  }

  // ---------------------------------------------------------------- session settings
  // modes above the account's highest one (set by an admin) aren't offered; the server holds to it too
  const rank = (m) => Math.max(0, MODES.findIndex(([v]) => v === m));
  function paintSuggest() {
    if (!els.suggest) return;
    const text = st.suggestion;
    const show = !!(text && !st.busy && !els.pending?.childNodes?.length && capsNow()?.suggestions);
    els.suggest.hidden = !show;
    if (!show) { els.suggest.replaceChildren(); return; }
    const btn = h("button", { type: "button", class: "code-suggest-btn", text: text });
    btn.onclick = () => {
      st.suggestion = null;
      paintSuggest();
      els.input.value = text;
      autosize();
      paintSend();
      els.input.focus();
    };
    els.suggest.replaceChildren(btn);
  }
  function paintPrefs() {
    const p = st.prefs;
    const caps = capsNow();
    if (rank(p.mode) > rank(st.maxMode)) p.mode = st.maxMode;
    if (p.mode === "plan" && caps && !caps.plan) p.mode = "manual";
    els.modeMenu.setOptions(MODES.filter(([v]) => rank(v) <= rank(st.maxMode) && (v !== "plan" || !!caps?.plan))
      .map(([v, t, d]) => ({ value: v, label: t, desc: d, spicy: v === "full" })));
    const effAllowed = caps?.options?.effort;
    const effOpts = effAllowed ? EFFORTS.filter(([v]) => effAllowed.includes(v)) : EFFORTS;
    els.effortMenu.setOptions(effOpts.map(([v, t, d]) => ({ value: v, label: t, desc: d })));
    const effVal = effOpts.some(([v]) => v === p.effort) ? p.effort : (effOpts[effOpts.length - 1]?.[0] || p.effort);
    els.modeMenu.setValue(p.mode); els.effortMenu.setValue(effVal);
    if (caps?.restricted && p.restricted) {
      const m = MODES.find(([v]) => v === p.mode);
      const val = els.modePill.querySelector(".menu-val");
      if (m && val) val.textContent = `${m[1]} · Restricted`;
    }
    els.modePill.classList.toggle("spicy", p.mode === "full");
    // what the agent can't do isn't offered (no attachments, thinking levels or model switch)
    els.attach.hidden = !!caps && !caps.images;
    els.effortPill.hidden = !!caps && !effAllowed;
    const curAgent = agentOf(st.sid ? (st.sessAgent || st.agent) : st.agent);
    const models = curAgent?.models || [];
    els.modelPill.hidden = !(caps?.models && models.length > 1);
    if (!els.modelPill.hidden) {
      // the same rows as Chat's model menu (names, load state, where a provider's model goes)
      els.modelMenu.setOptions(window.appShell.modelOptions ? window.appShell.modelOptions(models)
        : models.map((m) => ({ value: m, label: m })));
      els.modelMenu.setValue(p.model && models.includes(p.model) ? p.model : models[0]);
    }
    const supportsUnf = caps ? (caps.models && caps.unfiltered !== false) : true;
    els.unf.hidden = (!st.lora && !p.unfiltered) || !supportsUnf;
    els.unf.setAttribute("aria-pressed", String(!!p.unfiltered));
    paintHead(); paintSuggest(); paintRowEnd();
  }
  async function setPrefs(patch) {
    const before = st.prefs;
    st.prefs = { ...st.prefs, ...patch };
    localStorage.setItem("code.prefs", JSON.stringify(st.prefs));   // new sessions start like the last one
    paintPrefs();
    if (!st.sid) return;
    try {
      const r = await api("POST", `/api/code/sessions/${encodeURIComponent(st.sid)}/settings`, { ...patch, project: st.project });
      st.prefs = { ...st.prefs, ...r.prefs }; paintPrefs();
    } catch (e) { st.prefs = before; paintPrefs(); toast(e.message, { error: true }); }
  }

  // ---------------------------------------------------------------- GitHub repos
  const REPO_RE = /^(?:https?:\/\/(?:www\.)?github\.com\/)?[\w.-]+\/[\w.-]+/i;
  // The repo picker: the repositories of the connected GitHub account, searchable, with a typed
  // owner/name (or github.com link) as the way in for anything else. Resolves to the repo or null.
  function pickRepo() {
    return new Promise((resolve) => {
      const have = new Set(st.projects.filter((p) => p.container).map((p) => (p.repo || "").toLowerCase()));
      const d = h("dialog", { class: "dlg dlg-pick", "aria-label": "Add GitHub repo" });
      const search = h("input", { type: "text", placeholder: "Search your repositories, or enter owner/name", autocomplete: "off", autocapitalize: "off", spellcheck: "false", "aria-label": "Search repositories" });
      const list = h("ul", { class: "dlg-list", role: "listbox", "aria-label": "Repositories" });
      const note = h("p", { class: "dlg-msg dlg-note" });
      const cancel = h("button", { type: "button", class: "btn-quiet", text: "Cancel" });
      const connect = h("button", { type: "button", class: "btn", text: "Connect GitHub", hidden: true });
      d.append(h("form", { class: "dlg-card", method: "dialog" },
        h("h2", { class: "dlg-title", text: "Add GitHub repo" }),
        h("p", { class: "dlg-msg", text: localCode()
          ? "Cloned on this computer. Private repositories require GitHub credentials configured on this computer."
          : "Cloned into a cache folder on the Shiel server. The folder is not an isolated computer." }),
        h("label", { class: "field" }, search), note, list,
        h("div", { class: "btn-row dlg-acts" }, connect, cancel)));
      let repos = [], done = false;
      const finish = (v) => { if (done) return; done = true; resolve(v); window.Anim ? Anim.closeDialog(d, "modal").then(() => d.remove()) : (d.close(), d.remove()); };
      const rel = (iso) => { const t = Date.parse(iso); if (!t) return ""; const days = Math.floor((Date.now() - t) / 864e5);
        return days < 1 ? "today" : days < 31 ? `${days}d ago` : days < 365 ? `${Math.floor(days / 30)}mo ago` : `${Math.floor(days / 365)}y ago`; };
      function paint() {
        const q = search.value.trim().toLowerCase();
        const rows = repos.filter((r) => !q || r.name.toLowerCase().includes(q) || r.description.toLowerCase().includes(q));
        const items = rows.map((r) => {
          const added = have.has(r.name.toLowerCase());
          const li = h("li", { role: "option", class: "dlg-item" + (added ? " off" : ""), "aria-disabled": String(added), tabindex: added ? "-1" : "0" },
            h("span", { class: "dlg-item-main" },
              h("span", { class: "dlg-item-name", text: r.name }),
              r.private ? h("span", { class: "tag", text: "Private" }) : null,
              added ? h("span", { class: "tag", text: "Added" }) : null),
            h("span", { class: "dlg-item-meta", text: [r.description, r.language, rel(r.pushed_at)].filter(Boolean).join(" · ") }));
          if (!added) { const pick = () => finish(r.name); li.onclick = pick; li.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } }; }
          return li;
        });
        const typed = search.value.trim();
        if (typed && REPO_RE.test(typed) && !rows.some((r) => r.name.toLowerCase() === typed.toLowerCase())) {
          const li = h("li", { role: "option", class: "dlg-item", tabindex: "0" },
            h("span", { class: "dlg-item-main" }, h("span", { class: "dlg-item-name", text: `Clone ${typed}` })),
            h("span", { class: "dlg-item-meta", text: "Not in your list: a public repository, or one you type in full" }));
          const pick = () => finish(typed); li.onclick = pick; li.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); pick(); } };
          items.push(li);
        }
        list.replaceChildren(...items);
        list.hidden = !items.length;
      }
      search.addEventListener("input", paint);
      search.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); list.querySelector('.dlg-item:not(.off)')?.click(); }
        else if (e.key === "ArrowDown") { e.preventDefault(); list.querySelector('.dlg-item:not(.off)')?.focus(); }
      });
      list.addEventListener("keydown", (e) => {
        const cur = document.activeElement.closest?.(".dlg-item"); if (!cur) return;
        const next = e.key === "ArrowDown" ? cur.nextElementSibling : e.key === "ArrowUp" ? cur.previousElementSibling : null;
        if (e.key === "ArrowUp" && !next) { e.preventDefault(); search.focus(); }
        else if (next) { e.preventDefault(); next.focus(); }
      });
      cancel.onclick = () => finish(null);
      connect.onclick = () => { finish(null); window.Connectors?.open("apps"); };
      d.addEventListener("cancel", (e) => { e.preventDefault(); finish(null); });
      Dialog.backdrop(d, () => finish(null));
      // a phone's keyboard would cover the list it's about to show: there the field waits for a tap
      // (showModal focuses the field by itself: the dialog takes the focus instead)
      document.body.append(d);
      if (window.Anim) { Anim.guardDialog(d, "modal"); Anim.openDialog(d, "modal"); } else d.showModal();
      if (!matchMedia("(pointer: coarse)").matches) search.focus(); else { d.tabIndex = -1; d.focus(); }
      note.textContent = "Loading your repositories…";
      api("GET", "/api/connectors/github/repos").then((r) => {
        if (done) return;
        repos = r.repos || [];
        if (!r.connected) { note.textContent = "Connect GitHub to pick from your repositories. You can still enter owner/name above."; connect.hidden = false; }
        else note.textContent = repos.length ? "" : "No repositories found on this GitHub account.";
        paint();
      }).catch((e) => { if (!done) { note.textContent = e.message; paint(); } });
    });
  }

  async function addRepo() {
    const repo = await pickRepo();
    if (!repo) return;
    try {
      const r = await api("POST", "/api/code/repos", { repo });
      toast(`Cloning ${r.repo}…`);
      watchClones(r.repo);
    } catch (e) { toast(e.message, { error: true }); }
  }

  // Choose a folder on this computer for Code mode to work in. Uses the Shiel Desktop picker when
  // available; otherwise falls back to the server's OS file chooser (Browse).
  async function addFolder() {
    let pick;
    if (window.ShielDesktop?.pickFolder) {
      try { pick = await window.ShielDesktop.pickFolder(); }
      catch (e) { toast(e.message, { error: true }); return; }
      if (!pick) return;
      const host = (s) => String(s || "").toLowerCase().replace(/\.local$/, "").split(".")[0];
      if (!pick.loopback && st.host && pick.hostname && host(st.host) !== host(pick.hostname)) {
        const ok = await Dialog.confirm(`Code mode runs on ${st.host}, not on this computer, so it can't open ${pick.path} unless that folder exists there too. Add it anyway?`,
          { title: "Folder is on this computer", ok: "Add anyway" });
        if (!ok) return;
      }
    } else {
      try { pick = { path: await window.Browse.pick({ kind: "folder", title: "Choose a folder for Code mode" }) }; }
      catch (e) { toast(e.message, { error: true }); return; }
      if (!pick?.path) return;
    }
    const cur = st.projects.filter((p) => !p.container && !p.self).map((p) => p.path);
    if (cur.includes(pick.path)) { st.project = pick.path; localStorage.setItem("code.project", pick.path); paintWhere(); toast("That folder is already added."); return; }
    try {
      await ensureLocal();   // the desktop's local Code service may have stopped since the page loaded
      const r = await api("PUT", "/api/code/projects", { projects: [...cur, pick.path] });
      const s = await api("GET", "/api/code/status");
      st.projects = s.projects; st.cloning = s.cloning || [];
      const added = (r.projects || []).find((p) => !cur.includes(p)) || pick.path;
      const p = st.projects.find((x) => x.path === added) || st.projects.find((x) => x.path === pick.path);
      if (p) { st.project = p.path; localStorage.setItem("code.project", p.path); }
      paintWhere(); paintSessions();
      toast(`${p ? repoLabel(p) : "Folder"} is added.`);
    } catch (e) { toast(e.message, { error: true }); }
  }
  async function watchClones(want) {
    for (let i = 0; i < 450; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      let s; try { s = await api("GET", "/api/code/status"); } catch { continue; }
      st.projects = s.projects; st.cloning = s.cloning || [];
      const job = st.cloning.find((j) => j.repo === want);
      paintSessions();
      if (job?.state === "cloning") continue;
      if (job?.state === "error") { toast(`Couldn't clone ${want}: ${job.error}`, { error: true }); return; }
      const p = st.projects.find((x) => x.container && (x.repo || "").toLowerCase() === want.toLowerCase());
      if (p && !st.sid) { st.project = p.path; localStorage.setItem("code.project", p.path); }
      paintWhere(); paintSessions();
      if (p) toast(`${want} is ready.`);
      return;
    }
  }

  // ---------------------------------------------------------------- attachments
  function kindOf(f) { return f.type.startsWith("image/") || /\.(heic|heif|webp|png|jpe?g|gif)$/i.test(f.name) ? "image" : "document"; }
  async function downscale(file, max) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/jpeg", 0.86));
  }
  function addFiles(files) {
    for (const f of files) {
      const a = { key: Math.random().toString(36).slice(2), kind: kindOf(f), name: f.name || "Pasted image.jpg", state: "ready", blob: f, type: f.type };
      st.files.push(a);
      if (a.kind === "image") {
        a.state = "uploading"; a.progress = "Preparing…";
        downscale(f, 1536).then((b) => { a.blob = b; a.type = "image/jpeg"; a.name = a.name.replace(/\.[^.]+$/, "") + ".jpg"; })
          .catch(() => {})
          .finally(() => {
            a.preview = URL.createObjectURL(a.blob);
            a.state = a.blob.size > MAX_FILE ? "error" : "ready"; a.error = "Larger than 8 MB";
            paintFiles(); paintSend();
          });
      } else if (f.size > MAX_FILE) { a.state = "error"; a.error = "Larger than 8 MB"; }
      else a.file = { size: f.size };
    }
    paintFiles(); paintSend();
  }
  function paintFiles() {
    els.files.hidden = !st.files.length;
    els.files.replaceChildren(...st.files.map((a) => window.Media.attachmentChip(a, () => {
      if (a.preview) URL.revokeObjectURL(a.preview);
      st.files = st.files.filter((x) => x !== a); paintFiles(); paintSend();
    })));
  }
  async function uploadFiles(sid, files = st.files, project = st.project) {
    const ids = [];
    for (const a of files) {
      a.state = "uploading"; a.progress = "Uploading…"; paintFiles();
      let r, data = null;
      try {
        r = await fetch(codePath(`/api/code/sessions/${encodeURIComponent(sid)}/attachments`), { method: "POST", body: a.blob,
          headers: { "Content-Type": a.type || "application/octet-stream", "X-File-Name": encodeURIComponent(a.name),
                     "X-Code-Project": encodeURIComponent(project || "") } });
        try { data = await r.json(); } catch {}
      } catch { r = null; }
      if (!r?.ok) { a.state = "error"; a.error = data?.error || "Couldn't upload"; paintFiles(); throw new Error(`${a.name}: ${a.error}`); }
      a.state = "ready"; ids.push(data.attachmentId);
    }
    paintFiles();
    return ids;
  }

  async function loadSessions() {
    await refreshList();
    const want = location.hash.match(/^#code=([\w-]+)/)?.[1];
    if (want) open(want);
    else if (!st.sid) showEmpty();
  }

  async function refreshList() {
    try {
      const r = await api("GET", "/api/code/sessions?project=all");
      st.list = r.sessions || [];
    } catch (e) { banner(e.message); }
    paintSessions();
    paintHead();   // a rename or an automatic title changes the header
  }

  const OFFLINE_NONE = "Sessions will show when Code mode is running.";
  function paintSessions() {
    const q = els.search.value.trim().toLowerCase();
    const shown = st.list.filter((s) => !(s.archived > 0)).filter((s) => !q || (s.title || "").toLowerCase().includes(q) || [repoLabel(projectOf(s.project)), projectOf(s.project)?.repo || ""].some((n) => n.toLowerCase().includes(q)));
    const out = st.groupBy === "repo" ? byRepo(shown, q) : byDate(shown);
    out.push(...(msgSearch?.nodes({
      accept: (r) => { const s = st.list.find((x) => x.id === r.id); return !!s && !(s.archived > 0) && !shown.includes(s); },
      pick: (r) => { window.appShell?.closeDrawer(); nav("code=" + r.id); open(r.id); },
    }) || []));
    if (!out.length) out.push(h("p", { class: "chat-none code-none", text: q ? "No sessions match."
      : !st.projects.length ? "No projects yet. Add a folder in Settings, under Code, or a GitHub repo from the repository menu. Projects others share with you appear here too."
      : st.up === false ? OFFLINE_NONE
      : "No sessions yet. Start one with New session; it will appear here." }));
    els.list.replaceChildren(...out);
    sel?.paint();
    paintGreetRecent();
  }
  function byRepo(shown, q) {
    const out = [];
    for (const j of st.cloning || []) {
      const failed = j.state === "error";
      // a failed clone says why on a line of its own: a tooltip can't be reached by touch
      out.push(h("div", { class: "code-repo" + (failed ? " failed" : "") }, h("span", { class: "code-repo-toggle code-cloning" },
        h("span", { class: failed ? "code-clone-mark" : "door sm live", "aria-hidden": "true" }),
        h("span", { class: "code-repo-name" + (failed ? "" : " live-text"), text: j.repo }),
        h("span", { class: "code-repo-branch", text: failed ? "couldn't clone" : "cloning…" })),
        failed && j.error ? h("p", { class: "code-clone-why", text: String(j.error).trim() }) : null));
    }
    for (const p of st.projects) {
      const items = shown.filter((s) => s.project === p.path).sort((a, b) => !!b.pinned - !!a.pinned);
      if (q && !items.length) continue;
      const closed = st.collapsed.has(p.path) && !q;
      const toggle = h("button", { type: "button", class: "code-repo-toggle", "aria-expanded": String(!closed) });
      toggle.append(h("span", { class: "code-repo-name", text: repoLabel(p) }));
      // who can use it: people when others can too; a private project shows nothing
      const shared = p.self || (p.shared || []).length > 0;
      if (shared) toggle.append(h("span", { class: "code-repo-who", html: ICON.people, title: `Who can use it: ${p.who || ""}` },
        h("span", { class: "sr-only", text: `, ${p.who || ""}` })));
      toggle.append(svg(ICON.chevron));
      toggle.onclick = () => {
        if (st.collapsed.has(p.path)) st.collapsed.delete(p.path); else st.collapsed.add(p.path);
        localStorage.setItem("code.collapsed", JSON.stringify([...st.collapsed]));
        paintSessions();
      };
      const add = h("button", { type: "button", class: "code-repo-add", html: ICON.plus, "aria-label": `New session in ${repoLabel(p)}`, "data-tooltip": "New session" });
      add.onclick = () => newSession(p.path);
      const row = h("div", { class: "code-repo" + (closed ? " closed" : "") }, toggle);
      if (p.rename || p.manage) {
        const more = h("button", { type: "button", class: "code-repo-add", html: ICON.more,
          "aria-label": `More for ${repoLabel(p)}`, "data-tooltip": "More", "aria-haspopup": "menu" });
        more.onclick = (e) => { const r = more.getBoundingClientRect(); projectMenu(p, { x: r.right - 200, y: r.bottom + 4, keyboard: !e.detail }); };
        row.addEventListener("contextmenu", (e) => { e.preventDefault(); projectMenu(p, { x: e.clientX, y: e.clientY }); });
        row.append(more);
      }
      row.append(add);
      out.push(row);
      if (st.sharing === p.path && p.manage) out.push(sharePanel(p));
      if (closed) continue;
      if (!items.length) out.push(h("p", { class: "chat-none code-repo-none", text: st.up === false ? OFFLINE_NONE : "No sessions yet." }));
      for (const s of items) out.push(sessionRow(s, false));
    }
    return out;
  }
  function projectMenu(p, at) {
    window.ContextMenu.show(at, [
      p.rename ? { label: "Rename", key: "R", icon: ICON.rename, run: () => renameProject(p) } : null,
      p.manage ? { label: st.sharing === p.path ? "Close sharing" : "Share", key: "S", icon: ICON.people, run: () => {
        const open = st.sharing !== p.path;
        st.sharing = open ? p.path : null; paintSessions();
        if (open) els.list.querySelector(".code-share [aria-checked=\"true\"]")?.focus();
      } } : null,
    ], { label: repoLabel(p) });
  }
  // only how Shiel shows it: the folder and the GitHub repo keep their names
  async function renameProject(p) {
    const name = await Dialog.prompt({ title: "Rename project", label: "Display name", ok: "Rename", value: p.label || "",
                                       placeholder: ownName(p), hint: `Leave blank to use ${ownName(p)}. The folder isn't renamed.`,
                                       validate: (v) => v.length > 80 ? "Use 80 characters or fewer." : "" });
    if (name == null || name === (p.label || "")) return;
    try {
      const r = await api("PUT", "/api/code/projects/name", { path: p.path, name });
      const cur = projectOf(p.path);
      if (cur) cur.label = r.label;
      paintWhere(); paintSessions();
    } catch (e) { toast(e.message, { error: true }); }
  }
  // who may use a project: only me, everyone, or people I pick (inline, under the project's row)
  function sharePanel(p) {
    const name = `share-${Math.abs([...p.path].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 7))}`;
    const cur = (p.shared || []).includes("*") ? "everyone" : (p.shared || []).length ? "people" : "private";
    const people = st.people || [];
    const picked = new Set((p.shared || []).filter((x) => x !== "*"));
    const box = h("div", { class: "code-share", role: "group", "aria-label": `Who can use ${repoLabel(p)}` });
    const choice = h("div", { class: "segmented code-share-choice", role: "radiogroup", "aria-label": "Who can use it" });
    const list = h("div", { class: "code-share-people" });
    let mode = cur;
    const paint = () => {
      for (const b of choice.children) { const on = b.dataset.v === mode; b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1; }
      list.hidden = mode !== "people";
    };
    for (const [v, t] of [["private", p.owner && p.owner !== st.me ? "Owner only" : "Only me"], ["everyone", "Everyone"], ["people", "People…"]]) {
      const b = h("button", { type: "button", role: "radio", "data-v": v, text: t });
      b.onclick = () => { mode = v; paint(); };
      choice.append(b);
    }
    choice.addEventListener("keydown", (e) => {
      if (!["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"].includes(e.key)) return;
      e.preventDefault();
      const vs = ["private", "everyone", "people"], i = vs.indexOf(mode);
      mode = vs[(i + (e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : 2)) % 3]; paint();
      choice.querySelector('[aria-checked="true"]')?.focus();
    });
    if (!people.length) list.append(h("p", { class: "field-hint", text: "No one else uses Code mode yet. An admin adds people in Settings." }));
    for (const who of people) {
      const cb = h("input", { type: "checkbox" }); cb.checked = picked.has(who);
      cb.onchange = () => { if (cb.checked) picked.add(who); else picked.delete(who); };
      list.append(h("label", { class: "code-share-person" }, cb, h("span", { text: who })));
    }
    const save = h("button", { type: "button", class: "btn btn-primary small", text: "Save" });
    const cancel = h("button", { type: "button", class: "btn btn-quiet small", text: "Cancel" });
    cancel.onclick = () => { st.sharing = null; paintSessions(); };
    save.onclick = async () => {
      save.disabled = true;
      const shared = mode === "people" ? [...picked] : mode;
      try {
        const r = await api("PUT", "/api/code/projects/access", { path: p.path, shared });
        toast(`${repoLabel(p)}: ${r.who}.`);
        st.sharing = null; await refreshStatus();
      } catch (e) { toast(e.message, { error: true }); save.disabled = false; }
    };
    box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); cancel.click(); } });
    box.append(choice, list, h("p", { class: "field-hint", text: "People you share with start their own sessions here. They never see yours." }),
      h("div", { class: "btn-row" }, save, cancel));
    paint();
    return box;
  }
  function byDate(shown) {
    const now = Date.now(), day = 864e5;
    const groups = [["Pinned", []], ["Today", []], ["Previous 7 days", []], ["Older", []]];
    for (const s of shown) {
      const age = now - (Date.parse(s.updatedAt) || now);
      groups[s.pinned ? 0 : age < day ? 1 : age < 7 * day ? 2 : 3][1].push(s);
    }
    const out = [];
    for (const [label, items] of groups) {
      if (!items.length) continue;
      out.push(h("div", { class: "chat-group", text: label }));
      for (const s of items) out.push(sessionRow(s, st.projects.length > 1));
    }
    return out;
  }
  function sessionRow(s, withRepo) {
    const active = s.id === st.sid;
    const row = h("div", { class: "chat-item" + (active ? " active" : "") + (withRepo ? "" : " code-in-repo") + (s.pinned ? " pinned" : ""), "data-id": s.id });
    const a = h("a", { href: "#code=" + s.id, "aria-current": active ? "page" : null });
    a.onclick = (e) => {
      if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      window.appShell?.closeDrawer();
      nav("code=" + s.id);
      open(s.id);
    };
    a.append(h("span", { class: "code-row-title", text: s.title || "New session" }));
    if (withRepo) a.append(h("span", { class: "code-row-repo", text: repoLabel(projectOf(s.project)) }));
    if (hasSavedDraft(s.id)) a.append(h("span", { class: "tag chat-draft", text: "Draft" }));   // unsent words, kept per session
    const del = h("button", { type: "button", html: ICON.trash, "aria-label": `Delete "${s.title || "New session"}"`, "data-tooltip": "Delete" });
    del.onclick = () => deleteSessions([s.id]);
    // touch screens have no hover: a "more" button opens the row's tools in place, as in the chat list
    const more = h("button", { type: "button", class: "chat-more", html: ICON.more,
      "aria-label": `More for "${s.title || "New session"}"`, "data-tooltip": "More" });
    more.setAttribute("aria-haspopup", "menu");
    more.onclick = () => { const r = more.getBoundingClientRect(); sessionMenu([s.id], { x: r.right - 200, y: r.bottom + 4 }); };
    const arc = h("button", { type: "button", html: ICON.archive, "aria-label": `Archive "${s.title || "New session"}"`, "data-tooltip": "Archive" });
    arc.onclick = (e) => { e.preventDefault(); archiveSessions([s.id], true); };
    row.append(a, h("span", { class: "chat-tools" }, arc, del, more));
    const m = window.Activity?.mark("code:" + s.id) || (s.busy && !window.Activity?.get("code:" + s.id) ? "running" : null);
    if (m && window.actMark) row.append(window.actMark(m, "session"));
    return row;
  }
  const sessionsOf = (ids) => ids.map((id) => st.list.find((x) => x.id === id)).filter(Boolean);
  async function deleteSessions(ids) {
    const ss = sessionsOf(ids);
    if (!ss.length) return;
    const what = ss.length === 1 ? `“${ss[0].title || "New session"}”` : `${ss.length} sessions`;
    if (!await Dialog.confirm(`Delete ${what}? ${ss.length === 1 ? "Its session history" : "Their session histories"} will be deleted. Modified files remain unchanged.`, { ok: "Delete", danger: true })) return;
    sel?.clear();
    for (const s of ss) {
      try {
        await api("DELETE", `/api/code/sessions/${encodeURIComponent(s.id)}?project=${encodeURIComponent(s.project || st.project || "")}`);
        st.list = st.list.filter((x) => x.id !== s.id);
        dropDraft(s.id);
        if (queues.delete(s.id)) { queuePaused.delete(s.id); saveQueues(); }
        if (st.sid === s.id) { nav("code"); showEmpty(); }
      } catch (e) { toast(e.message, { error: true }); break; }
    }
    paintSessions();
  }

  // what a person did to a session in the sidebar (pin, rename, archive) is kept by the server
  async function setMeta(ids, patch) {
    const ss = sessionsOf(ids);
    const done = await Promise.allSettled(ss.map((s) => api("PUT", `/api/code/sessions/${encodeURIComponent(s.id)}/meta`, patch)));
    done.forEach((r, i) => { if (r.status === "fulfilled") Object.assign(ss[i], { pinned: r.value.pinned, archived: r.value.archived, ...(r.value.title ? { title: r.value.title } : {}) }); });
    const bad = done.find((r) => r.status === "rejected");
    if (bad) toast(bad.reason.message, { error: true });
    if ("title" in patch) refreshList(); else paintSessions();
    dispatchEvent(new Event("archive:changed"));
  }
  async function archiveSessions(ids, on) {
    ids = sessionsOf(ids).map((s) => s.id);
    if (!ids.length) return;
    sel?.clear();
    const at = Date.now();
    await setMeta(ids, { archived: on ? at : 0 });
    if (on && ids.includes(st.sid)) { nav("code"); showEmpty(); }
    if (on) toast(ids.length === 1 ? "Session archived." : `${ids.length} sessions archived.`, { action: { label: "Undo", run: () => archiveSessions(ids, false) } });
  }
  async function renameSession(s) {
    const t = await Dialog.prompt({ title: "Rename session", label: "Name", ok: "Rename", value: s.title || "",
                                    validate: (v) => v.length > 120 ? "Use 120 characters or fewer." : "" });
    if (t != null && t !== (s.title || "")) setMeta([s.id], { title: t });
  }
  function sessionMenu(ids, at) {
    const ss = sessionsOf(ids), n = ss.length;
    if (!n) return;
    const one = ss[0], unpinned = ss.some((s) => !s.pinned);
    const unread = ss.some((s) => ["done", "error"].includes(window.Activity?.mark("code:" + s.id)));
    window.ContextMenu.show(at, [
      n > 1 ? { heading: `${n} sessions selected` } : null,
      n === 1 ? { label: "Rename", key: "R", icon: ICON.rename, run: () => renameSession(one) } : null,
      { label: unpinned ? "Pin" : "Unpin", key: "P", icon: ICON.pin, run: () => setMeta(ids, { pinned: unpinned }) },
      { label: "Mark as read", key: "U", icon: ICON.read, disabled: !unread, run: () => ss.forEach((s) => window.Activity?.markSeen("code:" + s.id)) },
      n === 1 ? { label: "Copy link", key: "L", icon: ICON.link, run: async () => {
        try { await navigator.clipboard.writeText(location.origin + location.pathname + "#code=" + one.id); toast("Link copied."); }
        catch { toast("Couldn't copy the link.", { error: true }); }
      } } : null,
      n === 1 && window.Export ? { label: "Export Markdown", key: "E", icon: window.Export.icon, run: () => window.Export.codeSession(one.id, "md") } : null,
      n === 1 && window.Export ? { label: "Export JSON", key: "J", icon: window.Export.icon, run: () => window.Export.codeSession(one.id, "json") } : null,
      { separator: true },
      { label: n > 1 ? `Archive ${n} sessions` : "Archive", key: "A", icon: ICON.archive, run: () => archiveSessions(ids, true) },
      { label: n > 1 ? `Delete ${n} sessions` : "Delete", key: "D", danger: true, icon: ICON.trash, run: () => deleteSessions(ids) },
    ], { label: n > 1 ? `${n} sessions` : one.title || "Session" });
  }
  // the Archive window restored or deleted some Code sessions
  addEventListener("archive:code", () => { if (st.started) refreshList(); });

  function showEmpty() {
    close();
    settledSid = null; motionOn = false;
    jump?.reset();
    st.sid = null; st.loading = false; st.sessAgent = null; st.sessEnv = null; st.protection = null; st.final = false; st.items = []; st.tools = new Map(); st.busy = false; st.suggestion = null; st.todos = []; st.status = ""; st.prefs = savedPrefs();
    paintAgent(); paintPrefs();
    loadDraft("new");
    els.msgs.replaceChildren(); els.empty.hidden = false; paintPending(); paintSend(); paintQueued(); paintSessions(); paintWhere();
    emitCode("close");
  }

  // like a new chat: an empty thread; the session is created when the first message is sent
  function newSession(project) {
    if (project) { st.project = project; localStorage.setItem("code.project", project); }
    window.appShell?.closeDrawer();
    if (location.hash !== "#code") nav("code"); else showEmpty();
    // like a new chat: on a phone, don't pop the keyboard up unasked
    if (!matchMedia("(pointer: coarse)").matches) els.input.focus();
  }

  // ---------------------------------------------------------------- session stream
  // The environment panel (panel-code.js) follows the open session through this event. detail:
  // {sid, project, busy, alive, unfiltered, protection, mode, reason}; reason is "open" | "close" | "state" (busy/alive changed) |
  // "edit" (a tool step that can change files finished). Repeats of the same state are not sent.
  let lastCodeKey = "", editTimer = 0;
  const touched = new Set();   // tool steps already reported as edits
  function emitCode(reason, force) {
    const unfiltered = !!st.prefs.unfiltered, protection = st.protection || null;
    const key = `${st.sid}|${st.project}|${st.busy}|${st.alive}|${unfiltered}|${protection ? protection.on : "-"}`;
    if (!force && key === lastCodeKey) return;
    lastCodeKey = key;
    window.dispatchEvent(new CustomEvent("shiel:codestate", { detail: { sid: st.sid, project: st.project, busy: !!st.busy, alive: st.alive !== false, unfiltered, protection, mode: st.prefs.mode, reason } }));
  }
  function noteEdit() { if (!editTimer) editTimer = setTimeout(() => { editTimer = 0; emitCode("edit", true); }, 800); }
  const envOf = (x) => { const e = x?.environment; const kind = typeof e === "string" ? e : e?.kind; return kind ? { kind, branch: x.branch || e?.branch || null, path: x.path || e?.path || null } : null; };
  // leaving a session (or Code mode): it no longer counts as shown, so its marks stay until it's opened again
  function close() { if (st.es) { st.es.close(); st.es = null; } window.Activity?.view("code", null); }

  function open(sid) {
    if (st.sid === sid && st.es) return;
    close();
    following = true; jump?.reset();
    settledSid = null; motionOn = false;
    Object.assign(st, { sid, epoch: "", lastN: 0, loading: true, items: [], tools: new Map(), busy: false, alive: true, trimmed: false, final: false, compacting: false, editing: null, todos: [], status: "", suggestion: null });
    const item = st.list.find((x) => x.id === sid);
    if (item?.project) st.project = item.project;
    st.sessAgent = item?.agent || null;
    st.sessEnv = envOf(item);
    touched.clear();
    loadDraft(sid);   // this session's unsent words (the one we left was saved)
    paintSessions(); paintWhere(); paintAgent();
    window.appShell?.closeDrawer();
    els.msgs.replaceChildren(h("div", { class: "code-loading", role: "status" },
      h("span", { class: "sr-only", text: "Opening session…" }),
      h("span", { class: "skeleton code-sk user", "aria-hidden": "true" }), h("span", { class: "skeleton code-sk", "aria-hidden": "true" }),
      h("span", { class: "skeleton code-sk", "aria-hidden": "true" }), h("span", { class: "skeleton code-sk short", "aria-hidden": "true" })));
    els.empty.hidden = true; paintPending(); paintSend(); paintQueued();
    connect();
    window.Activity?.view("code", "code:" + sid);
    emitCode("open");
  }

  function connect() {
    const sid = st.sid;
    let replayUntil = null;
    const es = new EventSource(codePath(`/api/code/sessions/${encodeURIComponent(sid)}/events?project=${encodeURIComponent(st.project || "")}&from=${st.lastN}&epoch=${st.epoch}`));
    st.es = es;
    es.addEventListener("state", (e) => {
      if (st.es !== es) return;
      try {
        const s = JSON.parse(e.data);
        // a different copy of the session on the server: redraw from the frames that follow
        if (s.reset || (st.epoch && s.epoch !== st.epoch)) { st.items = []; st.tools = new Map(); st.trimmed = false; st.lastN = 0; st.todos = []; st.status = ""; settledSid = null; motionOn = false; st.loading = true; }
        st.epoch = s.epoch; st.busy = s.busy || st.sending; st.alive = s.alive;
        if (s.agent && s.agent !== st.sessAgent) { st.sessAgent = s.agent; }
        if (s.environment) { st.sessEnv = envOf(s) || st.sessEnv; }
        st.protection = s.protection || null; paintHead();
        if (s.prefs) { st.prefs = { ...DEFAULT_PREFS, ...s.prefs }; }
        paintPrefs();
        if (s.project && projectOf(s.project) && s.project !== st.project) { st.project = s.project; paintWhere(); }
        replayUntil = typeof s.replay_until === "number" ? s.replay_until : st.lastN;
        if (st.lastN >= replayUntil) st.loading = false;
        paintSend();
      } catch {}
      emitCode("state");
      schedule();
    });
    es.onmessage = (e) => {
      if (st.es !== es) return;
      let f; try { f = JSON.parse(e.data); } catch { return; }
      if (typeof f.n === "number") { if (f.n <= st.lastN) return; st.lastN = f.n; }
      apply(f);
      if (st.loading && replayUntil !== null && st.lastN >= replayUntil) { st.loading = false; paintSend(); }
      emitCode("state");
      schedule();
    };
    es.onerror = async () => {
      if (st.es !== es) return;
      if (es.readyState === EventSource.CLOSED) {
        es.close(); st.es = null;
        // a 401/404/503 closes the stream: find out which and say so
        try { await api("GET", "/api/code/status"); }
        catch (e) {
          if (e.signedOut) return;
          // the two-step gate (403): don't reconnect in a loop; offer to confirm and resume (stepup.js)
          if (e.cancelled || e.status === 403) { toast(e.message, { action: { label: "Confirm", run: () => { if (st.sid === sid && !st.es) connect(); } } }); return; }
        }
        setTimeout(() => { if (st.sid === sid && !st.es) connect(); }, 3000);
      }
    };
  }

  // ---------------------------------------------------------------- frames -> items
  function lastItem() { return st.items[st.items.length - 1]; }
  function apply(f) {
    // a passing line ("retrying…") is over as soon as the agent does anything else
    if (["message_chunk", "thought_chunk", "tool", "permission", "turn_end", "turn_start", "busy"].includes(f.type)) st.status = "";
    switch (f.type) {
      case "status": st.status = f.text || ""; return;
      case "todos": st.todos = Array.isArray(f.items) ? f.items : []; return;
      case "command_output": closeUser(); st.items.push({ type: "output", command: f.command || "", text: f.text || "" }); return;
      case "user_chunk": {
        let last = lastItem();
        if (!(last?.type === "user" && last.open)) { last = { type: "user", text: "", files: [], open: true }; st.items.push(last); }
        last.text += f.text || "";
        if (f.pid) last.pid = f.pid;      // names the message for Rewind
        if (f.file) { last.files = last.files || []; last.files.push({ name: f.file.name || "File", image: !!f.file.image }); }
        return;
      }
      case "message_chunk": case "thought_chunk": {
        closeUser();
        let last = lastItem();
        if (last?.type !== "assistant") { last = { type: "assistant", text: "", thought: "" }; st.items.push(last); }
        if (f.type === "message_chunk") last.text += f.text || ""; else last.thought += f.text || "";
        return;
      }
      case "tool": closeUser(); tool(f.id, f); return;
      case "sub_chunk": { const p = st.tools.get(f.parent); if (p) p.report = (p.report || "") + (f.text || ""); return; }
      case "permission": {
        const tc = f.tool || {};
        const t = tool(tc.id || f.rid, tc);
        t.perm = { rid: f.rid, install: f.install || null, trust: !!f.trust, diff: f.diff || "", questions: f.questions || null, ui: f.ui || null, session: f.allow_session_label || null, state: "pending" };
        return;
      }
      case "auto_approved": { const t = byRid(f.rid); if (t) { t.perm.state = "auto"; t.perm.mode = f.mode || "manual"; } return; }
      case "prefs": if (f.prefs) { st.prefs = { ...DEFAULT_PREFS, ...f.prefs }; paintPrefs(); } return;
      case "answered": { const t = byRid(f.rid); if (t) { t.perm.by = f.by; if (f.scope) t.perm.scope = f.scope; } return; }
      case "resolved": {
        const t = byRid(f.rid);
        if (t && t.perm.state !== "auto") t.perm.state = f.allowed ? "allowed" : "rejected";
        return;
      }
      case "reset": st.items = []; st.tools = new Map(); st.trimmed = false; st.alive = true; st.final = false; st.suggestion = null; st.todos = []; st.status = ""; return;
      case "notice": closeUser(); st.items.push({ type: "note", text: f.text || "" }); return;
      case "compacted":
        if (f.sid && st.compacting) {
          st.compacting = false;
          const nextSid = f.sid;
          refreshList().catch(() => {});
          history.replaceState(null, "", "#code=" + nextSid);
          open(nextSid);
          toast("Compacted into a new session.");
        }
        return;
      case "suggestion": st.suggestion = f.text || null; paintSuggest(); return;
      case "busy": case "turn_start": st.busy = true; st.suggestion = null; paintSuggest(); return;
      case "turn_end":
        if ((f.reason === "cancelled" || f.reason === "error" || f.stop_reason === "cancelled") && queues.get(st.sid)?.length) queuePaused.add(st.sid);
        st.busy = false;
        st.turns++;
        st.compacting = false;
        paintSuggest();
        clearTimeout(refreshList.t); refreshList.t = setTimeout(refreshList, 1500);
        for (const t of st.tools.values()) {
          if (t.perm?.state === "pending") t.perm.state = "ended";
          if (t.status === "pending" || t.status === "in_progress") t.status = "completed";
        }
        if (f.stop_reason && f.stop_reason !== "end_turn" && f.stop_reason !== "cancelled") st.items.push({ type: "note", text: `Stopped: ${f.stop_reason.replace(/_/g, " ")}.` });
        if (f.reason === "error") st.items.push({ type: "error", text: f.error ? `Stopped with an error: ${f.error}` : "Stopped with an error." });
        if (f.branch) st.items.push({ type: "turnend", pid: f.pid || "", branch: f.branch });   // where Fork can copy the session from
        return;
      case "history_trimmed": st.trimmed = true; return;
      case "session_end":
        st.alive = false; st.busy = false;
        if (f.resumable === false) st.final = true;
        if (f.error) st.items.push({ type: "error", text: f.error });
        return;
    }
  }
  function byRid(rid) { for (const t of st.tools.values()) if (t.perm?.rid === rid) return t; return null; }
  // a tool frame carries only what changed: merge it into what is known
  function tool(id, tc) {
    let t = st.tools.get(id);
    if (!t) {
      t = { type: "tool", id, title: "", kind: "", status: "pending", content: [] };
      st.tools.set(id, t);
      const owner = tc?.parent && tc.parent !== id ? st.tools.get(tc.parent) : null;
      if (owner) (owner.kids = owner.kids || []).push(t); else st.items.push(t);   // a subagent's step lives in its card
    }
    if (tc) {
      for (const k of ["title", "kind", "name", "status", "command", "path", "description", "blocked", "parent", "agent", "delegate", "detail", "ask", "quiet", "findings", "plan"]) if (tc[k]) t[k] = tc[k];
      if (t.name === "agent" && !t.startedAt) t.startedAt = Date.now();
      if (t.name === "agent" && (t.status === "completed" || t.status === "failed") && !t.endedAt) t.endedAt = Date.now();
      if (Array.isArray(tc.content) && tc.content.length) t.content = tc.content;
      if (Array.isArray(tc.locations) && tc.locations.length) t.locations = tc.locations;
    }
    if ((t.status === "completed" || t.status === "failed") && !touched.has(id) && ["edit", "delete", "move", "execute"].includes(t.kind)) { touched.add(id); noteEdit(); }
    return t;
  }
  function closeUser() { const l = lastItem(); if (l?.type === "user") l.open = false; }

  // ---------------------------------------------------------------- render
  let raf = 0;
  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }

  // a quiet line that is lit (doorway + sweeping text) while Shiel is at it
  function liveNote(text, live) {
    return h("p", { class: "note code-live" },
      h("span", { class: "door sm" + (live ? " live" : " off"), "aria-hidden": "true" }),
      h("span", { class: live ? "live-text" : null, text }));
  }

  // Each frame of an agent's work changes the tail of the thread and nothing above it. So the DOM of
  // every item is kept between renders and rebuilt only when what it shows has changed; the list is
  // patched in place. (Replacing the whole thread every frame reset scroll position, momentum
  // scrolling, open output boxes' own scroll, hover and text selection.)
  const nodeCache = new Map();   // item (or a fixed string) -> { sig, node }
  let settledSid = null;         // the session whose first render is done (what appears after it may animate)
  let motionOn = false;          // may a change animate now? false while a session opens or replays; render() makes it true once the session shows
  const motionNow = () => motionOn && !st.loading;   // read by paintPending and paintQueued, also between renders
  function sigOf(...parts) {
    try { return JSON.stringify(parts); } catch { return String(Math.random()); }   // unserializable: never reuse
  }
  // put `nodes` into `parent` in order, touching only what is out of place
  function patch(parent, nodes) {
    let cur = parent.firstChild;
    for (const n of nodes) {
      if (cur === n) cur = cur.nextSibling;
      else parent.insertBefore(n, cur);
    }
    while (cur) { const nx = cur.nextSibling; cur.remove(); cur = nx; }
  }

  function render() {
    if (st.loading) return;
    const nearBottom = following && els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 120;
    const heightBefore = els.thread.scrollHeight;
    const out = [], seen = new Set(), fresh = [];
    // Motion: only an item that is new since the first render of this session enters (the history that opens
    // with a session never does). A node rebuilt under the same key (streamed text) is the same item: it takes
    // over any animation still running on the node it replaces, so it neither replays nor jumps.
    const settled = settledSid === st.sid;
    motionOn = settled;   // during this render: the first render of a session never animates
    settledSid = st.sid;
    // the node for `key`, built by `make` only when `sig` differs from the last render
    const keep = (key, sig, make) => {
      seen.add(key);
      let c = nodeCache.get(key);
      if (!c || c.sig !== sig) {
        const node = make();
        if (c) { try { for (const a of c.node.getAnimations()) a.effect.target = node; } catch {} }
        else if (settled && typeof key === "object") fresh.push(node);
        c = { sig, node }; nodeCache.set(key, c);
      }
      out.push(c.node);
    };
    if (st.trimmed) keep("trimmed", "", () => h("p", { class: "note", text: "Earlier steps of this session aren't shown." }));
    const shown = st.items.filter((it) => !(it.type === "assistant" && !it.text.trim() && !it.thought.trim()) && !hiddenStep(it));
    // A thought has nothing to open here: next to steps it would only split one run of actions into
    // several rows. The one being thought right now still shows.
    const visible = shown.filter((it, i) => !(it.type === "assistant" && !it.text.trim()
      && (shown[i - 1]?.type === "tool" || shown[i + 1]?.type === "tool") && !(st.busy && i === shown.length - 1)));
    for (let i = 0; i < visible.length; i++) {
      const it = visible[i];
      if (it.type === "tool" && ownBlock(it)) {
        keep(it, sigOf(it, st.openSteps.has(it.id)), () => h("div", { class: "msg assistant" }, it.findings
          ? window.CodeCards.findings(it.findings)
          : window.CodeCards.planBlock(it.plan, { allowed: "Approved", rejected: "Not yet" }[it.perm?.state] || "",
              { has: st.openSteps.has(it.id), set: (o) => { if (o) st.openSteps.add(it.id); else st.openSteps.delete(it.id); } })));
      }
      else if (it.type === "output") keep(it, sigOf(it), () => h("div", { class: "msg assistant" }, window.CodeCards.commandOutput(it.command, it.text)));
      else if (it.type === "tool") {
        // a run of actions (steps and subagents) is one message; it is keyed by its first one
        const run = [it];
        while (visible[i + 1]?.type === "tool" && !ownBlock(visible[i + 1])) run.push(visible[++i]);
        // a running subagent's card shows its time: repaint each second, but only while the card can be seen
        const ticking = !!window.Subagents?.running(run);
        const seconds = ticking && (run.length === 1 || st.openSteps.has("g:" + it.id)) ? Math.floor(Date.now() / 1000) : 0;
        keep(it, sigOf(run, run.map((t) => st.openOut.has(t.id)), seconds), () => {
          // a subagent card added to a group that is already on screen enters; in a group that is itself new, the group enters
          const motion = settled && nodeCache.has(it);
          const rows = run.map((t) => window.Subagents?.isAgent(t) ? window.Subagents.row(t, { ...subEnv(), motion }) : stepRow(t));
          const cls = run.length === 1 && window.Subagents?.isAgent(it) ? "sa-group" : "steps code-steps";
          return h("div", { class: "msg assistant" }, h("div", { class: cls },
            window.StepGroup.build(rows, { key: it.id, cats: STEP_CATS, open: st.openSteps, quiet: true })));
        });
        if (ticking) subTick();
      }
      else if (it.type === "user") {
        const caps = capsNow() || {}, editing = st.editing === it;
        const canRewind = !!(caps.rewind && it.pid && !st.busy && !it.open);
        keep(it, sigOf(it, canRewind, editing), () => {
          const m = h("div", { class: "msg user" });
          if (it.files?.length) m.append(h("div", { class: "code-files" }, ...it.files.map((f) => h("span", { class: "code-file", html: f.image ? ICON.image : ICON.read }, h("span", { text: f.name })))));
          if (editing) { m.append(editBox(it)); return m; }
          const raw = it.text.replace(/^\s*<conversation_summary>[\s\S]*?<\/conversation_summary>\s*/, "").replace(/\n\n<!-- shiel:slash -->[\s\S]*$/, "").trim();
          if (raw) {
            const slash = /^\/[A-Za-z0-9][\w.:-]*/.exec(raw);
            const bubble = h("div", { class: "bubble" });
            if (slash) {
              bubble.append(h("span", { class: "slash-tok", text: slash[0] }), raw.slice(slash[0].length));
              bubble.classList.toggle("slash-only", raw.length === slash[0].length);   // just the chip: it fills the bubble evenly
            }
            else bubble.textContent = raw;
            m.append(bubble);
          }
          // the same tools as a Chat message: copy and edit, and here also Rewind
          const a = h("div", { class: "actions user-actions" });
          if (raw) a.append(actBtn(ICON.copy, "Copy message", (b) => copyText(raw, b), "Copy"));
          if (canRewind) {
            a.append(actBtn(ICON.edit, "Edit message", () => startEdit(it), "Edit"));
            a.append(actBtn(ICON.undo, "Rewind to here", () => rewindTo(it), "Rewind"));
          }
          if (a.children.length) m.append(a);
          return m;
        });
      }
      else if (it.type === "turnend") {
        // under a finished reply: copy it, and fork the session from here
        const caps = capsNow() || {};
        let i2 = st.items.indexOf(it), reply = "";
        while (--i2 >= 0 && st.items[i2].type !== "user") if (st.items[i2].type === "assistant") reply = st.items[i2].text.trim() + (reply ? "\n\n" + reply : "");
        if (!reply && !caps.fork) continue;
        keep(it, sigOf(it, reply, !!caps.fork, st.busy), () => {
          const a = h("div", { class: "actions" });
          if (reply) a.append(actBtn(ICON.copy, "Copy reply", (b) => copyText(reply, b), "Copy"));
          if (caps.fork) {
            const b = actBtn(ICON.branch, "Fork from here", () => forkAt(it), "Fork");
            if (st.busy) b.disabled = true;
            a.append(b);
          }
          return h("div", { class: "msg assistant" }, a);
        });
      }
      else if (it.type === "note") keep(it, sigOf(it), () => h("p", { class: "note", text: it.text }));
      else if (it.type === "error") keep(it, sigOf(it), () => h("div", { class: "msg assistant" }, h("p", { class: "error", role: "alert" }, svg(ICON.warn), h("span", { class: "error-text", text: it.text }))));
      else if (it.type === "assistant") {
        const last = st.busy && i === visible.length - 1;
        keep(it, sigOf(it, last), () => {
          const body = h("div", { class: "body" + (last ? " pending" : "") });
          if (it.text.trim()) {
            body.innerHTML = window.renderMarkdown ? window.renderMarkdown(it.text) : "";
            if (!window.renderMarkdown) body.textContent = it.text;
          }
          const msg = h("div", { class: "msg assistant" });
          if (it.thought.trim() && !it.text.trim()) msg.append(liveNote(last ? "Thinking…" : "Thought", last));
          msg.append(body);
          try { window.enhanceMarkdown?.(body); } catch {}
          return msg;
        });
      }
    }
    if (st.busy && !visible.length) keep("starting", "", () => liveNote("Starting…", true));
    if (st.busy && st.status) keep("status", st.status, () => liveNote(st.status, true));
    if (!st.alive) keep("ended", String(st.final), () => h("p", { class: "note", text: st.final
      ? "This session has ended and can't be resumed. Its history is preserved; start a new session to continue."
      : "This session has ended. Send a message to resume it." }));
    for (const k of nodeCache.keys()) if (!seen.has(k)) nodeCache.delete(k);
    patch(els.msgs, out);
    if (fresh.length) window.Anim.stagger(fresh, "item", { each: .04 });
    els.empty.hidden = st.items.length > 0 || st.busy;
    paintTodos();
    paintPending();
    paintSuggest();
    paintSend();
    paintQueued();
    paintHead();
    motionOn = true;   // the session is showing: a change made before the next render may animate
    if (nearBottom) els.thread.scrollTop = els.thread.scrollHeight;
    else if (els.thread.scrollHeight > heightBefore) jump?.fresh();   // output grew the thread while the reader is up the page
    jump?.update();
    paintScrolled();
    flushQueued();
  }

  // the checklist's own bookkeeping isn't a step to read, unless it went wrong
  const hiddenStep = (it) => it.type === "tool" && it.quiet && it.status !== "failed" && it.perm?.state !== "pending";
  // findings, and a plan once it has been answered, are things to read rather than steps
  const ownBlock = (it) => !!window.CodeCards && (!!it.findings || (!!it.plan && it.perm?.state !== "pending"));
  let todosSig = "";
  function paintTodos() {
    const items = st.todos || [];
    const show = !!window.CodeCards && items.length > 0 && (st.busy || items.some((t) => t.status !== "completed"));
    els.todos.hidden = !show;
    const sig = show ? JSON.stringify([items, st.busy]) : "";
    if (sig === todosSig && (!show || els.todos.firstChild)) return;
    todosSig = sig;
    els.todos.replaceChildren(...(show ? [window.CodeCards.todos(items, { busy: st.busy, open: st.todosOpen, onToggle: (o) => { st.todosOpen = o; } })] : []));
  }

  function cmdOf(t) { return t.command || ""; }
  function pathOf(t) { return t.path || t.locations?.[0]?.path || ""; }
  function label(t) {
    const running = t.status === "in_progress" || t.status === "pending";
    if (asks(t)) return t.perm?.state === "pending" ? "Answer needed" : t.perm?.questions ? `Asked ${plural(t.perm.questions.length, "question")}` : "Asked a question";
    if (t.perm?.state === "pending") return t.perm.install ? `Install ${t.perm.install}?` : t.kind === "execute" ? "Run command?" : "Approval needed";
    if (t.kind === "execute") return `${t.perm?.state === "rejected" ? "Didn't run" : running ? "Running" : "Ran"} ${cmdOf(t) || t.title}`;
    if (t.kind === "edit") return `${t.perm?.state === "rejected" ? "Didn't edit" : running ? "Editing" : "Edited"} ${base(pathOf(t)) || t.title}`;
    if (t.kind === "read") return `${running ? "Reading" : "Read"} ${base(pathOf(t)) || t.title}`;
    return t.title || (t.name || "tool").replace(/_/g, " ");
  }
  // A run of actions folds into one row ("Ran 3 commands, edited 2 files"); a chevron opens them.
  const filesOf = (rs) => new Set(rs.map((r) => r.path || r.id)).size;   // edits to one file count once
  const STEP_CATS = {
    execute: (rs, a) => `${a ? "Running" : "Ran"} ${plural(rs.length, "command")}`,
    edit: (rs, a) => `${a ? "Editing" : "Edited"} ${plural(filesOf(rs), "file")}`,
    read: (rs, a) => `${a ? "Reading" : "Read"} ${plural(filesOf(rs), "file")}`,
    search: (rs, a) => `${a ? "Searching" : "Searched"} ${plural(rs.length, "time")}`,
    fetch: (rs, a) => `${a ? "Fetching" : "Fetched"} ${plural(rs.length, "page")}`,
    delete: (rs, a) => `${a ? "Deleting" : "Deleted"} ${plural(filesOf(rs), "file")}`,
    move: (rs, a) => `${a ? "Moving" : "Moved"} ${plural(filesOf(rs), "file")}`,
    agent: (rs, a) => `${a ? "Running" : "Ran"} ${plural(rs.length, "subagent")}`,
    other: (rs, a, alone) => `${a ? "Using" : "Used"} ${plural(rs.length, alone ? "tool" : "other tool")}`,
  };
  const plural = (n, one, many) => window.StepGroup.plural(n, one, many);
  const asks = (t) => t.name === "AskUserQuestion" || t.name === "ask_user_question" || !!t.perm?.questions?.length;
  // skipping a question reaches the agent as a refused tool call, which is not a failure to point at
  const failedStep = (t) => t.status === "failed" && !(asks(t) && t.perm?.state === "rejected");
  function stepRow(t) {
    const waiting = t.perm?.state === "pending";
    const running = t.status === "in_progress" && !waiting;
    return { node: renderTool(t), cat: t.kind, id: t.id, path: pathOf(t), running, waiting, failed: failedStep(t),
             ask: asks(t) || t.name === "elicitation" ? "needs an answer" : "needs approval",
             what: cmdOf(t) || base(pathOf(t)) || t.title || "",
             icon: failedStep(t) ? ICON.warn : waiting ? '<span class="code-wait-dot" aria-hidden="true"></span>'
               : t.perm?.install ? ICON.plug : ICON[KIND_ICON[t.kind]] || ICON.tool };
  }
  const KIND_ICON = { execute: "term", edit: "edit", read: "read", search: "search", think: "think", fetch: "fetch", delete: "trash", move: "move" };
  // what subagents.js draws a card with, and the clock that keeps a running card's time moving
  const subEnv = () => ({ h, renderTool, textOf, open: st.openSteps, md: (x) => window.renderMarkdown?.(x) || null, stop: stopAgent });
  let subTimer = 0;
  function subTick() { if (!subTimer) subTimer = setTimeout(() => { subTimer = 0; schedule(); }, 1000); }
  async function stopAgent(t) {
    try { await api("POST", `/api/code/sessions/${encodeURIComponent(st.sid)}/cancel`, { agent: t.id }); }
    catch (e) { toast(e.message, { error: true }); }
  }
  function renderTool(t) {
    const failed = failedStep(t);
    const waiting = t.perm?.state === "pending";
    const live = t.status === "in_progress" && !waiting;
    const d = h("details", { class: "step" + (live ? " live" : "") + (failed ? " failed" : "") + (waiting ? " waiting" : "") });
    if (st.openSteps.has(t.id)) d.open = true;
    d.ontoggle = () => { if (d.open) st.openSteps.add(t.id); else st.openSteps.delete(t.id); };
    // running: the lit doorway in the icon's place (as in chat); waiting for you: the signal dot
    const ico = failed ? ICON.warn : waiting ? '<span class="code-wait-dot" aria-hidden="true"></span>' : live ? '<span class="door live" aria-hidden="true"></span>'
      : t.perm?.install ? ICON.plug : ICON[KIND_ICON[t.kind]] || ICON.tool;
    const sum = h("summary", { html: ico });
    sum.append(h("span", { class: "step-label" + (live ? " live-text" : ""), text: label(t) }));
    const meta = asks(t) ? (waiting ? "needs an answer" : { allowed: "you answered", rejected: "you skipped" }[t.perm?.state] || "")
      : t.blocked ? "blocked by the sandbox" : waiting ? "needs approval" : t.perm?.state === "auto" ? ({ auto: "auto", full: "full access", session: "allowed for session" }[t.perm.mode] || "in project")
      : t.perm?.state === "allowed" ? (t.perm.scope === "session" ? "allowed for session" : "you allowed") : t.perm?.state === "rejected" ? "you rejected" : "";
    if (meta) sum.append(h("span", { class: "step-meta", text: meta }));
    d.append(sum);
    const detail = toolDetail(t);
    // the sandbox stopped this step: say so plainly above the raw output
    if (t.blocked) d.append(h("p", { class: "code-blocked", text: t.blocked }));
    if (detail) d.append(detail); else if (!t.blocked) sum.classList.add("bare");
    return d;
  }
  function textOf(content) {
    return (content || []).map((c) => c.type === "text" ? (c.text || "") : "").filter(Boolean).join("\n");
  }

  // ---------------------------------------------------------------- commands and output
  // exit status, when the tool's output reports one
  function exitOf(t, out) {
    const m = /\bexit code:?\s*(-?\d+)/i.exec(out || "");
    if (m) return { ok: m[1] === "0", text: `exit ${m[1]}` };
    if (t.perm?.state === "rejected") return { quiet: true, text: "not run" };
    if (t.status === "failed") return { ok: false, text: "failed" };
    if (t.status === "completed") return { ok: true, text: "done" };
    return null;
  }
  const OUT_LINES = 14;
  // a command (and what it printed) on an always-dark block: prompt, command, exit status, output
  function runBlock(cmd, t, out) {
    const ex = t && out !== undefined ? exitOf(t, out) : null;
    const row = h("div", { class: "code-cmd" },
      h("span", { class: "code-prompt", "aria-hidden": "true", text: "$" }),
      h("code", { class: "code-cmd-text", text: cmd }),
      ex ? h("span", { class: "code-exit" + (ex.quiet ? "" : ex.ok ? " ok" : " bad"), text: ex.text }) : null);
    const blk = h("div", { class: "code-run" }, row);
    if (out) blk.append(outBlock(t, out));
    return blk;
  }
  function outBlock(t, out) {
    const lines = out.split("\n").length;
    const long = lines > OUT_LINES || out.length > 1600;
    const open = long && st.openOut.has(t.id);
    const pre = h("pre", { class: "code-out" + (long && !open ? " capped" : "") }, h("code", { text: out }));
    if (!long) return pre;
    const more = h("button", { type: "button", class: "code-out-more", "aria-expanded": String(open),
      text: open ? "Show less" : `Show all ${lines} lines` });
    more.onclick = () => { if (st.openOut.has(t.id)) st.openOut.delete(t.id); else st.openOut.add(t.id); schedule(); };
    return h("div", { class: "code-out-wrap" }, pre, more);
  }

  // ---------------------------------------------------------------- diffs
  // a line diff of two snippets (common prefix/suffix kept as context, LCS between)
  function lineDiff(a, b) {
    let pre = 0; while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
    let suf = 0; while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
    const A = a.slice(pre, a.length - suf), B = b.slice(pre, b.length - suf);
    const rows = [];
    for (let i = 0; i < pre; i++) rows.push({ t: " ", s: a[i], o: i, n: i });
    if (A.length * B.length > 160000) {
      A.forEach((s, i) => rows.push({ t: "-", s, o: pre + i }));
      B.forEach((s, j) => rows.push({ t: "+", s, n: pre + j }));
    } else {
      const N = A.length, M = B.length, L = [];
      for (let i = 0; i <= N; i++) L.push(new Uint32Array(M + 1));
      for (let i = N - 1; i >= 0; i--) for (let j = M - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
      let i = 0, j = 0;
      while (i < N || j < M) {
        if (i < N && j < M && A[i] === B[j]) { rows.push({ t: " ", s: A[i], o: pre + i, n: pre + j }); i++; j++; }
        else if (i < N && (j >= M || L[i + 1][j] >= L[i][j + 1])) { rows.push({ t: "-", s: A[i], o: pre + i }); i++; }
        else { rows.push({ t: "+", s: B[j], n: pre + j }); j++; }
      }
    }
    for (let k = 0; k < suf; k++) rows.push({ t: " ", s: a[a.length - suf + k], o: a.length - suf + k, n: b.length - suf + k });
    return rows;
  }
  // long unchanged stretches fold into one quiet row; three lines of context stay either side
  function fold(rows) {
    const keep = rows.map((r) => r.t !== " ");
    const near = rows.map((_, i) => keep.slice(Math.max(0, i - 3), i + 4).some(Boolean));
    const out = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].t !== " " || near[i]) { out.push(rows[i]); continue; }
      let j = i; while (j < rows.length && rows[j].t === " " && !near[j]) j++;
      out.push({ t: "@", s: `${j - i} unchanged line${j - i === 1 ? "" : "s"}` });
      i = j - 1;
    }
    return out;
  }
  // one file from a diff entry of a tool frame ({path, oldText, newText})
  function snippetFile(diff) {
    const oldL = diff.oldText ? diff.oldText.split("\n") : [], newL = (diff.newText || "").split("\n");
    const rows = fold(lineDiff(oldL, newL));
    const isNew = !diff.oldText;
    // line numbers only where they are real: a new file starts at line 1; a snippet's place in its file is unknown
    if (isNew) for (const r of rows) if (r.n != null) r.num = r.n + 1;
    return { path: diff.path || "", rows, numbered: isNew,
             add: rows.filter((r) => r.t === "+").length, del: rows.filter((r) => r.t === "-").length };
  }
  // files from a unified diff (git diff output), with real line numbers from the hunk headers
  function parseUnified(text) {
    const files = [];
    let f = null, o = 0, n = 0;
    const start = (path) => { f = { path, rows: [], add: 0, del: 0, numbered: false }; files.push(f); };
    const lines = text.replace(/\n$/, "").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith("diff --git ")) { start((/ b\/(.+)$/.exec(l) || [])[1] || ""); continue; }
      if (l.startsWith("--- ") && (lines[i + 1] || "").startsWith("+++ ")) {
        if (!f || f.rows.length) start("");
        const from = l.slice(4).replace(/^a\//, "").replace(/\t.*$/, ""), to = lines[i + 1].slice(4).replace(/^b\//, "").replace(/\t.*$/, "");
        f.path = to === "/dev/null" ? from : to; i++; continue;
      }
      if (f && !f.rows.length && /^(index |new file|deleted file|similarity|rename |old mode|new mode|Binary)/.test(l)) continue;
      const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(l);
      if (!f) start("");
      if (hm) { o = +hm[1]; n = +hm[2]; f.numbered = true; if (f.rows.length || hm[3]) f.rows.push({ t: "@", s: hm[3] || "" }); continue; }
      if (l.startsWith("+")) { f.rows.push({ t: "+", s: l.slice(1), num: f.numbered ? n : null }); n++; f.add++; }
      else if (l.startsWith("-")) { f.rows.push({ t: "-", s: l.slice(1), num: f.numbered ? o : null }); o++; f.del++; }
      else if (l.startsWith("\\")) f.rows.push({ t: "@", s: l.slice(1).trim() });
      else { f.rows.push({ t: " ", s: l.startsWith(" ") ? l.slice(1) : l, num: f.numbered ? n : null, old: f.numbered ? o : null }); o++; n++; }
    }
    return files.filter((x) => x.rows.length || x.path);
  }
  function counts(f) {
    return h("span", { class: "code-count" },
      f.add ? h("span", { class: "plus", text: `+${f.add}` }) : null,
      f.del ? h("span", { class: "minus", text: `−${f.del}` }) : null);
  }
  // ---- one file's block: highlighted rows, "show more" for long diffs, and the drawer's split view
  const MAX_ROWS = 160, MORE_ROWS = 200;
  const revealed = new Map();      // diff key -> rows shown so far; survives the repaints a streaming reply causes
  const LANG_ALIAS = { html: "xml", htm: "xml", xhtml: "xml", vue: "xml", svg: "xml", jsx: "javascript", mjs: "javascript",
    cjs: "javascript", tsx: "typescript", zsh: "bash", toml: "ini", h: "c", hpp: "cpp", cc: "cpp", yml: "yaml", mdx: "markdown", kts: "kotlin" };
  // the highlight.js language for a file name, or null (also when highlight.js isn't loaded)
  function langOf(path) {
    const hl = window.hljs;
    if (!hl?.getLanguage) return null;
    const base = String(path || "").split("/").pop().toLowerCase();
    const m = /\.([a-z0-9+_-]{1,12})$/.exec(base);
    const name = m ? (LANG_ALIAS[m[1]] || m[1]) : (base === "dockerfile" ? "dockerfile" : base === "makefile" ? "makefile" : "");
    return name && hl.getLanguage(name) ? name : null;
  }
  const hlCache = new Map();       // "lang\0text" -> highlighted HTML, so a repaint costs nothing
  function hlHtml(lang, text) {
    if (!lang || !text || text.length > 800) return null;
    const k = lang + "\0" + text;
    let v = hlCache.get(k);
    if (v === undefined) {
      try { v = window.hljs.highlight(text, { language: lang, ignoreIllegals: true }).value; } catch { v = null; }
      if (hlCache.size > 5000) hlCache.clear();
      hlCache.set(k, v);
    }
    return v;
  }
  const codeText = (lang, text) => {
    const n = h("span", { class: "code-ln-s" });
    const html = hlHtml(lang, text);
    if (html != null) n.innerHTML = html; else n.textContent = text;     // highlight.js escapes its output
    return n;
  };
  // ghost: the same row with nothing showing, so the other side of a split lines up with it
  const hunkRow = (f, r, ghost) => h("div", { class: "code-ln hunk" + (ghost ? " ghost" : ""), "aria-hidden": ghost ? "true" : null }, f.numbered ? h("span", { class: "code-ln-n" }) : null,
    h("span", { class: "code-ln-g", "aria-hidden": "true", text: "⋯" }), h("span", { class: "code-ln-s", text: r.s }));
  const lineRow = (f, r, lang, num) => h("div", { class: "code-ln" + (r.t === "+" ? " add" : r.t === "-" ? " del" : "") },
    f.numbered ? h("span", { class: "code-ln-n", text: num ?? "" }) : null,
    h("span", { class: "code-ln-g", text: r.t === "+" ? "+" : r.t === "-" ? "−" : "" }),
    codeText(lang, r.s));
  const blankRow = (f) => h("div", { class: "code-ln blank", "aria-hidden": "true" }, f.numbered ? h("span", { class: "code-ln-n" }) : null,
    h("span", { class: "code-ln-g" }), h("span", { class: "code-ln-s", text: " " }));
  // split view: each run of removed lines sits beside the run of added lines that follows it
  function pairUp(rows) {
    const out = [];
    for (let i = 0; i < rows.length;) {
      const r = rows[i];
      if (r.t === "@") { out.push({ hunk: r }); i++; continue; }
      if (r.t === " ") { out.push({ l: r, r }); i++; continue; }
      const dels = [], adds = [];
      while (i < rows.length && rows[i].t === "-") dels.push(rows[i++]);
      while (i < rows.length && rows[i].t === "+") adds.push(rows[i++]);
      for (let k = 0, n = Math.max(dels.length, adds.length); k < n; k++) out.push({ l: dels[k] || null, r: adds[k] || null });
    }
    return out;
  }
  // a stable name for a diff, so a repaint finds the "show more" state it had
  const diffKey = (f, path, split) => path + "\0" + f.rows.slice(0, 3).map((r) => r.t + r.s).join("\n") + (split ? "\0s" : "");
  const nOf = (n, w) => `${n.toLocaleString()} ${w}${n === 1 ? "" : "s"}`;
  // opts: { split: side by side, key: a name for the diff (default: from its path and first rows) }
  function fileBlock(f, fallbackPath, opts = {}) {
    const path = f.path || fallbackPath || "";
    const lang = langOf(path), split = !!opts.split;
    const key = opts.key || diffKey(f, path, split);
    const units = split ? pairUp(f.rows) : f.rows;
    const body = h("div", { class: split ? "code-split" : "code-unified" });
    const more = h("div", { class: "code-more" });
    const widest = Math.max(1, ...f.rows.slice(0, Math.max(MAX_ROWS, revealed.get(key) || 0)).map((r) => String(r.num ?? "").length));
    const box = h("div", { class: "code-diff", style: `--nw: ${widest}ch` },
      h("div", { class: "code-file-head" }, pathLabel(path), counts(f)), body, more);
    const paint = (focus) => {
      const limit = Math.min(units.length, revealed.get(key) || MAX_ROWS);
      const shown = units.slice(0, limit);
      if (split) {
        const left = [], right = [];
        for (const u of shown) {
          if (u.hunk) { left.push(hunkRow(f, u.hunk)); right.push(hunkRow(f, u.hunk, true)); continue; }
          left.push(u.l ? lineRow(f, u.l, lang, u.l.t === "-" ? u.l.num : u.l.old) : blankRow(f));
          right.push(u.r ? lineRow(f, u.r, lang, u.r.num) : blankRow(f));
        }
        body.replaceChildren(...[left, right].map((col, i) => h("div", { class: "code-side", role: "group", "aria-label": i ? "New" : "Old", tabindex: "0" }, h("div", { class: "code-lines" }, ...col))));
      } else {
        body.replaceChildren(h("div", { class: "code-lines" }, ...shown.map((r) => r.t === "@" ? hunkRow(f, r) : lineRow(f, r, lang, r.num))));
      }
      const hidden = units.length - limit;
      more.hidden = hidden <= 0;
      more.replaceChildren();
      if (hidden > 0) {
        const next = Math.min(MORE_ROWS, hidden);
        more.append(h("button", { type: "button", class: "code-more-btn", text: `Show ${nOf(next, "more line")}`, onclick: () => { revealed.set(key, limit + next); paint(true); } }));
        if (hidden > MORE_ROWS) more.append(h("button", { type: "button", class: "code-more-btn", text: `Show all ${hidden.toLocaleString()}`, onclick: () => { revealed.set(key, units.length); paint(true); } }));
        more.append(h("span", { class: "code-more-n", text: `${nOf(hidden, "line")} hidden` }));
      } else if (focus) body.querySelector("[tabindex], .code-lines")?.focus?.();
    };
    body.tabIndex = split ? -1 : 0;
    body.setAttribute("role", "group"); body.setAttribute("aria-label", `Changes in ${path || "file"}`);
    paint();
    return box;
  }
  // a file's path that, cut short, loses its folders and keeps the file's name (touch has no tooltip to show the rest)
  function pathLabel(path) {
    if (!path) return h("span", { class: "code-path", text: "Changes" });
    const i = path.lastIndexOf("/");
    return h("span", { class: "code-path split", title: path },
      i > 0 ? h("span", { class: "code-path-dir", text: path.slice(0, i + 1) }) : null,
      h("span", { class: "code-path-name", text: path.slice(i + 1) }));
  }
  // several files: a compact list of what changed, then each file's block
  function diffView(files, fallbackPath) {
    if (!files.length) return null;
    const box = h("div", { class: "code-diffs" });
    if (files.length > 1) {
      const add = files.reduce((s, f) => s + f.add, 0), del = files.reduce((s, f) => s + f.del, 0);
      box.append(h("div", { class: "code-changes" },
        h("div", { class: "code-changes-head" }, h("span", { text: `${files.length} files changed` }), counts({ add, del })),
        h("ul", {}, ...files.map((f) => h("li", {}, h("span", { class: "code-path", text: f.path || fallbackPath || "" }), counts(f))))));
    }
    for (const f of files) box.append(fileBlock(f, fallbackPath));
    return box;
  }
  function diffOf(content) {
    const diffs = (content || []).filter((c) => c.type === "diff");
    return diffs.length ? diffView(diffs.map(snippetFile)) : null;
  }
  function unified(text, fallbackPath) { return diffView(parseUnified(text), fallbackPath); }
  // for the Diff drawer (diffview.js): the same renderer, over `git diff` text
  window.CodeDiff = { parse: parseUnified, block: fileBlock };

  function toolDetail(t) {
    const box = h("div", { class: "code-detail" });
    let out = textOf(t.content).replace(/\n\nIf this command created or rewrote a deliverable file[\s\S]*$/, "");
    if (out.length > 6000) out = out.slice(0, 6000) + "\n…";
    if (t.kind === "execute" && cmdOf(t)) { box.append(runBlock(cmdOf(t), t, out)); out = ""; }
    const diff = t.kind === "edit" ? diffOf(t.content) : null;
    if (diff) box.append(diff);
    if (out) box.append(h("div", { class: "code-run" }, outBlock(t, out)));
    if (t.detail && t.kind !== "execute") box.prepend(h("pre", { class: "cc-args", text: t.detail }));
    if (!box.childNodes.length && t.kind !== "execute" && pathOf(t)) box.append(h("div", { class: "code-path", text: pathOf(t) }));
    return box.childNodes.length ? box : null;
  }

  // ---------------------------------------------------------------- approval cards
  function cardTitle(t) {
    if (t.perm.install) return ["Install a plugin", t.perm.install];
    if (t.kind === "execute") return ["Run a command", null];
    if (t.kind === "edit") return ["Edit a file outside the project", base(pathOf(t))];
    if (t.kind === "read") return ["Read a file outside the project", base(pathOf(t))];
    if (t.name === "agent") return [`Start a ${t.delegate?.type || "general-purpose"} subagent`, t.description || null];
    if (t.ask) return [t.ask, null];
    return [`Use ${t.title || (t.name || "a tool").replace(/_/g, " ")}`, null];
  }
  // The one moment Shiel waits for you: pinned above the message box until it's answered. Once
  // answered it leaves, and the step in the thread says what you chose.
  async function sendAnswer(t, allow, answers, reply, scope) {
    await api("POST", `/api/code/sessions/${encodeURIComponent(st.sid)}/answer`, { requestId: t.perm.rid, allow, answers, reply, scope });
    t.perm.state = allow ? "allowed" : "rejected";
    if (allow && scope === "session") t.perm.scope = "session";
    render();
  }
  // The agent's own questions (Claude Code's AskUserQuestion): picked here, sent back with the Allow.
  // The composer is a form, so nothing in this card may submit it.
  const answerOf = (d) => [...d.picked, d.other.trim()].filter(Boolean).join(", ");
  function questionCard(t, more) {
    const qs = t.perm.questions;
    const draft = t.perm.draft || (t.perm.draft = qs.map(() => ({ picked: [], other: "" })));
    const send = h("button", { type: "button", class: "btn-primary", text: "Send" });
    const skip = h("button", { type: "button", class: "btn-quiet", text: "Skip" });
    let sending = false;
    const paint = () => { skip.disabled = sending; send.disabled = sending || !draft.every(answerOf); };
    const reply = async (yes) => {
      sending = true; paint();
      try { await sendAnswer(t, yes, yes ? Object.fromEntries(qs.map((q, i) => [q.question, answerOf(draft[i])])) : undefined); }
      catch (e) { toast(e.message, { error: true }); sending = false; paint(); }
    };
    send.onclick = () => reply(true);
    skip.onclick = () => reply(false);
    const body = h("div", { class: "code-card-body" }, qs.map((q, i) => {
      const d = draft[i];
      const other = h("input", { type: "text", class: "input", placeholder: "Other", maxlength: "4000", "aria-label": `Other answer to: ${q.question}` });
      other.value = d.other;
      const boxes = q.options.map((o) => {
        const box = h("input", { type: q.multiSelect ? "checkbox" : "radio", name: `code-q-${t.perm.rid}-${i}` });
        box.checked = d.picked.includes(o.label);
        return box;
      });
      for (const box of boxes) box.onchange = () => {
        d.picked = q.options.filter((_, n) => boxes[n].checked).map((o) => o.label);
        if (!q.multiSelect) d.other = other.value = "";
        paint();
      };
      other.oninput = () => {
        d.other = other.value;
        if (!q.multiSelect && other.value.trim()) { d.picked = []; for (const box of boxes) box.checked = false; }
        paint();
      };
      return h("fieldset", { class: "code-q" }, h("legend", { text: q.header ? `${q.header}: ${q.question}` : q.question }),
        q.options.map((o, n) => h("label", { class: "code-q-opt" }, boxes[n],
          h("span", {}, o.label, o.description ? h("small", { text: o.description }) : null))),
        other);
    }));
    body.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      if (!send.disabled) reply(true);
    });
    paint();
    return h("div", { class: "code-card", role: "group", "aria-label": "Answer needed" },
      h("div", { class: "code-card-head" },
        h("span", { class: "code-card-dot", "aria-hidden": "true" }), h("span", { class: "code-card-ask", text: "Answer needed" }),
        more ? h("span", { class: "code-card-more", text: `+${more} more` }) : null),
      body, h("div", { class: "code-card-actions" }, skip, send));
  }
  // a plan to approve, or an app asking for something (code-cards.js draws them)
  function askCard(t, more) {
    const ask = t.perm.ui;
    const make = { plan: "planCard", form: "formCard", url: "urlCard" }[ask.kind];
    return window.CodeCards[make](ask, {
      more, rid: t.perm.rid, draft: t.perm.draft || (t.perm.draft = {}), auto: rank(st.maxMode) >= rank("auto"),
      answer: (allow, reply) => sendAnswer(t, allow, undefined, reply),
      onError: (e) => toast(e.message, { error: true }),
    });
  }
  // With several requests waiting, "‹ 1 / 3 ›" steps through them (the chat's .versions switcher); the card
  // shows the one picked, and falls back to the oldest when it has been answered.
  let pendingPick = null;
  function pendingNav(pos, total, go) {
    const step = (d, label, tip, icon) => h("button", { type: "button", class: "icon-btn", "aria-label": label, "data-tooltip": tip, html: icon,
      disabled: pos + d < 0 || pos + d >= total, onclick: (e) => { e.preventDefault(); go(pos + d, label); } });
    return h("span", { class: "versions code-card-nav", role: "group", "aria-label": `Waiting request ${pos + 1} of ${total}` },
      step(-1, "Previous request", "Previous", ICON.back),
      h("span", { class: "vnum", "aria-hidden": "true", text: `${pos + 1} / ${total}` }),
      step(1, "Next request", "Next", ICON.chevron));
  }
  // the approval card showing now (one that is fading out stays in the area, inert, until it is gone)
  const liveCard = () => [...els.pending.children].find((c) => !c.inert) || null;
  function settlePending() { if (!els.pending.children.length) els.pending.hidden = true; if (!els.pending.querySelector(":scope > [inert]")) els.pending.style.position = ""; }
  function paintPending() {
    const waiting = [...st.tools.values()].filter((t) => t.perm?.state === "pending");
    // An answered card leaves with "item" and a new request enters with it, but only once the session is
    // showing (a card already waiting when a session opens just appears). A repaint of the same request
    // (the "+N more" count) rebuilds the card without motion.
    if (!waiting.length) {
      const gone = liveCard();
      if (!gone && els.pending.firstElementChild) return;   // already on its way out
      if (gone && motionNow()) {
        window.Anim.leave(gone, "item", { then: () => { gone.remove(); settlePending(); } });
        return;
      }
      els.pending.hidden = true; els.pending.replaceChildren(); els.pending.style.position = "";
      return;
    }
    els.pending.hidden = false;
    // A card for another request while one is showing: the answered one fades out where it was (lifted out of
    // the flow, lined up with its old viewport rect) as the next enters, so the area never blanks.
    const enterCard = (card, was) => {
      const next = was?.perm !== card.perm;
      if (next && was && motionNow()) {
        const r0 = was.getBoundingClientRect();
        was.style.cssText = `position:absolute;width:${was.offsetWidth}px`;
        els.pending.style.position = "relative";
        els.pending.append(card);
        const c = els.pending.getBoundingClientRect();
        was.style.left = `${r0.left - c.left}px`; was.style.top = `${r0.top - c.top}px`;
        window.Anim.leave(was, "item", { then: () => { was.remove(); settlePending(); } });
        window.Anim.enter(card, "item");
        return;
      }
      for (const k of [...els.pending.children]) if (k !== was) k.remove();
      els.pending.replaceChildren(card);
      els.pending.style.position = "";
      if (motionNow() && next) window.Anim.enter(card, "item");
    };
    const pos = Math.max(0, waiting.findIndex((w) => w.perm.rid === pendingPick));
    const t = waiting[pos];
    // swaps the card's "+N more" for the switcher; a step keeps the keyboard on the button it used
    const withNav = (card) => {
      const tag = card.querySelector(".code-card-more");
      if (tag) tag.replaceWith(pendingNav(pos, waiting.length, (to, label) => {
        pendingPick = waiting[to].perm.rid; paintPending();
        const keys = liveCard()?.querySelectorAll(".code-card-nav button:not(:disabled)") || [];
        ([...keys].find((b) => b.getAttribute("aria-label") === label) || keys[0])?.focus();
      }));
      return card;
    };
    if (t.perm.questions || (t.perm.ui && window.CodeCards)) {
      // left in place while the same request waits, so a repaint doesn't take the focus out of it
      const old = liveCard(), more = waiting.length - 1;
      if (old?.perm === t.perm && old.more === more && old.pos === pos) return;
      const card = Object.assign(withNav((t.perm.questions ? questionCard : askCard)(t, more)), { perm: t.perm, more, pos });
      enterCard(card, old);
      return;
    }
    // the same request still waiting: keep the card as it is (repaints come every second while a
    // subagent runs; rebuilding threw a long diff back to its top and replayed the card's entrance)
    { const old = liveCard();
      if (old?.perm === t.perm && old.more === waiting.length - 1 && old.pos === pos) return; }
    const [title, what] = cardTitle(t);
    const body = h("div", { class: "code-card-body" });
    if (t.kind === "execute") body.append(runBlock(cmdOf(t) || t.title));
    else if (t.kind === "edit") body.append((t.perm.diff && unified(t.perm.diff, pathOf(t))) || h("div", { class: "code-path", text: pathOf(t) }));
    else if (pathOf(t)) body.append(h("div", { class: "code-path", text: pathOf(t) }));
    if (t.detail && t.kind !== "execute" && t.kind !== "edit") body.append(h("pre", { class: "cc-args", text: t.detail }));
    if (t.name === "agent" && window.Subagents && !window.Subagents.managed(t)) {
      body.append(h("p", { class: "code-warn" }, svg(ICON.warn), h("span", { text: "This kind of subagent edits files without asking you each time. Shiel's scout, builder and checker ask the way the main agent does." })));
    }
    const from = window.Subagents?.who(t, st.tools);
    if (from) body.append(h("p", { class: "code-why", text: `Asked by the ${from} subagent.` }));
    if (t.description && t.name !== "agent") body.append(h("p", { class: "code-why", text: t.description }));
    if (t.perm.trust) body.append(h("p", { class: "code-warn" }, svg(ICON.warn), h("span", { text: "This adds the plugin with --trust: its tools would run without asking you. Decline and ask Shiel to install it without --trust." })));
    const allow = h("button", { type: "button", class: "btn-primary code-allow", text: t.perm.install ? "Install" : "Allow" });
    const reject = h("button", { type: "button", class: "btn-quiet code-reject", text: t.perm.install ? "Decline" : "Reject" });
    // offered only when the server says this kind of request may be allowed for the session (never installs or trust)
    const label = !t.perm.install && !t.perm.trust ? t.perm.session : null;
    const session = label ? h("button", { type: "button", class: "btn code-allow-session", text: "Allow for session" }) : null;
    if (label) body.append(h("p", { class: "code-why", text: `${label}. Asks again for anything else, and when the session ends.` }));
    const buttons = [reject, allow, session].filter(Boolean);
    const answer = async (yes, scope) => {
      for (const b of buttons) b.disabled = true;
      try { await sendAnswer(t, yes, undefined, undefined, scope); }
      catch (e) { toast(e.message, { error: true }); for (const b of buttons) b.disabled = false; }
    };
    allow.onclick = () => answer(true);
    reject.onclick = () => answer(false);
    if (session) session.onclick = () => answer(true, "session");
    if (!t.perm.install && !t.perm.trust) {
      allow.setAttribute("aria-keyshortcuts", "Control+Enter Meta+Enter");
      reject.setAttribute("aria-keyshortcuts", "Control+Backspace Meta+Backspace");
    }
    const was = liveCard();
    enterCard(Object.assign(withNav(h("div", { class: "code-card" + (t.perm.install ? " install" : ""), role: "group", "aria-label": `Approval needed: ${title}` },
      h("div", { class: "code-card-head" },
        h("span", { class: "code-card-dot", "aria-hidden": "true" }), h("span", { class: "code-card-ask", text: "Approval needed" }),
        waiting.length > 1 ? h("span", { class: "code-card-more", text: `+${waiting.length - 1} more` }) : null),
      h("p", { class: "code-card-what" }, h("span", { text: title }), what ? h("code", { text: what }) : null),
      body, h("div", { class: "code-card-actions" }, session ? [session, reject, allow] : [reject, allow]))), { perm: t.perm, more: waiting.length - 1, pos }), was);
  }

  // ⌘/Ctrl+Enter allows and ⌘/Ctrl+Backspace rejects the standard approval card pinned above the composer. Plain
  // Enter is never taken, and neither is a chord typed in a field that holds text (it keeps its own meaning there).
  // Install, trust, question and plan cards have no shortcut: they need a deliberate click.
  document.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.isComposing || e.repeat || !["Enter", "Backspace"].includes(e.key)) return;
    if (!root.getClientRects().length || document.querySelector("dialog[open]")) return;
    const card = liveCard();
    const btn = card && card.querySelector(e.key === "Enter" ? ".code-allow" : ".code-reject");
    if (!btn || btn.disabled || !btn.hasAttribute("aria-keyshortcuts")) return;
    const a = document.activeElement;
    if (a && (a.isContentEditable || (/^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName) && a.type !== "checkbox" && a.type !== "radio" && a.type !== "button")) && (a.isContentEditable ? a.textContent : a.value).trim()) return;
    e.preventDefault(); e.stopPropagation();
    btn.click();
  }, true);

  // ---------------------------------------------------------------- message tools: copy, edit, rewind, fork
  function actBtn(svgText, label, fn, tooltip = label) {
    const b = h("button", { type: "button", "data-tooltip": tooltip, "aria-label": label, html: svgText });
    b.onclick = (e) => { e.preventDefault(); fn(b); };
    return b;
  }
  async function copyText(text, b) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = h("textarea"); ta.value = text; document.body.append(ta); ta.select();
      let copied = false;
      try { copied = document.execCommand("copy"); } catch {} finally { ta.remove(); }
      if (!copied) { toast("Couldn't copy. Select the text and copy it.", { error: true }); return; }
    }
    if (b) { const old = b.innerHTML; b.innerHTML = ICON.check + (b.hasAttribute("data-copy") ? "Copied" : ""); setTimeout(() => { b.innerHTML = old; }, 1400); }
  }
  const sessUrl = (sid, tail) => `/api/code/sessions/${encodeURIComponent(sid)}/${tail}`;
  // the messages that follow this one are on their way out: how many files would Rewind put back?
  async function pointFor(it) {
    const r = await api("GET", sessUrl(st.sid, "rewind") + `?project=${encodeURIComponent(st.project || "")}`);
    return (r.points || []).find((p) => p.pid === it.pid) || null;
  }

  // Editing sends the message again from where it was: the session is rewound to just before it first.
  function startEdit(it) {
    if (st.busy) { toast("Wait for the reply to finish, or stop it, then try again."); return; }
    st.editing = it; render();
    els.msgs.querySelector(".edit-box textarea")?.focus();
  }
  function editBox(it) {
    const ta = h("textarea", { "aria-label": "Edit message", rows: "2" });
    ta.value = it.text.trim();
    const undo = h("input", { type: "checkbox", checked: "" });
    const opt = h("label", { class: "edit-opt" }, undo, h("span", { text: "Also undo the file changes made after it" }));
    const cancel = h("button", { type: "button", class: "btn-quiet", text: "Cancel" });
    const save = h("button", { type: "button", class: "btn-primary", text: "Send" });
    const hint = h("span", { class: "edit-hint" }, "Goes back to this message and sends the new words. The replies after it are removed; fork first to keep them.",
      it.files?.length ? " Attached files are not sent again." : "");
    const box = h("div", { class: "edit-box" }, ta, h("div", { class: "edit-actions" }, hint, cancel, save), opt);
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.5) + "px"; };
    ta.addEventListener("input", grow);
    requestAnimationFrame(() => { grow(); ta.setSelectionRange(ta.value.length, ta.value.length); });
    const close = () => { st.editing = null; render(); };
    cancel.onclick = close;
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") close();
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !matchMedia("(pointer: coarse)").matches) { e.preventDefault(); save.click(); }
    });
    save.onclick = async () => {
      const text = ta.value.trim();
      if (!text || st.busy || st.rewinding) return;
      st.rewinding = true; save.disabled = cancel.disabled = true;
      let rewound = false;
      try {
        const r = await api("POST", sessUrl(st.sid, "rewind"), { project: st.project, prompt: it.pid, files: undo.checked });
        rewound = true; st.editing = null;
        noteRewind(r);
        st.busy = true; st.alive = true; emitCode("state"); render();
        await api("POST", sessUrl(st.sid, "prompt"), { text, attachments: [], project: st.project });
      } catch (e) {
        if (rewound) { st.busy = false; emitCode("state"); els.input.value = text; autosize(); render(); toast(`Went back to before the message, but sending it failed: ${e.message}. Your words are in the message box.`, { error: true }); }
        else { toast(e.message, { error: true }); save.disabled = cancel.disabled = false; }
      } finally { st.rewinding = false; }
    };
    return box;
  }
  function noteRewind(r) {
    if (r?.files?.length) noteEdit();                       // the environment panel's list of changes
    if (r?.failed?.length) toast(`Couldn't put back ${plural(r.failed.length, "file")}: ${r.failed.map(base).join(", ")}`, { error: true });
  }

  // "Rewind to here": the session goes back to just before this message. Its own dialog says what that
  // removes and lets the files stay as they are.
  async function rewindTo(it) {
    if (st.busy || st.rewinding) { toast("Wait for the reply to finish, or stop it, then try again."); return; }
    let point;
    try { point = await pointFor(it); } catch (e) { toast(e.message, { error: true }); return; }
    if (!point) { toast("This session can't be wound back to that message any more."); return; }
    const n = point.files;
    const both = h("input", { type: "radio", name: "rw", value: "both", checked: "" }), chat = h("input", { type: "radio", name: "rw", value: "chat" });
    const opt = (input, title, desc) => h("label", { class: "dlg-radio" }, input, h("span", { class: "dlg-radio-text" }, h("span", { class: "dlg-item-name", text: title }), h("span", { class: "dlg-item-meta", text: desc })));
    const cancel = h("button", { type: "button", class: "btn-quiet", text: "Cancel" });
    const go = h("button", { type: "submit", class: "btn-danger", text: "Rewind" });
    const d = h("dialog", { class: "dlg", "aria-label": "Rewind to here" },
      h("form", { class: "dlg-card", method: "dialog" },
        h("h2", { class: "dlg-title", text: "Rewind to before this message?" }),
        h("p", { class: "dlg-msg", text: "This message and everything after it leave the session. You can send it again, in new words if you like." }),
        h("div", { class: "dlg-radios", role: "radiogroup" },
          opt(both, "Conversation and code", n ? `Also puts back ${plural(n, "file")} changed since (+${point.insertions} −${point.deletions} lines)` : "No files changed since, so nothing to put back"),
          opt(chat, "Conversation only", "Leaves your files as they are now")),
        h("div", { class: "btn-row dlg-acts" }, cancel, go)));
    const shut = () => (window.Anim ? Anim.closeDialog(d, "modal").then(() => d.remove()) : (d.close(), d.remove()));
    const done = (v) => { shut(); if (v) run(chat.checked ? false : true); };
    cancel.onclick = shut;
    d.addEventListener("cancel", (e) => { e.preventDefault(); cancel.onclick(); });
    Dialog.backdrop(d, () => cancel.onclick());
    d.querySelector("form").onsubmit = (e) => { e.preventDefault(); done(true); };
    document.body.append(d);
    if (window.Anim) { Anim.guardDialog(d, "modal"); Anim.openDialog(d, "modal"); } else d.showModal();
    go.focus();
    async function run(files) {
      st.rewinding = true;
      try {
        const r = await api("POST", sessUrl(st.sid, "rewind"), { project: st.project, prompt: it.pid, files });
        noteRewind(r);
        if (!els.input.value.trim()) { els.input.value = it.text.trim(); autosize(); if (!matchMedia("(pointer: coarse)").matches) els.input.focus(); paintSend(); }
        toast(files && r.files?.length ? `Rewound. Put back ${plural(r.files.length, "file")}.` : "Rewound.");
      } catch (e) { toast(e.message, { error: true }); }
      finally { st.rewinding = false; }
    }
  }

  // "Fork from here": a new session with the conversation up to this reply. The original goes on unchanged.
  async function forkAt(turn) {
    if (st.busy || st.forking) return;
    st.forking = true;
    try {
      const from = st.list.find((x) => x.id === st.sid);
      const r = await api("POST", sessUrl(st.sid, "fork"), { project: st.project, at: turn.branch });
      st.list.unshift({ id: r.id, title: `${from?.title || "Session"} (fork)`.slice(0, 60), updatedAt: new Date().toISOString(), project: r.project || st.project, agent: r.agent, environment: r.environment, branch: r.branch, path: r.path });
      paintSessions();
      location.hash = "#code=" + r.id;
      toast("Forked. You're in the copy now; the original session is unchanged.");
      refreshList();
    } catch (e) { toast(e.message, { error: true }); }
    finally { st.forking = false; }
  }

  // ---------------------------------------------------------------- the agent's own "/" commands
  // Commands that open something in the terminal open Shiel's own control; the rest go to the agent as typed.
  function agentCommands() {
    const a = agentOf(st.sid ? (st.sessAgent || st.agent) : st.agent);
    if (!a?.commands) return [];
    const kind = "Claude Code";
    const press = (pill) => () => setTimeout(() => pill.click(), 0);   // after this click, or its menu closes again
    const mine = [
      !els.modelPill.hidden && { name: "model", desc: "Choose the model", run: press(els.modelPill) },
      !els.effortPill.hidden && { name: "effort", desc: "Set how long to think", run: press(els.effortPill) },
      { name: "permissions", desc: "Choose what runs without asking", run: press(els.modePill) },
      capsNow()?.plan && { name: "plan", desc: "Plan first: read-only until you approve", run: () => setPrefs({ mode: "plan" }) },
      st.sid && { name: "rename", desc: "Rename this session", run: () => { const s = st.list.find((x) => x.id === st.sid); if (s) renameSession(s); } },
      st.sid && { name: "rewind", desc: "Go back to your last message", run: () => {
        const it = [...st.items].reverse().find((x) => x.type === "user" && x.pid);
        if (it) rewindTo(it); else toast("There's no message to rewind to yet.");
      } },
      st.sid && { name: "tasks", desc: "Background tasks and scheduled prompts", run: () => window.SidePanel?.open() },
      { name: "resume", desc: "Find an earlier session", run: () => { if (matchMedia("(max-width: 860px)").matches) window.appShell?.openDrawer?.(); setTimeout(() => els.search.focus(), 50); } },
      { name: "mcp", desc: "Add or remove apps", run: () => window.Connectors?.open("apps") },
    ].filter(Boolean);
    const theirs = st.sid ? a.commands : a.commands.filter((c) => !["clear", "context", "usage", "cost", "recap"].includes(c.name));
    return [...mine, ...theirs.map((c) => ({ name: c.name, desc: c.desc, hint: c.hint }))].map((c) => ({ ...c, kind }));
  }

  // ---------------------------------------------------------------- sending
  const hasDraft = () => !!(els.input.value.trim() || st.files.some((a) => a.state !== "error"));
  function paintSend() {
    const busy = st.busy;
    const draft = hasDraft();
    const waiting = st.files.some((a) => a.state === "uploading");
    const split = busy && draft;                    // a reply runs and there's a draft: send becomes "queue", stop moves beside it
    els.stopSend.hidden = !split;
    els.send.classList.toggle("busy", busy && !draft);
    if (busy && !draft) {
      els.send.setAttribute("aria-label", "Stop");
      window.Tooltip?.set(els.send, "Stop");
    } else if (split) {
      els.send.setAttribute("aria-label", "Queue message");
      window.Tooltip?.set(els.send, "Queue");
    } else {
      els.send.setAttribute("aria-label", "Send");
      window.Tooltip?.set(els.send, "Send");
    }
    els.send.disabled = st.loading || st.sending || (busy ? draft && waiting : !draft || waiting || !st.project || (st.sid && st.final));
    els.input.placeholder = st.sid && st.final ? "This session has ended" : "Ask Shiel, type / for skills or @ for files";
  }
  // until the model names the session: the first line, cut short at a word
  function shortTitle(t) {
    const line = String(t).trim().split("\n")[0].trim();
    if (line.length <= 40) return line;
    const cut = line.slice(0, 40);
    return (cut.includes(" ") ? cut.slice(0, cut.lastIndexOf(" ")) : cut) + "…";
  }
  // A queued item carries its own files and leaves the composer untouched.
  // Returns whether the prompt was accepted.
  async function send(from = null) {
    const text = from ? String(from.text || "") : els.input.value.trim();
    if (!from) { st.files = st.files.filter((a) => a.state !== "error"); paintFiles(); }
    const files = from ? from.files : st.files;
    if ((!text && !files.length) || st.sending || st.loading) return false;
    const isCompact = /^\s*\/(?:compact|compress)(?:\s|$)/i.test(text);
    if (isCompact && !st.sid) { toast("Nothing to compact yet."); return false; }
    st.compacting = isCompact;
    st.sending = true; paintSend();
    let ok = false;
    try {
      if (!st.sid) {
        const r = await api("POST", "/api/code/sessions", { project: st.project, prefs: st.prefs, ...(st.agent ? { agent: st.agent } : {}),
          ...(projectOf(st.project)?.git === true ? { environment: envChoice, ...(st.base[st.project] ? { base: st.base[st.project] } : {}) } : {}) });
        const used = st.base[st.project];
        if (used && r.environment !== "worktree" && projectOf(st.project)) projectOf(st.project).branch = used;   // Local switched the folder
        delete st.base[st.project]; delete st.branches[st.project];   // the next new session starts from what is checked out now
        if (!from) { dropDraft("new"); draftSlot = r.id; }   // the words stay in the box while they are sent; they belong to the new session now
        st.list.unshift({ id: r.id, title: shortTitle(text || st.files[0]?.name || "New session"), updatedAt: new Date().toISOString(), project: r.project || st.project, agent: r.agent, environment: r.environment, branch: r.branch, path: r.path });
        history.replaceState(null, "", "#code=" + r.id);
        open(r.id);
      }
      // show the processing indicator now: a cold agent can take seconds to accept the prompt
      st.busy = true; st.alive = true; emitCode("state"); render();
      const sid = st.sid, project = st.project;
      const attachments = files.length ? await uploadFiles(sid, files, project) : [];
      const turns = st.turns;
      await api("POST", `/api/code/sessions/${encodeURIComponent(sid)}/prompt`, { text, attachments, project });
      for (const a of files) if (a.preview) URL.revokeObjectURL(a.preview);
      if (sid !== st.sid) { if (!from) dropDraft(sid); ok = true; return true; }   // sent from a session we left: its saved draft is stale
      if (!from) { st.files = st.files.filter((a) => !files.includes(a)); paintFiles(); }
      // a command like /usage can be over before this returns: don't call it working again
      st.busy = st.turns === turns; st.alive = true; emitCode("state");
      if (!from) { els.input.value = ""; autosize(); saveDraft(); }
      if (!st.es) connect();
      ok = true;
    } catch (e) { if (!from || from.sid === st.sid) { st.busy = false; st.compacting = false; emitCode("state"); } toast(e.message, { error: true }); }
    finally { st.sending = false; render(); }
    return ok;
  }
  async function stop() {
    try { await api("POST", `/api/code/sessions/${encodeURIComponent(st.sid)}/cancel`, {}); } catch (e) { toast(e.message, { error: true }); }
  }

  // ---------------------------------------------------------------- queue (drafts made while a reply runs)
  function filesSummary(files) {
    if (!files?.length) return "";
    if (files.length === 1) return files[0].name || "1 attachment";
    return `${files.length} attachments`;
  }
  function queueDraft() {
    if (st.files.some((a) => a.state === "uploading")) { toast("Wait for the attachments to finish uploading."); return; }
    const text = els.input.value.trim();
    const files = st.files.filter((a) => a.state !== "error");
    if (!text && !files.length) return;
    if (!st.sid) { send(); return; }   // no session yet: this is a first message, not a queue
    const q = queues.get(st.sid) || [];
    q.push({ id: Math.random().toString(36).slice(2), text, files });
    queues.set(st.sid, q);
    saveQueues();
    st.files = [];
    els.input.value = "";
    saveDraft();
    paintFiles(); autosize(); paintSend(); paintQueued();
  }
  function paintQueued() {
    const q = st.sid ? queues.get(st.sid) || [] : [];
    // queued items are immutable once added, so their ids are a sufficient change signature
    const paused = queuePaused.has(st.sid);
    const sig = st.sid + "|" + paused + "|" + st.busy + "|" + flushBusy + "|" + q.map((x) => x.id).join(",");
    els.queued.classList.toggle("is-paused", paused);
    if (sig === queuedSig) return;
    queuedSig = sig;
    // Like Chat's queue: the strip and its rows animate only for changes made in the open session; a row is
    // reused by id, so a repaint never replays; the rows left over close up as a removed one fades out.
    const A = window.Anim, same = queuedSid === st.sid && motionNow();
    queuedSid = st.sid;
    if (!q.length) {
      const clear = () => { els.queued.hidden = true; els.queued.replaceChildren(); };
      if (same && !els.queued.hidden) A.leave(els.queued, "item", { then: clear });
      else { A.cancel(els.queued); clear(); }
      return;
    }
    const appearing = els.queued.hidden || els.queued.inert;
    els.queued.hidden = false;
    if (appearing) { if (same) A.enter(els.queued, "item"); else A.cancel(els.queued); }
    const head = h("div", { class: "cq-head" },
      h("div", { class: "cq-status" },
        h("span", { class: "cq-dot", "aria-hidden": "true" }),
        h("span", { text: paused ? `Paused · ${q.length} ${q.length === 1 ? "message" : "messages"}` : q.length === 1 ? "Up next" : `Queued · ${q.length}` })),
      paused && !st.busy && h("button", { type: "button", class: "btn-quiet small cq-head-btn", text: "Resume", onclick: () => { queuePaused.delete(st.sid); flushFailedAt = 0; paintQueued(); flushQueued(); } }));
    const list = els.queued.querySelector(":scope > .cq-list") || h("div", { class: "cq-list", role: "list" });
    if (!same) list.replaceChildren();
    const prevRows = new Map();
    for (const r of list.children) if (r.dataset.k && !r.inert) prevRows.set(r.dataset.k, r);
    const rows = [];
    q.forEach((item, idx) => {
      const old = prevRows.get(item.id);
      if (old) { old.firstElementChild.textContent = String(idx + 1); syncMove(old, idx, q.length); rows.push([item.id, old]); return; }
      const clean = String(item.text || "").replace(/\s+/g, " ").trim();
      const tx = h("div", { class: "cq-text" },
        h("div", { class: "cq-preview", text: clean || filesSummary(item.files) || "Message" }));
      // files can't be stored: say so, so a reload doesn't look like it kept them
      if (item.files?.length) tx.append(h("div", { class: "cq-meta", text: (clean ? filesSummary(item.files) + " · " : "") + "Not kept if the page reloads" }));
      const tools = h("div", { class: "cq-tools" },
        h("button", { type: "button", class: "cq-btn", "aria-label": "Edit queued message", "data-tooltip": "Edit", html: ICON.edit, onclick: () => editQueued(item) }),
        h("button", { type: "button", class: "cq-btn cq-up", "aria-label": "Move message up", "data-tooltip": "Move up", html: ICON.up, onclick: () => moveQueued(item, -1) }),
        h("button", { type: "button", class: "cq-btn cq-down", "aria-label": "Move message down", "data-tooltip": "Move down", html: ICON.down, onclick: () => moveQueued(item, 1) }),
        h("button", { type: "button", class: "cq-btn danger", "aria-label": "Remove queued message", "data-tooltip": "Remove", html: ICON.trash, onclick: () => removeQueued(item) }),
        h("button", { type: "button", class: "cq-btn cq-more", "aria-label": "Queued message actions", "aria-haspopup": "menu", "data-tooltip": "Actions", html: ICON.more, onclick: (e) => openQueuedMenu(e, item) }));
      const row = h("div", { class: "cq-item", role: "listitem" }, h("span", { class: "cq-num", text: String(idx + 1) }), tx, tools);
      row.dataset.k = item.id;
      syncMove(row, idx, q.length);
      rows.push([item.id, row]);
    });
    const keep = new Set(rows.map(([k]) => k));
    const gone = [...prevRows].filter(([k]) => !keep.has(k)).map(([, r]) => r);
    const kept = rows.filter(([k]) => prevRows.has(k)).map(([, r]) => r);
    const animate = same && !appearing;
    const rects = new Map(); if (animate) for (const r of gone) rects.set(r, r.getBoundingClientRect());
    const mutate = () => {
      for (const r of gone) {
        if (!animate) { r.remove(); continue; }
        r.style.cssText = `position:absolute;left:0;top:${r.offsetTop}px;width:${r.offsetWidth}px`;
        // the strip shrinks under the row: let it fade where it was instead of being clipped away
        els.queued.style.overflow = list.style.overflow = "visible";
        A.leave(r, "item", { then: () => { r.remove(); if (!list.querySelector(":scope > [inert]")) els.queued.style.overflow = list.style.overflow = ""; } });
      }
      list.append(...rows.map(([, r]) => r));
      const oldHead = els.queued.querySelector(":scope > .cq-head");
      if (oldHead) oldHead.replaceWith(head); else els.queued.prepend(head);
      if (list.parentNode !== els.queued) els.queued.append(list);
      // the strip is bottom-anchored and shrinks: a leaving row stays at its old viewport position
      if (animate && gone.length) { const lr = list.getBoundingClientRect(); for (const r of gone) r.style.top = `${rects.get(r).top - lr.top + list.scrollTop}px`; }
    };
    if (animate) {
      A.flip(kept, mutate);
      A.stagger(rows.filter(([k]) => !prevRows.has(k)).map(([, r]) => r), "item", { each: .04 });
    } else mutate();
  }
  function openQueuedMenu(e, item) {
    const r = e.currentTarget.getBoundingClientRect();
    const q = (st.sid && queues.get(st.sid)) || [], i = q.indexOf(item);
    window.ContextMenu?.show?.({ x: r.right, y: r.bottom + 4 }, [
      { label: "Edit", icon: ICON.edit, run: () => editQueued(item) },
      ...(q.length > 1 ? [
        { label: "Move up", icon: ICON.up, disabled: i === 0, run: () => moveQueued(item, -1) },
        { label: "Move down", icon: ICON.down, disabled: i === q.length - 1, run: () => moveQueued(item, 1) },
      ] : []),
      { separator: true },
      { label: "Remove", icon: ICON.trash, danger: true, run: () => removeQueued(item) },
    ], { label: "Queued message" });
  }
  // a row's Move up / Move down: only with more than one message, and not past either end
  function syncMove(row, idx, total) {
    const up = row.querySelector(".cq-up"), dn = row.querySelector(".cq-down");
    if (up) { up.hidden = dn.hidden = total < 2; up.disabled = idx === 0; dn.disabled = idx === total - 1; }
  }
  function moveQueued(item, delta) {
    const q = st.sid && queues.get(st.sid);
    if (!q || flushBusy) return;
    const i = q.indexOf(item), j = i + delta;
    if (i < 0 || j < 0 || j >= q.length) return;
    [q[i], q[j]] = [q[j], q[i]];
    saveQueues(); paintQueued();
  }
  async function editQueued(item) {
    if (hasDraft() && !await Dialog.confirm("Replace your current draft with this queued message?", { ok: "Replace" })) return;
    const q = st.sid && queues.get(st.sid);
    if (!q || flushBusy) return;
    const i = q.indexOf(item);
    if (i < 0) return;
    q.splice(i, 1);
    if (!q.length) queues.delete(st.sid);
    saveQueues();
    restoreDraft(item);
    paintQueued();
  }
  function removeQueued(item) {
    const q = st.sid && queues.get(st.sid);
    if (!q || flushBusy) return;
    const i = q.indexOf(item);
    if (i < 0) return;
    q.splice(i, 1);
    for (const a of item.files || []) if (a.preview) URL.revokeObjectURL(a.preview);
    if (!q.length) { queues.delete(st.sid); queuePaused.delete(st.sid); }
    saveQueues();
    paintQueued(); paintSend();
  }
  // put a queued message back in the composer to edit or send normally
  function restoreDraft(item) {
    for (const a of st.files) if (a.preview) URL.revokeObjectURL(a.preview);
    st.files = item.files || [];
    els.input.value = item.text || "";
    paintFiles(); autosize(); paintSend(); saveDraftSoon();
    els.input.focus({ preventScroll: true });
    els.input.setSelectionRange(els.input.value.length, els.input.value.length);
  }
  // the session went idle: send the next queued message (its files travel with it; the composer is untouched)
  async function flushQueued() {
    if (flushBusy || !st.sid || st.busy || st.sending || st.loading || !st.alive || st.final) return;
    if (queuePaused.has(st.sid) || Date.now() - flushFailedAt < 3000) return;
    const q = queues.get(st.sid);
    if (!q?.length) return;
    flushBusy = true;
    paintQueued();
    const sid = st.sid, item = q[0];
    let ok = false;
    try { ok = await send({ text: item.text, files: item.files || [], sid }); }
    finally { flushBusy = false; }
    {
      if (ok) {
        const i = q.indexOf(item);
        if (i >= 0) q.splice(i, 1);
        if (!q.length) queues.delete(sid);
        saveQueues();
        paintQueued();
      } else {
        flushFailedAt = Date.now();
        queuePaused.add(sid);
        paintQueued();
      }
    }
    paintFiles(); paintSend(); paintQueued();
    if (sid !== st.sid) schedule();
    if (ok && !st.busy && queues.get(sid)?.length) schedule();   // an instant command: keep draining the queue
  }

  // ---------------------------------------------------------------- routing
  function route() {
    if (!location.hash.startsWith("#code")) { close(); return; }
    const sid = location.hash.match(/^#code=([\w-]+)/)?.[1];
    if (st.started && sid && st.list.some((s) => s.id === sid)) { open(sid); return; }
    if (st.started && !sid) { if (st.sid) showEmpty(); return; }
    start().then(() => {
      const sid = location.hash.match(/^#code=([\w-]+)/)?.[1];
      if (sid && (sid !== st.sid || !st.es)) open(sid);
      else if (!sid && st.sid) showEmpty();
      else if (!sid && !draftSlot) loadDraft("new");   // a fresh page on the new-session composer: its saved words
    });
  }
  addEventListener("hashchange", route);
  window.addEventListener("modechange", (e) => { if (e.detail.mode !== "code") close(); });
  fetch("/api/config", { cache: "no-store" }).then((r) => r.ok ? r.json() : null).then((c) => {
    if (c?.code) {
      tab.hidden = false; st.lora = !!c.lora_available;
      if (st.started) paintPrefs();
      if (location.hash.startsWith("#code")) route();
    }
  }).catch(() => {});
  // The transcript's diff block for a changed file (repo-relative path), the latest one; null if none is shown
  function diffFor(path) {
    const want = String(path || "").replace(/^\.?\//, "");
    if (!want || !els.msgs) return null;
    let hit = null;
    for (const n of els.msgs.querySelectorAll(".code-diff .code-path")) {
      const t = n.getAttribute("title") || n.textContent || "";
      if (t === want || t.endsWith("/" + want) || want.endsWith("/" + t)) hit = n;
    }
    return hit?.closest(".code-diff") || null;
  }
  window.CodeView = { open: (sid) => { nav(sid ? "code=" + sid : "code"); }, newSession: () => newSession(),
    // Esc in app.js stops a running turn: busy now, and stop it
    isBusy: () => !!st.busy,
    stop: () => { if (st.sid && st.busy) return stop(); },
    state: () => ({ sid: st.sid, project: st.project, busy: !!st.busy, alive: st.alive !== false }),
    prefill(text) {
      if (!els.input || (st.sid && st.final)) return false;
      if (!els.input.value.trim()) {
        els.input.value = text;
        autosize();
        els.input.dispatchEvent(new Event("input", { bubbles: true }));
      }
      els.input.focus();
      els.input.setSelectionRange(els.input.value.length, els.input.value.length);
      return true;
    },
    hasFile: (path) => !!diffFor(path),
    // opens the step that changed this file and scrolls to its diff
    revealFile(path) {
      const d = diffFor(path); if (!d) return false;
      for (let x = d.closest("details"); x; x = x.parentElement.closest("details")) x.open = true;   // the step, and the group it is in
      d.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      d.classList.add("pc-flash"); setTimeout(() => d.classList.remove("pc-flash"), 1600);
      return true;
    } };
  // Read-only access for the command palette (palette.js) and Export (export.js); nothing here changes the view.
  Object.assign(window.CodeView, {
    // the sessions and projects as Code has them now (empty until Code has been opened once; load() fills them)
    snapshot: () => ({ sessions: st.list.map((s) => ({ ...s })), projects: st.projects.map((p) => ({ ...p })) }),
    // like snapshot(), fetching the two lists first when Code was never opened; never touches the view
    async load() {
      if (st.started || localCode()) return window.CodeView.snapshot();
      if (!window.CodeView._loading) window.CodeView._loading = (async () => {
        try {
          const [s, l] = await Promise.all([api("GET", "/api/code/status"), api("GET", "/api/code/sessions?project=all")]);
          return { sessions: l.sessions || [], projects: s.projects || [] };
        } catch { return { sessions: [], projects: [] }; }
        finally { setTimeout(() => { window.CodeView._loading = null; }, 30000); }
      })();
      return window.CodeView._loading;
    },
    // a session's whole replay, for export: { session, state, frames } (the frames the session view is built from)
    async transcript(sid) {
      const meta = st.list.find((x) => x.id === sid) || null;
      const project = meta?.project || (st.sid === sid ? st.project : "") || "";
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
      let r;
      try { r = await fetch(codePath(`/api/code/sessions/${encodeURIComponent(sid)}/events?project=${encodeURIComponent(project)}&from=0&epoch=`), { cache: "no-store", signal: ctl.signal }); }
      catch { clearTimeout(timer); throw new Error("Couldn't reach the server. Check your connection and try again."); }
      if (r.status === 401) { clearTimeout(timer); dispatchEvent(new Event("shiel:signedout")); throw new Error("You've been signed out."); }
      if (!r.ok || !r.body) { clearTimeout(timer); throw new Error(`The server returned ${r.status}.`); }
      const reader = r.body.getReader(), dec = new TextDecoder();
      let buf = "", state = null, until = null, last = 0;
      const frames = [];
      try {
        read: for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let cut;
          while ((cut = buf.search(/\r?\n\r?\n/)) >= 0) {
            const block = buf.slice(0, cut); buf = buf.slice(cut).replace(/^\r?\n\r?\n/, "");
            let ev = "message", data = "";
            for (const line of block.split(/\r?\n/)) {
              if (line.startsWith("event:")) ev = line.slice(6).trim();
              else if (line.startsWith("data:")) data += (data ? "\n" : "") + line.slice(5).replace(/^ /, "");
            }
            if (!data) continue;
            let j; try { j = JSON.parse(data); } catch { continue; }
            if (ev === "state") { state = j; until = typeof j.replay_until === "number" ? j.replay_until : 0; }
            else { frames.push(j); if (typeof j.n === "number") last = Math.max(last, j.n); }
            if (until !== null && last >= until) break read;
          }
        }
      } catch (e) { if (!frames.length) throw new Error("Couldn't read this session. Try again."); }
      finally { clearTimeout(timer); ctl.abort(); }
      return { session: meta, state, frames };
    },
  });
})();
