// The app shell (modes, routing, theme) and the chat view.
// Chats live on the server per account (see api.js); this file keeps a working copy.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const $ = (s) => document.querySelector(s);
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const els = {
    drawer: $("#drawer"), scrim: $("#scrim"), chatList: $("#chatList"), modes: $("#profileModes"), search: $("#chatSearch"), userLine: $("#userLine"),
    thread: $("#thread"), messages: $("#messages"), empty: $("#empty"), greeting: $("#greeting"), greetingSub: $("#greetingSub"), greetRecent: $("#greetRecent"),
    form: $("#composer"), input: $("#input"), send: $("#send"), stopReply: $("#stopReply"), queue: $("#chatQueue"), effortBtn: $("#effortBtn"), modePill: $("#modePill"), starters: $("#starters"), writeActs: $("#writeActs"),
    profilePill: $("#profilePill"), modelPill: $("#modelPill"), web: $("#webToggle"), file: $("#fileInput"), attachments: $("#attachments"),
    dot: $("#statusDot"), model: $("#modelName"),
    drawerStatus: $("#drawerStatus"), drawerDot: $("#drawerStatusDot"), drawerModel: $("#drawerModelName"), drawerOff: $("#drawerModelOff"),
    drop: $("#dropHint"),
  };
  // the title bar at the top of the thread (index.html #chatTitle): the chat's name, its profile, "Working"
  const bar = { head: $("#chatTitle"), name: $("#chatTitleName"), busy: $("#chatTitleBusy"), busyText: $("#chatTitleBusy .live-text"), profile: $("#chatTitleProfile") };
  const coarse = matchMedia("(pointer: coarse)").matches;
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  // ---------------------------------------------------------------- jump to latest
  // The floating "Jump to latest" button of a scrolling thread (Chat here, Code in code.js through
  // window.JumpLatest). It sits in a zero-height anchor right after the thread, so it floats over the
  // thread's bottom edge and, by position in the flow, can never cover the queue strip or the composer
  // (and so the approval cards in it), with or without the phone keyboard. It shows while the reader is
  // more than JUMP_GAP px above the end, with a dot once output arrived meanwhile; a click re-anchors with
  // a smooth scroll (instant under reduced motion). attach(thread, { onJump }) -> { update, fresh, reset }:
  // update() re-reads the position (scroll, new content, resize), fresh() notes output that arrived while
  // away, reset() hides it at once (another chat or session opened).
  const JumpLatest = (() => {
    const JUMP_GAP = 180;
    function attach(thread, { onJump } = {}) {
      const anchor = el("div", "jump-anchor");
      const btn = el("button", "icon-btn jump-bottom");
      btn.type = "button"; btn.hidden = true;
      btn.setAttribute("aria-label", "Jump to latest");
      btn.dataset.tooltip = "Jump to latest";
      btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>';
      btn.append(el("span", "jump-dot"));
      anchor.append(btn);
      thread.after(anchor);
      let shown = false, jumping = 0;
      const gapOf = () => thread.scrollHeight - thread.scrollTop - thread.clientHeight;
      function set(on) {
        if (on === shown) return;
        shown = on;
        if (on) { btn.hidden = false; window.Anim?.enter(btn, "pop"); }
        else if (window.Anim) window.Anim.leave(btn, "pop", { then: () => { if (!shown) { btn.hidden = true; delete btn.dataset.fresh; } } });
        else { btn.hidden = true; delete btn.dataset.fresh; }
      }
      function update() {
        const gap = gapOf();
        if (jumping && gap <= JUMP_GAP) { clearTimeout(jumping); jumping = 0; }   // arrived
        set(!jumping && gap > JUMP_GAP);
      }
      btn.addEventListener("click", () => {
        onJump?.();
        delete btn.dataset.fresh;
        jumping = setTimeout(() => { jumping = 0; update(); }, 1200);
        set(false);
        thread.scrollTo({ top: thread.scrollHeight, behavior: window.Anim?.reduced() ? "auto" : "smooth" });
      });
      if (window.ResizeObserver) new ResizeObserver(update).observe(thread);   // the keyboard, a window resize
      return {
        update,
        fresh() { if (shown || gapOf() > JUMP_GAP) btn.dataset.fresh = "1"; },
        reset() { clearTimeout(jumping); jumping = 0; delete btn.dataset.fresh; shown = false; window.Anim?.cancel(btn); btn.hidden = true; },
      };
    }
    return { attach };
  })();
  window.JumpLatest = JumpLatest;

  let list = [];                 // [{id, title, created, updated, pinned, archived, rev}]
  const docs = new Map();        // id -> full chat
  let current = null;            // open chat (may not be on the server yet)
  let pending = [];              // attachments in the composer
  const QUEUE_KEY = "shiel.chatQueues.v1";
  const DRAFT_KEY = "shiel.chatDrafts.v1";   // half-written messages, per chat (see "composer drafts")
  let drafts = {};               // slot (chat id, or "new") -> {text, files, at}: this page's copy of DRAFT_KEY
  let draftSlot = null;          // the slot the composer's content belongs to (null until the first load)
  const queues = new Map();      // chatId -> [{id, text, files}]
  const queuePaused = new Set(); // chatIds whose queue is paused after stop/error
  const pendingSteers = new Map(); // chatId -> {id, text, files} waiting for active step boundary
  const followers = new Map();   // assistant message -> follower state
  const openSteps = new Set();   // step ids the user expanded
  let loraAvailable = false;
  let modelsList = [];
  let multiModel = false;
  let defaultModelId = "";
  let configModelName = "Shiel";
  let defaultThinks = true;   // false: the default model can't think, so there is no Answers / Thinking choice
  let effortLevels = {};      // model id -> the thinking levels its template honors ([]: on/off only; missing: unknown)
  let signedOut = false;
  let authMode = "local";

  const S = () => window.Api.settings;

  // ---------------------------------------------------------------- icons
  const icon = {
    copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    retry: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0113.7-5.6L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 01-13.7 5.6L4 15.5M4 20v-4.5h4.5"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
    chevron: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
    left: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
    x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
    photo: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="M20.5 16l-5-5-8 8"/></svg>',
    film: '<svg viewBox="0 0 24 24"><rect x="3.5" y="5" width="17" height="14" rx="2"/><path d="M10 9.5v5l4.5-2.5z"/></svg>',
    page: '<svg viewBox="0 0 24 24"><path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/></svg>',
    warn: '<svg viewBox="0 0 24 24"><path d="M12 4l9 16H3z"/><path d="M12 10v4M12 17.5v.01"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
    archive: '<svg viewBox="0 0 24 24"><path d="M4 5h16v4H4zM5.5 9v9a1.5 1.5 0 001.5 1.5h10a1.5 1.5 0 001.5-1.5V9M10 13h4"/></svg>',
    link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3a4 4 0 005.7 5.7l1-1"/></svg>',
    read: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M8.5 12.5l2.5 2.5 4.5-5"/></svg>',
    pin: '<svg viewBox="0 0 24 24"><path d="M9 4h6l-1 5 3 3H7l3-3zM12 12v8"/></svg>',
    tool: '<svg viewBox="0 0 24 24"><path d="M14.5 6.5a4 4 0 00-5.3 5.3L4 17l3 3 5.2-5.2a4 4 0 005.3-5.3l-2.5 2.5-2.5-2.5z"/></svg>',
    memory: '<svg viewBox="0 0 24 24"><path d="M7 4h10v16l-5-3.5L7 20z"/></svg>',
    skill: '<svg viewBox="0 0 24 24"><path d="M5 4.5h9.5l4.5 4.5v10.5H5z"/><path d="M14.5 4.5V9H19M8.5 13l2 2 4-4.5"/></svg>',
    sendNow: '<svg viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
    steer: '<svg viewBox="0 0 24 24"><path d="M9 10l6-6 6 6"/><path d="M4 20h7a4 4 0 004-4V4"/></svg>',
    up: '<svg viewBox="0 0 24 24"><path d="M18 15l-6-6-6 6"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  };

  // ---------------------------------------------------------------- profiles & models
  const profilesList = () => { const ps = S().profiles; return Array.isArray(ps) && ps.length ? ps : [{ id: "normal", name: "Normal", lora: 0 }]; };
  const profileById = (id) => { const ps = profilesList(); return ps.find((p) => p.id === id) || ps[0]; };
  const modelById = (id) => modelsList.find((m) => m.id === id) || modelsList.find((m) => m.id === defaultModelId) || modelsList[0] || null;
  // Composer controls: "simple" shows Answers (Fast / Balanced / Quality, resolved by the server);
  // "advanced" shows Thinking and Model. Unset: advanced if the account chose a thinking level other than
  // High, the old default that every account saved with its other settings.
  function controlsKind() {
    const d = S().defaults || {};
    if (d.controls === "simple" || d.controls === "advanced") return d.controls;
    return d.effort && d.effort !== "high" ? "advanced" : "simple";
  }
  // Advanced Thinking: Off plus the levels the chosen model's template renders differently. Many templates
  // ignore the level (Qwen3): those get Off and On. Unknown (model not loaded, server down): every level.
  const EFFORT_OPTIONS = [
    { value: "off", label: "Off", desc: "Fastest, no thinking" },
    { value: "low", label: "Low", desc: "Brief thinking" },
    { value: "medium", label: "Medium", desc: "Some thinking" },
    { value: "high", label: "High", desc: "Thorough thinking" },
    { value: "xhigh", label: "Max", desc: "Deepest thinking" },
  ];
  function effortOptions(mid) {
    const lv = effortLevels[mid];
    if (!Array.isArray(lv)) return EFFORT_OPTIONS.filter((o) => o.value !== "medium");
    if (!lv.length) return [EFFORT_OPTIONS[0], { value: "high", label: "On", desc: "Thinks before answering" }];
    const known = EFFORT_OPTIONS.filter((o) => o.value !== "off" && lv.includes(o.value));
    return [EFFORT_OPTIONS[0], ...(known.length ? known : lv.map((v) => ({ value: v, label: v[0].toUpperCase() + v.slice(1) })))];
  }
  // The saved level, or the nearest one the chosen model offers (a level its template rejects would fail).
  function effectiveEffort(chat) {
    const e = S().defaults?.effort || "high";
    if (e === "off") return e;
    const opts = effortOptions(chosenModelId(chat));
    if (opts.some((o) => o.value === e)) return e;
    return opts.some((o) => o.value === "high") ? "high" : opts[opts.length - 1].value;
  }
  function modelThinks(mid) {
    const m = modelsList.find((x) => x.id === mid);
    return m ? m.thinking !== false : defaultThinks;
  }
  const ANSWER_MODES = ["fast", "balanced", "quality"];
  const ANSWER_LABELS = { fast: "Fast", balanced: "Balanced", quality: "Quality" };
  const answerMode = () => (ANSWER_MODES.includes(S().defaults?.mode) ? S().defaults.mode : "balanced");
  function chosenModelId(chat) {
    if (chat?.model && (!modelsList.length || modelsList.some((m) => m.id === chat.model))) return chat.model;
    const def = S().defaults?.model;
    if (def && modelsList.some((m) => m.id === def)) return def;
    return defaultModelId || modelsList[0]?.id || "";
  }
  // The profile shown in the sidebar: its chats are listed, and new chats start in it.
  const modeId = () => profileById(S().defaults?.profile).id;
  // The profile a chat uses. A new chat takes the one picked next to the message box; older chats
  // (from before profiles) count as Unfiltered if their latest reply used it (as the server decides).
  function chatProfile(chat) {
    if (!chat?.messages?.length) return profileById(chat?.profile || S().defaults?.profile);
    let id = chat.profile;
    if (id == null) {
      const replies = chat.messages.filter((m) => m.role === "assistant" && !m.streaming);
      if (replies.at(-1)?.lora && profilesList().some((p) => p.id === "unfiltered")) id = "unfiltered";
    }
    return profileById(id);
  }

  // ================================================================ shell
  function applyDisplay() {
    const d = S().display || {};
    const root = document.documentElement;
    const theme = d.theme === "light" || d.theme === "dark" ? d.theme : "system";
    root.dataset.theme = theme;
    const dark = theme === "dark" || (theme === "system" && matchMedia("(prefers-color-scheme: dark)").matches);
    const was = root.dataset.resolvedTheme;
    root.dataset.resolvedTheme = dark ? "dark" : "light";
    // replies are always Inter
    root.dataset.font = "sans";
    root.dataset.size = ["xs", "s", "m", "l"].includes(d.size) ? d.size : "m";
    // technical details (reply speed) stay hidden unless turned on in Settings; off for new accounts
    root.dataset.details = d.techDetails === true ? "on" : "off";
    for (const m of document.querySelectorAll('meta[name="theme-color"]')) m.content = dark ? "#000000" : "#0A0A0B";   // the ground
    if (was && was !== root.dataset.resolvedTheme && current) renderThread(); // diagrams follow the theme
  }
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", applyDisplay);

  // Focus rings are for the keyboard. A tap or click marks the page so CSS hides them; Tab, or any key
  // outside a text field, brings them back.
  addEventListener("pointerdown", () => document.documentElement.classList.add("by-pointer"), true);
  addEventListener("keydown", (e) => {
    if (e.key === "Tab" || !e.target.closest?.("input, textarea, [contenteditable]")) document.documentElement.classList.remove("by-pointer");
  }, true);

  // Composer controls and their menus don't care whether the keyboard is up. Pressing a button moves
  // focus off the message box, which drops the keyboard (and the keyboard layout, leaving an open menu
  // floating where the box used to be). While a text field has focus, hold back the mousedown (sent for
  // a mouse press and for a finished tap, never for a scroll) so focus, caret and keyboard stay put;
  // the action itself is still on click.
  addEventListener("mousedown", (e) => {
    if (!e.target.closest?.(".composer button, .composer label.attach, .pill-menu button, .jump-bottom")) return;
    if (document.activeElement?.matches?.("textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=file])")) e.preventDefault();
  }, true);

  // iOS also zooms into the small menus (thinking level, profile, image settings) when they open. maximum-scale
  // stops that there while pinch-to-zoom keeps working, as iOS ignores it for gestures. Elsewhere it would
  // turn pinch-to-zoom off, and nothing else zooms on focus, so iOS only.
  if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) {
    const vp = document.querySelector('meta[name="viewport"]');
    if (vp && !/maximum-scale/.test(vp.content)) vp.content += ", maximum-scale=1";
  }

  let mode = null;
  function setMode(m, { fromRoute = false } = {}) {
    m = m === "image" || m === "code" ? m : "chat";
    if (!fromRoute) {
      if (m === "image" && !location.hash.startsWith("#image")) nav("image");
      if (m === "code" && !location.hash.startsWith("#code")) { const sid = window.CodeView?.state().sid; nav(sid ? "code=" + sid : "code"); }
      if (m === "chat" && /^#(image|code|settings|archive|connectors)/.test(location.hash)) nav(current ? "c=" + current.id : "");
      return;
    }
    for (const b of document.querySelectorAll(".modes [data-mode]")) b.setAttribute("aria-current", String(b.dataset.mode === m));
    if (mode === m) return;
    mode = m;
    document.body.dataset.mode = m;
    $("#view-chat").hidden = m !== "chat";
    $("#view-image").hidden = m !== "image";
    $("#view-code").hidden = m !== "code";
    $("#drawerTitle").textContent = m === "code" ? "Sessions" : "Chats";
    $("#openDrawer").setAttribute("aria-label", m === "code" ? "Open session list" : "Open chat list");
    $("#newChatTop").setAttribute("aria-label", m === "code" ? "New session" : "New chat");
    window.Tooltip?.set($("#newChatTop"), m === "code" ? "New session" : "New chat");
    closeDrawer();
    openPillMenu?.close();
    window.dispatchEvent(new CustomEvent("modechange", { detail: { mode: m } }));
  }
  // ---------------------------------------------------------------- custom pill menus
  // Floating listbox popovers anchored to composer/control pills (replaces native <select>).
  // Mounted on document.body so horizontally scrolling mobile tool rows never clip them.
  let openPillMenu = null;
  // Besides plain options a menu may carry: `top` (a function returning a node shown under the heading, e.g. a
  // segmented control; its buttons carry data-pm-focus to join the arrow-key ring), `note` (a string or function: a
  // line of help under the list), `search` (show a filter box when there are more options than this).
  // On a phone (≤ 860px) every menu is a bottom sheet instead (the side panel's card): it slides up over a scrim.
  // On a touch screen the filter box is not focused for you: that would raise the keyboard before anyone asked.
  function createPillMenu(btn, { heading = "", options = [], value = "", onSelect = () => {}, top = null, note = null, search = 0 } = {}) {
    let opts = options;
    let cur = value;
    let disabled = false;
    let pop = null;
    let scrim = null;   // behind a phone's bottom sheet
    let find = null;    // its search field
    let lastGone = null;   // the menu that is still fading out: { pop, scrim, find, sig }
    let undrag = null;     // detaches the sheet's drag-to-dismiss (sheetdrag.js)
    const valEl = btn.querySelector(".menu-val");
    const checkSvg = '<svg class="pill-opt-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
    const plusSvg = '<svg class="pill-opt-ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';

    function syncLabel() {
      const hit = opts.find((o) => !o.separator && !o.action && o.value === cur);
      if (valEl) valEl.textContent = hit ? (hit.shortLabel ?? hit.label) : (opts.find((o) => !o.separator && !o.action)?.label || "");
    }

    // What a built menu shows, to tell whether a leaving one can come back as it is (null: never, its top is dynamic).
    function menuSig() {
      if (typeof top === "function") return null;
      const help = typeof note === "function" ? note() : note;
      return JSON.stringify([matchMedia("(max-width: 860px)").matches, heading, cur, help || "",
        opts.map((o) => [o.label, o.value, o.desc, o.disabled, o.separator, o.action, o.spicy])]);
    }

    function place() {
      if (!pop) return;
      if (scrim) { pop.style.maxHeight = ""; return; }   // a sheet sits at the bottom of the screen (shiel.css)
      const r = btn.getBoundingClientRect();
      const pad = 8, gap = 6;
      // the visible height: an on-screen keyboard is left out, so the menu never sits behind it
      const vh = Math.min(innerHeight, window.visualViewport ? visualViewport.offsetTop + visualViewport.height : innerHeight);
      const spaceAbove = r.top - pad - gap;
      const spaceBelow = vh - r.bottom - pad - gap;
      pop.style.maxHeight = "";
      const natural = pop.offsetHeight;
      const up = spaceAbove >= natural || spaceAbove >= spaceBelow;
      const room = Math.max(160, up ? spaceAbove : spaceBelow);
      if (natural > room) pop.style.maxHeight = Math.round(room) + "px";
      const w = pop.offsetWidth, h = pop.offsetHeight;
      pop.dataset.dir = up ? "up" : "down";
      const top = up ? Math.max(pad, r.top - h - gap) : Math.min(vh - h - pad, r.bottom + gap);
      const left = Math.max(pad, Math.min(r.left, innerWidth - w - pad));
      pop.style.top = Math.round(top) + "px";
      pop.style.left = Math.round(left) + "px";
      window.Anim?.origin(pop, r, { up });   // grows from (and shrinks back to) the pill
    }

    function close({ restoreFocus = false, velocity, fromY } = {}) {
      if (!pop) return;
      if (undrag) { undrag(); undrag = null; }
      // state changes now; only the picture lingers (Anim.leave makes it inert, then removes it)
      const gone = pop, goneScrim = scrim, goneFind = find;
      pop = null;
      scrim = null;
      find = null;
      if (window.Anim) {
        // kept while it fades, so the same button opening it again takes this very element back (see open)
        const rec = lastGone = { pop: gone, scrim: goneScrim, find: goneFind, sig: menuSig() };
        const done = (n) => () => { n.remove(); if (lastGone === rec) lastGone = null; };
        Anim.leave(gone, goneScrim ? "sheet" : "pop", { then: done(gone), velocity, fromY });
        if (goneScrim) Anim.leave(goneScrim, "scrim", { then: done(goneScrim), velocity, fromY });
      } else { gone.remove(); goneScrim?.remove(); }
      btn.setAttribute("aria-expanded", "false");
      if (openPillMenu === api) openPillMenu = null;
      removeEventListener("pointerdown", onOutside, true);
      removeEventListener("keydown", onKey, true);
      removeEventListener("resize", onEnv);
      removeEventListener("scroll", onScroll, true);
      // not when a text field (the message box) kept focus through the pick: moving it to the button
      // would drop the keyboard
      const inField = document.activeElement?.matches?.("textarea, input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=file])") && !gone.contains(document.activeElement);
      if (restoreFocus && !inField) btn.focus({ preventScroll: true });
    }

    function onOutside(e) {
      if (!pop) return;
      if (pop.contains(e.target) || btn.contains(e.target)) return;
      if (scrim && e.target === scrim) return;   // the sheet's dimmed backdrop closes it on click (below), so the tap never reaches what is under it
      close();
    }
    // A streaming reply scrolls the thread and a phone keyboard resizes the window: the menu follows its
    // button then, and closes only when the window turns or the button scrolls out of sight.
    let w0 = innerWidth;
    function follow() {
      if (scrim) return;
      const r = btn.getBoundingClientRect();
      if (!r.width || r.bottom < 0 || r.top > innerHeight) close(); else place();
    }
    function onScroll(e) { if (pop && !pop.contains(e.target)) follow(); }
    function onEnv() { if (innerWidth !== w0) close(); else follow(); }
    function focusables() { return pop ? [...pop.querySelectorAll('.pill-opt:not([aria-disabled="true"]):not([hidden]), [data-pm-focus]')] : []; }
    function onKey(e) {
      if (!pop) return;
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close({ restoreFocus: true }); return; }
      if (e.key === "Tab") { close(); return; }
      if (e.target?.classList?.contains("pill-menu-search") && !["ArrowDown", "ArrowUp"].includes(e.key)) return;
      const list = focusables();
      if (!list.length) return;
      const i = list.indexOf(document.activeElement);
      if (e.key === "ArrowDown") { e.preventDefault(); list[(i + 1 + list.length) % list.length].focus(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
      else if (e.key === "Home") { e.preventDefault(); list[0]?.focus(); }
      else if (e.key === "End") { e.preventDefault(); list[list.length - 1]?.focus(); }
    }

    function open({ fromKey = false } = {}) {
      if (disabled || btn.disabled) return;
      if (openPillMenu && openPillMenu !== api) openPillMenu.close();
      if (pop) { close({ restoreFocus: fromKey }); return; }
      // The same button opening again while its last menu is still leaving takes that element back: Anim.enter
      // reverses it from where it is, so the opacity never dips (a fresh element would start at 0 beside the old one).
      const back = lastGone && lastGone.pop.isConnected && lastGone.sig && lastGone.sig === menuSig() ? lastGone : null;
      lastGone = null;
      if (back) {
        ({ pop, scrim, find } = back);
        if (find && find.value) { find.value = ""; find.dispatchEvent(new Event("input")); }
      } else {
        pop = el("div", "pop pill-menu");
        pop.setAttribute("role", "listbox");
        if (matchMedia("(max-width: 860px)").matches) {
          scrim = el("div", "pill-scrim");
          scrim.addEventListener("click", () => close());
          pop.classList.add("pill-sheet");
        }
        if (heading) {
          pop.setAttribute("aria-label", heading);
          pop.append(el("div", "pill-menu-head", heading));
        }
        if (typeof top === "function") { const t = top({ close }); if (t) pop.append(t); }
        if (search && opts.filter((o) => !o.separator && !o.action).length > search) {
          find = el("input", "pill-menu-search");
          find.type = "search"; find.placeholder = "Search"; find.autocomplete = "off"; find.spellcheck = false;
          find.setAttribute("aria-label", "Search " + (heading || "options").toLowerCase());
          pop.append(find);
        }
        for (const item of opts) {
          if (item.separator) {
            const sep = el("div", "pill-sep");
            sep.setAttribute("role", "separator");
            pop.append(sep);
            continue;
          }
          const b = el("button", "pill-opt" + (item.spicy ? " spicy" : "") + (item.action ? " action" : ""));
          b.type = "button";
          b.setAttribute("role", "option");
          const selected = !item.action && item.value === cur;
          b.setAttribute("aria-selected", String(selected));
          if (item.disabled) b.setAttribute("aria-disabled", "true");
          if (item.action) b.insertAdjacentHTML("beforeend", plusSvg);
          const body = el("span", "pill-opt-body");
          const lbl = el("span", "pill-opt-label");
          if (item.spicy) lbl.append(el("span", "pill-opt-dot"));
          lbl.append(item.label);
          body.append(lbl);
          if (item.desc) body.append(el("span", "pill-opt-desc", item.desc));
          b.append(body);
          if (!item.action) b.insertAdjacentHTML("beforeend", checkSvg);
          b.addEventListener("click", () => {
            if (item.disabled) return;
            close({ restoreFocus: true });
            if (!item.action) { cur = item.value; syncLabel(); }
            onSelect(item.value, item);
          });
          b.dataset.q = (item.label + " " + (item.desc || "")).toLowerCase();
          pop.append(b);
        }
        const empty = el("div", "pill-menu-note", "No matches");
        empty.hidden = true;
        pop.append(empty);
        if (find) find.addEventListener("input", () => {
          const q = find.value.trim().toLowerCase();
          let n = 0;
          for (const b of pop.querySelectorAll(".pill-opt")) { const hit = !q || b.dataset.q.includes(q); b.hidden = !hit; if (hit) n++; }
          empty.hidden = n > 0;
        });
        const help = typeof note === "function" ? note() : note;
        if (help) pop.append(el("div", "pill-menu-note", help));
        if (scrim) document.body.append(scrim);
        document.body.append(pop);
      }
      btn.setAttribute("aria-expanded", "true");
      openPillMenu = api;
      place();
      // a menu grows from its pill (place() set the origin); a sheet slides up over a scrim that fades as long as it moves
      if (window.Anim) { Anim.enter(pop, scrim ? "sheet" : "pop"); if (scrim) Anim.enter(scrim, "scrim"); }
      // a phone sheet follows a downward drag and dismisses past a threshold or on a flick (sheetdrag.js)
      if (scrim && window.SheetDrag) undrag = SheetDrag.attach(pop, { scrim, handle: ".pill-menu-head", dismiss: (velocity, fromY) => close({ velocity, fromY }) });
      w0 = innerWidth;
      addEventListener("pointerdown", onOutside, true);
      addEventListener("keydown", onKey, true);
      addEventListener("resize", onEnv);
      addEventListener("scroll", onScroll, true);
      if (find) { if (!matchMedia("(pointer: coarse)").matches) find.focus({ preventScroll: true }); }
      else if (fromKey) {
        const active = pop.querySelector('.pill-opt[aria-selected="true"]:not([aria-disabled="true"])') || focusables()[0];
        active?.focus({ preventScroll: true });
      }
    }

    btn.addEventListener("click", (e) => { e.preventDefault(); open(); });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!pop) open({ fromKey: true }); }
    });

    const api = {
      setValue(v) { cur = v; syncLabel(); },
      setOptions(next) { opts = next; syncLabel(); },
      setDisabled(flag) {
        disabled = !!flag;
        btn.classList.toggle("locked", disabled);
        btn.setAttribute("aria-disabled", String(disabled));
        if (disabled) close();
      },
      close,
      get value() { return cur; },
    };
    syncLabel();
    return api;
  }


  // chats whose next message takes the profile's memory and skills afresh ("Use in this chat now")
  const refreshNext = new Set();
  window.appShell = { setMode: (m) => setMode(m), get mode() { return mode; }, toast, openSettings: () => nav("settings"), openArchive: () => nav("archive"),
                      openDrawer: () => openDrawer(), closeDrawer: () => closeDrawer(), pillMenu: createPillMenu,
                      // Chat's model rows for these ids (same names and notes as Chat's menu); an id Chat doesn't list
                      // (an agent's own model such as "sonnet") keeps its id as its label
                      modelOptions: (ids) => ids.map((id) => { const m = modelsList.find((x) => x.id === id); return m ? modelOption(m) : { value: id, label: id }; }),
                      get modelSearch() { return MODEL_SEARCH; },   // read later: MODEL_SEARCH is declared below
                      useMemoryNow: (chatId) => { if (chatId) refreshNext.add(chatId); },
                      proposalAnswered: (doc, pid) => proposalAnswered(doc, pid),
                      chatTitle: (id) => list.find((c) => c.id === id)?.title,
                      chatState: () => chatState(),
                      greeting: () => currentGreeting(), codeGreeting: () => codeGreeting() };
  for (const b of document.querySelectorAll(".modes [data-mode]")) b.addEventListener("click", () => setMode(b.dataset.mode));

  function showSettings(on) {
    if (on || document.body.dataset.page === "settings") document.body.dataset.page = on ? "settings" : "";
    $("#view-settings").hidden = !on;
    if (on) { closeDrawer(); window.SettingsView?.open(); }
  }
  // the Archive page (archive.js): a full page in the work area, the sidebar stays
  function showArchive(on) {
    if (on) document.body.dataset.page = "archive";
    else if (document.body.dataset.page === "archive") document.body.dataset.page = "";
    $("#view-archive").hidden = !on;
    if (on) { closeDrawer(); window.Archive?.show(); } else window.Archive?.hide();
  }

  // the Connectors page (connectors.js): the same kind of page as Archive
  function showConnectors(on) {
    if (on) document.body.dataset.page = "connectors";
    else if (document.body.dataset.page === "connectors") document.body.dataset.page = "";
    $("#view-connectors").hidden = !on;
    if (on) { closeDrawer(); window.Connectors?.show(); } else window.Connectors?.hide();
  }

  // the Memory graph page (memory-graph.js): the same kind of page again
  function showMemory(on) {
    if (on) document.body.dataset.page = "memory";
    else if (document.body.dataset.page === "memory") document.body.dataset.page = "";
    $("#view-memory").hidden = !on;
    if (on) { closeDrawer(); window.MemoryGraph?.show(); } else window.MemoryGraph?.hide();
  }

  function route() {
    const h = location.hash;
    if (h === "#memory") { showSettings(false); showArchive(false); showConnectors(false); showMemory(true); if (!mode) setMode("chat", { fromRoute: true }); return; }
    showMemory(false);
    if (h === "#connectors") { showSettings(false); showArchive(false); showConnectors(true); if (!mode) setMode("chat", { fromRoute: true }); return; }
    showConnectors(false);
    if (h === "#archive") { showSettings(false); showArchive(true); if (!mode) setMode("chat", { fromRoute: true }); return; }
    showArchive(false);
    if (h === "#settings" || h.startsWith("#settings/")) { showSettings(true); return; }   // #settings/<section> opens that section
    showSettings(false);
    if (h.startsWith("#image")) { setMode("image", { fromRoute: true }); return; }
    if (h.startsWith("#code")) { setMode("code", { fromRoute: true }); return; }
    setMode("chat", { fromRoute: true });
    autosize();
    const id = h.match(/^#c=([\w-]+)/)?.[1];
    if (id) { if (current?.id !== id) openChat(id); }
    else if (current) newChat({ keepHash: true });
  }
  addEventListener("hashchange", route);

  // Short messages ("Link copied", errors, "Session archived · Undo") show as a card in the notice stack
  // (notify.js), with the activity cards: docked in the sidebar, or under the top bar on phones.
  function toast(text, opts = {}) {
    if (window.Notices) window.Notices.flash(text, opts);
    else console.log(text);
  }

  // ================================================================ server status
  // The strip's lit doorway (and the drawer's foot on phones): lit while the model answers,
  // dawn-animated while a reply is being written here, an outline (and "Offline") when down.
  let modelOnline = null;   // null: not known yet
  // Simple (default) or Technical detail level, shared with welcome.js: localStorage "shiel.view".
  const viewLevel = () => { try { return localStorage.getItem("shiel.view") === "technical" ? "technical" : "simple"; } catch { return "simple"; } };
  let lastModelId = "";
  const onViewChange = () => {
    paintStatusTitle();
    for (const d of document.querySelectorAll(".error-details")) d.open = viewLevel() === "technical";
  };
  addEventListener("storage", (e) => { if (e.key === "shiel.view" || e.key === null) onViewChange(); });
  addEventListener("shiel:view", onViewChange);
  function paintStatusTitle() {
    const base = modelOnline ? "Shiel's assistant is ready" : "Shiel's assistant isn't responding";
    const tip = viewLevel() === "technical" && lastModelId ? `${base} (${lastModelId})` : base;
    els.dot.title = tip;
    if (els.drawerDot) els.drawerDot.title = tip;
  }
  const PAGE_OPENED = Date.now();
  const STARTUP_GRACE_MS = 120000;   // offline this soon after opening the page reads as "Starting…", not a fault
  function paintStatus() {
    const off = modelOnline === false;
    const state = modelOnline == null ? " unknown" : off ? " off" : chatBusy(current) ? " live" : "";
    els.dot.className = "door" + state;
    els.dot.closest(".model")?.classList.toggle("off", off);
    const offText = Date.now() - PAGE_OPENED < STARTUP_GRACE_MS ? "Starting…" : "Not running";
    const label = $("#modelOff");
    if (label) { label.hidden = !off; label.textContent = offText; }
    modelLoading = off && offText === "Starting…";
    paintLoading();
    if (els.drawerDot) els.drawerDot.className = "door sm" + state;
    if (els.drawerStatus) els.drawerStatus.classList.toggle("off", off);
    if (els.drawerOff) { els.drawerOff.hidden = !off; els.drawerOff.textContent = offText; }
  }
  // "Loading model…" under the greeting on a new chat, or under the last reply in an open one
  let modelLoading = false;
  function paintLoading() {
    const empty = !$("#empty").hidden;
    $("#modelLoadingEmpty").hidden = !modelLoading || !empty;
    $("#modelLoadingThread").hidden = !modelLoading || empty;
  }
  async function refreshConfig() {
    try {
      const c = await window.Api.req("GET", "/api/config");
      authMode = c.auth_mode || "local";
      modelOnline = !!c.online;
      paintStatus();
      lastModelId = c.model_id || "";
      const name = c.model || "Shiel";
      configModelName = name;
      paintStatusTitle();
      els.model.textContent = name;
      if (els.drawerModel) els.drawerModel.textContent = name;
      loraAvailable = !!c.lora_available;
      defaultThinks = c.thinking !== false;
      effortLevels = c.effort_levels && typeof c.effort_levels === "object" ? c.effort_levels : {};
      modelsList = Array.isArray(c.models) ? c.models.filter((m) => m && m.id) : [];
      multiModel = !!c.multi_model || modelsList.length >= 2;
      defaultModelId = c.model_id || modelsList[0]?.id || "";
      paintControls();
      els.userLine.textContent = c.user || (c.host === "server" ? "This server" : "This Mac");
      els.userLine.title = c.user ? `Signed in as ${c.user}` : "";
    } catch (e) {
      modelOnline = false;
      paintStatus();
      if (e.signedOut) noteSignedOut();
    }
  }
  function noteSignedOut() {
    if (signedOut) return;
    signedOut = true;
    const go = () => {
      if (authMode === "builtin") location.href = `/login?next=${encodeURIComponent(location.pathname + location.hash)}`;
      else location.reload();
    };
    // stays up with its own button: a Home Screen app has no browser reload button
    toast("You've been signed out.", { error: true, ms: Infinity, action: { label: "Sign in again", run: go } });
  }
  addEventListener("shiel:signedout", noteSignedOut);
  try {
    const u = new URL(location.href);
    const authErr = u.searchParams.get("auth_error");
    if (authErr) {
      u.searchParams.delete("auth_error");
      history.replaceState(null, "", u.pathname + u.search + u.hash);
      setTimeout(() => toast(authErr, { error: true, ms: 7000 }), 150);
    }
  } catch {}

  // ================================================================ chat list
  function saveCache() {
    clearTimeout(saveCache.t);
    saveCache.t = setTimeout(() => {
      const recent = [...list].sort((a, b) => b.updated - a.updated).slice(0, 12);
      const d = {};
      for (const c of recent) if (docs.has(c.id)) d[c.id] = window.Api.clean(docs.get(c.id));
      for (const [id, c] of Object.entries(d)) c.rev = docs.get(id).rev;
      window.Api.writeCache({ list, docs: d });
    }, 400);
  }

  function upsertMeta(chat) {
    const meta = { id: chat.id, title: chat.title, created: chat.created, updated: chat.updated, pinned: !!chat.pinned, archived: chat.archived > 0 ? chat.archived : 0, rev: chat.rev || 0, profile: chat.profile || null, routine: chat.routine || null };
    const i = list.findIndex((c) => c.id === chat.id);
    if (i >= 0) list[i] = meta; else list.push(meta);
    saveCache();
  }

  let msgSearch = null;   // the "In messages" group of the search box (msgsearch.js)
  function renderList() {
    paintTitle();
    window.Activity?.view("chat", current?.rev !== undefined || current?.messages?.length ? "chat:" + current.id : null);
    const now = Date.now(), day = 864e5;
    const q = els.search.value.trim().toLowerCase();
    const groups = [["Pinned", []], ["Today", []], ["Previous 7 days", []], ["Older", []]];
    const mode = modeId(), separate = profilesList().length > 1;
    for (const c of [...list].sort((a, b) => b.updated - a.updated)) {
      if (c.archived) continue;      // put away: the Archive window lists it
      if (separate && profileById(c.profile).id !== mode) continue;
      if (q && !(c.title || "").toLowerCase().includes(q)) continue;
      const age = now - c.updated;
      groups[c.pinned ? 0 : age < day ? 1 : age < 7 * day ? 2 : 3][1].push(c);
    }
    els.chatList.innerHTML = "";
    for (const [label, items] of groups) {
      if (!items.length) continue;
      els.chatList.append(el("div", "chat-group", label));
      for (const c of items) els.chatList.append(chatRow(c));
    }
    const shownIds = new Set(groups.flatMap(([, items]) => items.map((c) => c.id)));
    els.chatList.append(...(msgSearch?.nodes({
      // only chats this list could show: not archived, in this profile, not already listed by title
      accept: (r) => { const c = list.find((x) => x.id === r.id); return !!c && !c.archived && !shownIds.has(c.id) && (!separate || profileById(c.profile).id === mode); },
      pick: (r) => { closeDrawer(); openChatAt(r.id, r.msg_id, r.path); },
    }) || []));
    if (!els.chatList.children.length) {
      els.chatList.append(el("p", "chat-none", q ? "No chats match." : separate ? `No ${profileById(mode).name} chats yet.` : "Your chats will appear here."));
    }
    chatSel.paint();
    paintRecent();
    dispatchEvent(new Event("archive:changed"));
  }

  // ---------------------------------------------------------------- selecting rows, the right-click menu
  const chatSel = window.RowSelect.create({
    container: els.chatList, row: ".chat-item",
    onMenu: (ids, at) => chatMenu(ids, at),
  });
  const chatsOf = (ids) => ids.map((id) => list.find((c) => c.id === id)).filter(Boolean);

  function chatMenu(ids, at) {
    const cs = chatsOf(ids), n = cs.length;
    if (!n) return;
    const one = cs[0], unpinned = cs.some((c) => !c.pinned);
    const unread = cs.some((c) => ["done", "error"].includes(window.Activity?.mark("chat:" + c.id)));
    const canSkill = n === 1 && window.Connectors?.draftSkillFromChat && (hasReply(docs.get(one.id)) ?? one.replied);
    window.ContextMenu.show(at, [
      n > 1 ? { heading: `${n} chats selected` } : null,
      n === 1 ? { label: "Rename", key: "R", icon: icon.edit, run: () => renameFromMenu(one) } : null,
      { label: unpinned ? "Pin" : "Unpin", key: "P", icon: icon.pin, run: () => mutateChats(ids, (d) => { d.pinned = unpinned; }) },
      { label: "Mark as read", key: "U", icon: icon.read, disabled: !unread, run: () => cs.forEach((c) => window.Activity?.markSeen("chat:" + c.id)) },
      n === 1 ? { label: "Copy link", key: "L", icon: icon.link, run: () => copyLink(one) } : null,
      canSkill ? { label: "Save as skill", key: "S", icon: icon.skill, run: () => window.Connectors.draftSkillFromChat(one.id) } : null,
      n === 1 && window.Export ? { label: "Export Markdown", key: "E", icon: window.Export.icon, run: () => window.Export.chat(one.id, "md") } : null,
      n === 1 && window.Export ? { label: "Export JSON", key: "J", icon: window.Export.icon, run: () => window.Export.chat(one.id, "json") } : null,
      { separator: true },
      { label: n > 1 ? `Archive ${n} chats` : "Archive", key: "A", icon: icon.archive, run: () => setArchived(ids, true) },
      { label: n > 1 ? `Delete ${n} chats` : "Delete", key: "D", danger: true, icon: icon.trash, run: () => deleteChats(ids) },
    ], { label: n > 1 ? `${n} chats` : one.title || "Chat" });
  }
  function renameFromMenu(c) {
    // let the menu go first, so the field keeps the focus
    setTimeout(() => {
      const row = [...els.chatList.querySelectorAll(".chat-item")].find((r) => r.dataset.id === c.id);
      if (row) startRename(row, c);
    });
  }
  async function copyLink(c) {
    const url = location.origin + location.pathname + "#c=" + c.id;
    try { await navigator.clipboard.writeText(url); toast("Link copied."); }
    catch { toast("Couldn't copy the link.", { error: true }); }
  }
  async function mutateChats(ids, fn) { await Promise.all(ids.map((id) => mutateChat(id, fn))); }

  // Archive puts chats away without deleting them: the sidebar hides them, the Archive window lists them.
  async function setArchived(ids, on) {
    ids = ids.filter((id) => list.some((c) => c.id === id));
    if (!ids.length) return;
    const at = Date.now();
    chatSel.clear();
    const wasOpen = on && current && ids.includes(current.id);
    await mutateChats(ids, (d) => { if (on) d.archived = at; else delete d.archived; });
    if (wasOpen && current && ids.includes(current.id)) newChat();
    if (on) {
      const n = ids.length;
      toast(n === 1 ? "Chat archived." : `${n} chats archived.`, { action: { label: "Undo", run: () => setArchived(ids, false) } });
    }
  }

  const MORE_ICON = '<svg viewBox="0 0 24 24"><circle cx="6" cy="12" r=".9"/><circle cx="12" cy="12" r=".9"/><circle cx="18" cy="12" r=".9"/></svg>';
  function closeRowTools() {
    for (const r of document.querySelectorAll(".chat-item.tools-open")) {
      r.classList.remove("tools-open");
      r.querySelector(".chat-more")?.setAttribute("aria-expanded", "false");
    }
  }
  // a tap anywhere else puts a row's tools away again
  addEventListener("pointerdown", (e) => { if (!e.target.closest?.(".chat-item.tools-open")) closeRowTools(); }, true);

  // true/false once the chat is loaded here: it has a reply that finished with words or steps
  function hasReply(d) {
    if (!d?.messages?.length) return undefined;
    return d.messages.some((m) => m.role === "assistant" && !m.streaming && (m.content || m.steps?.length));
  }

  function chatRow(c) {
    const row = el("div", "chat-item" + (current && c.id === current.id ? " active" : "") + (c.pinned ? " pinned" : ""));
    row.dataset.id = c.id;
    const a = el("a", null, c.title || "New chat");
    a.href = "#c=" + c.id;
    if (current && c.id === current.id) a.setAttribute("aria-current", "page");
    // a routine's own chat (routines.js): a small clock before its name, not a tooltip target
    if (c.routine) { const g = el("span", "chat-routine-mark"); g.innerHTML = icon.clock; g.setAttribute("aria-hidden", "true"); a.prepend(g); }
    // a half-written message waits here (composer drafts): a label at the end of the row, part of the link
    if (hasSavedDraft(c.id)) a.append(el("span", "tag chat-draft", "Draft"));
    const tools = el("span", "chat-tools");
    const pin = btn(icon.pin, c.pinned ? `Unpin "${c.title}"` : `Pin "${c.title}"`, () => mutateChat(c.id, (d) => { d.pinned = !d.pinned; }), c.pinned ? "Unpin" : "Pin");
    pin.classList.toggle("on", !!c.pinned);
    const ren = btn(icon.edit, `Rename "${c.title}"`, () => startRename(row, c), "Rename");
    const arc = btn(icon.archive, `Archive "${c.title}"`, () => setArchived([c.id], true), "Archive");
    const del = btn(icon.trash, `Delete "${c.title}"`, () => deleteChat(c.id), "Delete");
    // write down how this chat's task was done, for next time (connectors.js); needs a finished reply
    const skill = hasReply(docs.get(c.id)) ?? c.replied
      ? btn(icon.skill, `Save "${c.title}" as a skill`, () => { closeRowTools(); window.Connectors?.draftSkillFromChat(c.id); }, "Save as skill")
      : null;
    // touch screens have no hover: a "more" button stays on each row and opens its tools in place
    const more = btn(MORE_ICON, `More for "${c.title}"`, () => {
      const r = more.getBoundingClientRect();
      chatMenu([c.id], { x: r.right - 200, y: r.bottom + 4 });
    }, "More");
    more.className = "chat-more";
    more.setAttribute("aria-haspopup", "menu");
    tools.append(pin, ren, ...(skill && window.Connectors?.draftSkillFromChat ? [skill] : []), arc, del, more);
    row.append(a, tools);
    const m = window.Activity?.mark("chat:" + c.id);
    if (m) row.append(actMark(m, "chat"));
    return row;
  }

  // running / needs your OK / finished-unseen mark on a sidebar row (code.js uses it too)
  function actMark(state, what) {
    const s = el("span", "act-mark");
    s.dataset.state = state;
    s.setAttribute("role", "img");
    s.title = `This ${what} ${window.Activity.LABEL[state]}`;
    s.setAttribute("aria-label", s.title);
    return s;
  }
  window.actMark = actMark;

  function startRename(row, c) {
    const input = el("input", "rename");
    input.value = c.title || ""; input.setAttribute("aria-label", "Chat name"); input.maxLength = 120;
    row.replaceChildren(input);
    input.focus(); input.select();
    let done = false;
    const finish = (save) => {
      if (done) return; done = true; input.classList.add("done");
      const t = input.value.trim();
      if (save && t && t !== c.title) mutateChat(c.id, (d) => { d.title = t; delete d.autoTitle; });
      else renderList();
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") finish(true); if (e.key === "Escape") finish(false); });
    input.addEventListener("blur", () => finish(true));
  }

  // The title bar: the open chat's name (press it to rename, like the drawer's rename), its profile, and
  // whether a reply is being written. Repainted wherever the list, the open chat, or its running state changes.
  const titleBtn = el("button", "chat-title-btn", "New chat");
  titleBtn.type = "button";
  titleBtn.addEventListener("click", () => { if (current && !titleBtn.disabled) startRename(bar.name, current); });
  function paintTitle() {
    if (!bar.head) return;
    const active = !!current?.id;
    bar.head.hidden = !active;
    if (!active) {
      bar.head.classList.remove("scrolled");
      if (!titleBtn.isConnected) bar.name.replaceChildren(titleBtn);
      return;
    }
    if (bar.name.querySelector(".rename:not(.done)")) return;      // being renamed: leave the field alone
    if (!titleBtn.isConnected) bar.name.replaceChildren(titleBtn);   // back from a rename
    const named = (current.title || "").trim();
    const renamable = !!(current && !current._loading && !current._error && current.messages?.length);
    if (titleBtn.textContent !== (named || "New chat")) titleBtn.textContent = named || "New chat";
    titleBtn.classList.toggle("untitled", !named);
    titleBtn.disabled = !renamable;
    const prof = chatProfile(current);
    bar.profile.hidden = profilesList().length < 2;
    bar.profile.textContent = prof.name;
    bar.profile.classList.toggle("chat-title-unf", prof.id === "unfiltered");
    const busy = chatBusy(current);
    bar.busy.hidden = !busy;
    window.Routines?.header(current, bar.busy.parentNode);   // a routine's chat: its schedule and Pause / Resume
    if (bar.busyText) {
      const nextText = (busy && lastMsg(current)?.swapStatus) || "Working";
      if (bar.busyText.textContent !== nextText) bar.busyText.textContent = nextText;
    }
    paintTitleEdge();
  }
  function paintTitleEdge() { bar.head.classList.toggle("scrolled", els.thread.scrollTop > 2); }
  els.thread.addEventListener("scroll", paintTitleEdge, { passive: true });

  async function loadDoc(id) {
    if (docs.has(id) && docs.get(id)._loaded) return docs.get(id);
    const d = await window.Api.getChat(id);
    d._loaded = true;
    adopt(d);
    return docs.get(id);
  }

  // The memory steps (in any version of a chat) that offered any of the proposals pids.
  const stepRows = (st) => (st?.proposal ? [st.proposal] : st?.proposals || []);
  function proposalSteps(o, pids, out = []) {
    if (Array.isArray(o)) for (const x of o) proposalSteps(x, pids, out);
    else if (o && typeof o === "object") {
      for (const st of Array.isArray(o.steps) ? o.steps : []) if (stepRows(st).some((p) => pids.includes(p?.id))) out.push(st);
      for (const [k, v] of Object.entries(o)) if (k !== "steps" && v && typeof v === "object") proposalSteps(v, pids, out);
    }
    return out;
  }

  // Notes under a reply were answered (learning.js): the server wrote the answers into the steps that offered
  // them (doc: the saved chat). If ours is the copy just before, carry on from the server's revision; otherwise
  // take the server's copy. Either way the change is made to our step objects too (a reply this page just
  // streamed keeps its own message object through adopt).
  function proposalAnswered(doc, pid) {
    const pids = [].concat(pid);
    const local = doc && docs.get(doc.id);
    const theirs = doc ? proposalSteps(doc.messages, pids) : [];
    if (!local?._loaded || !theirs.length) return;
    const inPlace = local.rev === doc.rev - 1;
    if (inPlace) local.rev = doc.rev;
    else adopt(doc);
    for (const st of proposalSteps(local.messages, pids)) {
      const t = theirs.find((x) => x.id === st.id);
      if (!t) continue;
      if (t.proposals) st.proposals = t.proposals;
      else { st.decided = t.decided; st.summary = t.summary; }
    }
    if (local !== current) return;
    if (!inPlace) { renderThread(); followAll(current); updateBusy(); return; }
    current.messages.forEach((m, i) => {
      if (m.role !== "assistant" || !proposalSteps([m], pids).length) return;
      const w = [...els.messages.children].find((x) => x.dataset.id === m.id);
      if (w?._parts) updateAssistant(w, m, i === current.messages.length - 1);
    });
  }

  // Replaces our copy of a chat with the server's, keeping the same object (others hold references).
  function adopt(serverDoc) {
    const local = docs.get(serverDoc.id);
    // a reply this page is streaming stays the same object (its follower writes into it)
    if (local) {
      const live = new Map(local.messages.filter((m) => followers.has(m)).map((m) => [m.id, m]));
      if (live.size) serverDoc.messages = serverDoc.messages.map((m) => {
        const mine = live.get(m.id);
        return mine && (!m.jobId || m.jobId === mine.jobId) ? mine : m;
      });
    }
    if (local) {
      for (const k of Object.keys(local)) if (k !== "_loaded") delete local[k];
      Object.assign(local, serverDoc, { _loaded: true });
    } else docs.set(serverDoc.id, Object.assign(serverDoc, { _loaded: true }));
    const c = docs.get(serverDoc.id);
    upsertMeta(c);
    return c;
  }

  // Applies a change to a chat and saves it; if another device changed it first, applies it to theirs.
  async function mutateChat(id, fn) {
    try {
      let chat = await loadDoc(id);
      for (let attempt = 0; attempt < 2; attempt++) {
        fn(chat);
        if (attempt === 0) { upsertMeta(chat); renderList(); }
        const r = await window.Api.putChat(chat);
        if (r.ok) { upsertMeta(chat); renderList(); return; }
        chat = adopt(r.conflict);
        if (chat === current) { renderThread(); followAll(chat); updateBusy(); }
      }
      throw new Error("This chat keeps changing on another device. Try again.");
    } catch (e) { toast(e.message, { error: true }); refreshList(); }
  }

  const deleteChat = (id) => deleteChats([id]);
  async function deleteChats(ids, { confirm = true } = {}) {
    const cs = chatsOf(ids);
    if (!cs.length) return;
    const what = cs.length === 1 ? `"${cs[0].title || "this chat"}"` : `${cs.length} chats`;
    if (confirm && !await Dialog.confirm(`Delete ${what}? This can't be undone.`, { ok: "Delete", danger: true })) return;
    chatSel.clear();
    for (const { id } of cs) {
      try { await window.Api.deleteChat(id); }
      catch (e) { toast(e.message, { error: true }); break; }
      list = list.filter((x) => x.id !== id);
      docs.delete(id);
      queues.delete(id); queuePaused.delete(id); pendingSteers.delete(id);
      dropDraft(id);
      if (current?.id === id) newChat();
    }
    saveQueues();
    saveCache(); renderList();
  }

  // for the Archive window (archive.js)
  window.ChatList = {
    archived: () => list.filter((c) => c.archived > 0),
    setArchived,
    remove: (ids) => deleteChats(ids, { confirm: false }),
    refresh: () => refreshList(),
    profiles: () => profilesList(),
    profileOf: (c) => profileById(c?.profile).id,   // the profile a chat is listed under in the sidebar
  };

  let refreshing = null;
  let listLoaded = false;   // the chat list has come back at least once (an empty one means a first-time user)
  async function refreshList() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      try {
        const server = await window.Api.listChats();
        const ids = new Set(server.map((c) => c.id));
        // chats only this page knows about (not saved yet) stay
        const localOnly = list.filter((c) => !ids.has(c.id) && current?.id === c.id && !current.rev);
        list = [...server, ...localOnly];
        if (!listLoaded) { listLoaded = true; updateGreeting(); }
        for (const id of [...docs.keys()]) if (!ids.has(id) && !(current?.id === id && !current.rev)) docs.delete(id);
        // pull chats that changed elsewhere
        for (const meta of server) {
          const d = docs.get(meta.id);
          if (!d || (d.rev || 0) >= meta.rev) continue;
          if (d.messages.some((m) => followers.has(m))) continue; // we're streaming it ourselves
          if (d === current || d._loaded) {
            const fresh = await window.Api.getChat(meta.id);
            adopt(fresh);
            if (d === current) { renderThread(); followAll(current); updateBusy(); }
          }
        }
        if (current && current.rev && !ids.has(current.id)) { toast("This chat was deleted on another device."); dropDraft(current.id); newChat(); }
        // drafts of chats deleted elsewhere go too (the open one may not be saved yet)
        clearDrafts(Object.keys(drafts).filter((k) => k !== "new" && k !== current?.id && !ids.has(k)));
        // the server names a new chat after its first reply: show that name in the tab too
        const named = current && server.find((c) => c.id === current.id);
        if (named?.title && current.autoTitle && named.title !== current.title) {
          current.title = named.title; delete current.autoTitle;
        }
        renderList(); saveCache();
      } catch (e) { if (e.signedOut) noteSignedOut(); }
      finally { refreshing = null; }
    })();
    return refreshing;
  }

  // ================================================================ opening chats
  async function openChat(id) {
    const cached = docs.get(id);
    loadDraft(id);   // the composer saves to the chat it was in, then shows this one's draft
    current = cached || { id, title: list.find((c) => c.id === id)?.title || "", messages: [], _loading: true };
    followMode(current);
    renderThread(); renderList(); closeDrawer(); updateBusy();
    scrollToBottom(true);
    try {
      const d = await loadDoc(id);
      if (location.hash !== "#c=" + id) return;
      current = d;
      followMode(d);
      document.title = "Shiel";
      renderThread(); renderList(); updateBusy(); scrollToBottom(true);
      followAll(d);
      applyJump();
    } catch (e) {
      if (jump?.id === id) jump = null;
      if (e.status === 404) { toast("That chat doesn't exist anymore."); newChat(); }
      else if (!cached) { current._error = e.message; renderThread(); }
    }
  }

  // Opens a chat at one message (a link from "Looked through earlier chats"). path: the version
  // switches that show it, [{id, n}], outermost first, when it is in an earlier version of an edited
  // message or reply; those are switched to, as if picked with the arrows.
  let jump = null;
  function openChatAt(id, msg, path) {
    jump = { id, msg, path: Array.isArray(path) ? path : [] };
    if (current?.id === id && !current._loading) applyJump();
    else nav("c=" + id);
  }
  function applyJump() {
    const j = jump;
    if (!j || current?.id !== j.id) return;
    jump = null;
    let switched = false, blocked = false;
    for (const step of j.path) {
      const m = current.messages.find((x) => x.id === step.id);
      if (!m || (m.n || 1) === step.n) continue;
      if (chatBusy(current)) { blocked = true; break; }
      if (m.role === "user") switchUserVersion(m, step.n); else switchVersion(m, step.n);
      switched = (m.n || 1) === step.n || switched;
    }
    const node = j.msg && [...els.messages.children].find((n) => n.dataset.id === j.msg);
    if (node) {
      node.scrollIntoView({ block: "center" });
      node.classList.add("jump-hit");
      node.tabIndex = -1;
      node.focus({ preventScroll: true });
      setTimeout(() => node.classList.remove("jump-hit"), 2400);
    }
    if (blocked) toast("That part is in an earlier version of this chat. Switch with the arrows once Shiel finishes replying.");
    else if (switched) toast("Showing the earlier version of this chat where that came up.");
  }

  // An open chat belongs to one profile: the sidebar switches to it, so the list shows its neighbours.
  function followMode(chat) {
    if (!chat?.messages?.length) return;
    const id = chatProfile(chat).id;
    if (id !== modeId()) setDefault({ profile: id });
  }

  function switchMode(id) {
    if (id === modeId()) return;
    greetingSeed = Math.random(); greetingSeed2 = Math.random();   // a new profile, a new greeting
    setDefault({ profile: id });
    if (current?.messages?.length && chatProfile(current).id !== id) newChat();
    else if (!current?.messages?.length) updateGreeting();
  }

  function paintModes() {
    const ps = profilesList(), mode = modeId();
    els.modes.hidden = ps.length < 2;
    const sig = ps.map((p) => `${p.id}:${p.name}:${p.lora > 0 && loraAvailable}`).join("|") + "@" + mode;
    if (els.modes.dataset.sig === sig) return;
    const hadFocus = els.modes.contains(document.activeElement);
    els.modes.dataset.sig = sig;
    els.modes.replaceChildren(...ps.map((p) => {
      const b = el("button", "mode-btn", p.name);
      b.type = "button"; b.dataset.id = p.id;
      b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(p.id === mode));
      b.tabIndex = p.id === mode ? 0 : -1;
      b.onclick = () => switchMode(p.id);
      return b;
    }));
    const on = els.modes.querySelector('[aria-checked="true"]');
    if (hadFocus) on?.focus();
  }
  els.modes.addEventListener("keydown", (e) => {
    const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[e.key];
    if (!step) return;
    e.preventDefault();
    const ps = profilesList();
    const i = ps.findIndex((p) => p.id === modeId());
    switchMode(ps[(i + step + ps.length) % ps.length].id);
    els.modes.querySelector('[aria-checked="true"]')?.focus();  // keep the keyboard here, not in the new chat's message box
  });

  function newChat({ keepHash = false } = {}) {
    loadDraft("new");
    current = null;
    greetingSeed = Math.random(); greetingSeed2 = Math.random();
    document.title = "Shiel";
    if (!keepHash && location.hash && !location.hash.startsWith("#image")) history.replaceState(null, "", location.pathname);
    renderThread({ greet: !keepHash }); renderList(); closeDrawer(); updateBusy();
    if (!coarse) els.input.focus({ preventScroll: true });
  }

  // ================================================================ thread rendering
  // renderThread() is a full render and never animates (opening a chat, a remote update, a theme change).
  // Only a person-visible change says so: { live: Set of the message ids that existed before this turn } when a
  // send or regenerate adds messages (they enter with "item", the greeting leaves), { greet: true } when "New
  // chat" brings the greeting back.
  function renderThread({ live, greet } = {}) {
    els.messages.innerHTML = "";
    const msgs = current?.messages || [];
    const lag = showGreeting(!(msgs.length > 0 || !!current?._loading || !!current?._error), !!(live || greet));
    if (!msgs.length) updateGreeting();
    paintLoading();
    if (current?._loading && !msgs.length) els.messages.append(el("p", "note center", "Opening chat…"));
    if (current?._error) els.messages.append(el("p", "error center", current._error));
    msgs.forEach((m, i) => els.messages.append(safeRender(m, i)));
    if (live && window.Anim) {
      const fresh = [...els.messages.children].filter((n) => n.classList.contains("msg") && !live.has(n.dataset.id));
      // the messages wait for the greeting to finish fading, so the first words never sit on top of the heading
      window.Anim.stagger(fresh, "item", { each: .06, delay: lag });
    }
    paintControls();
  }

  // Shows or hides the empty-chat greeting. Animated only when `fx`: the greeting fades out as the first message
  // goes in and back in on a new chat; a show during that fade reverses it (Anim.enter). Returns the seconds
  // the greeting still needs to leave, which the first messages wait out.
  let greetLeaving = false;   // the fade-out below is running (its promise settles when it ends or is reversed)
  function showGreeting(show, fx) {
    const g = els.empty, A = window.Anim;
    if (!A || !fx) { if (A) A.cancel(g); g.hidden = !show; return 0; }
    if (show) {
      const was = g.hidden;
      g.hidden = false;
      if (was || g.inert) A.enter(g, "item");
    } else if (!g.hidden && !greetLeaving) {
      // a touch screen's step-aside fade (greeting-home.js) is running: it is nearly gone, so hide it now
      if (g.inert) { A.cancel(g); g.hidden = true; return 0; }
      greetLeaving = true;
      A.leave(g, "item", { then: () => { g.hidden = true; } })
        .then(() => { greetLeaving = false; });
      return A.reduced() ? 0 : .1;
    }
    return 0;
  }

  function safeRender(m, i) {
    try { return renderMessage(m, i); }
    catch (e) {
      console.error(e);
      const node = el("div", "msg " + (m.role || ""));
      node.append(el("div", "body plain", m.text || m.content || ""));
      return node;
    }
  }

  // Re-renders the open chat from message i on (a switch to another version of message i changes
  // only it and what follows it), leaving the messages above, and anything open in them, alone.
  function renderFrom(i) {
    const msgs = current.messages, kids = els.messages.children;
    while (kids.length > i) kids[kids.length - 1].remove();
    for (let k = i; k < msgs.length; k++) els.messages.append(safeRender(msgs[k], k));
  }

  let greetingSeed = Math.random(), greetingSeed2 = Math.random();
  const firstName = () => (S().profile?.name || "").trim().split(/\s+/)[0];
  const currentGreeting = () => ({
    title: els.greeting.textContent || "",
    sub: els.greetingSub.textContent || "",
  });
  // Code mode's greeting: the same title, but its line always comes from the Normal profile (its memories,
  // never Unfiltered's), whichever profile Chat has picked.
  const codeGreeting = () => ({
    title: els.greeting.textContent || "",
    sub: subline(firstName(), new Date().getHours(), profileById("normal"), { code: true }),
  });
  function emitGreeting() {
    window.dispatchEvent(new CustomEvent("shiel:greeting", { detail: { ...currentGreeting(), code: codeGreeting() } }));
  }
  function updateGreeting() {
    const name = firstName();
    const h = new Date().getHours();
    const timed = h >= 5 && h < 12
      ? (n) => (n ? `Good morning, ${n}` : "Good morning")
      : h >= 12 && h < 18
        ? (n) => (n ? `Good afternoon, ${n}` : "Good afternoon")
        : h >= 18 && h < 23
          ? (n) => (n ? `Good evening, ${n}` : "Good evening")
          : null;
    const pool = timed
      ? [timed, (n) => (n ? `What are you working on, ${n}?` : "What are you working on?")]
      : [(n) => (n ? `What are you working on, ${n}?` : "What are you working on?")];
    const pick = pool[Math.floor(greetingSeed * pool.length) % pool.length];
    els.greeting.textContent = pick(name);
    els.greetingSub.textContent = subline(name, h);
    paintStarters();
    emitGreeting();
    loadGreetingMemories();
  }

  // A line the model writes from the profile's memories (server: greeting_line). It is asked for once per
  // profile and new chat; until it arrives, and when there is none, the day-and-time line stands.
  const greetLines = new Map();     // profile id -> { seed, line }
  // Code's line comes from Normal, so Normal's is asked for too when Chat is in another profile.
  function loadGreetingMemories() {
    for (const id of new Set([modeId(), "normal"])) loadGreetLine(profileById(id));
  }
  function loadGreetLine(prof) {
    if (!prof.memory || !window.Api?.greetingLine) return;
    const got = greetLines.get(prof.id);
    if (got && got.seed === greetingSeed2) return;
    greetLines.set(prof.id, { seed: greetingSeed2, line: got?.line || "" });
    window.Api.greetingLine(prof.id).then((line) => {
      greetLines.set(prof.id, { seed: greetingSeed2, line });
      if (!line) return;
      if (modeId() === prof.id) paintGreetingSub();
      else if (prof.id === "normal") emitGreeting();
    }).catch(() => {});
  }
  function paintGreetingSub() {
    els.greetingSub.textContent = subline(firstName(), new Date().getHours());
    emitGreeting();
  }

  // The quiet line under the greeting: tied to the day and hour, and to the name when there is one.
  // prof: whose memory line to use (default: the profile Chat has picked); code: for Code mode, which
  // has no profiles and no chat list, so it gets no "<profile> mode" or first-chat line.
  function subline(name, h, prof = profileById(modeId()), { code = false } = {}) {
    const d = new Date(), day = d.getDay();
    const dayName = d.toLocaleDateString(UI_LANG, { weekday: "long" });
    const n = name ? `, ${name}` : "";
    const pool = [`Happy ${dayName}${n}. Ask anything, or pick up where you left off.`];
    if (day === 1) pool.push(`A fresh week${n}. What's first on the list?`);
    else if (day === 5) pool.push(`Almost the weekend${n}. Let's wrap up what matters.`);
    else if (day === 0 || day === 6) pool.push(`A calm ${dayName}${n}. Take your time with it.`);
    else pool.push(`Midweek${n}. What can I take off your plate?`);
    if (h >= 5 && h < 12) pool.push(`Early start${n}? Let's make it count.`);
    else if (h >= 18 || h < 5) pool.push(h >= 23 || h < 5 ? `Burning the midnight oil${n}? I'm here.` : `Winding down${n}? One more thing to sort out?`);
    if (!code && profilesList().length > 1) pool.push(`${prof.name} mode${n}. What do you need?`);
    if (!code && listLoaded && !list.length) return "Type a question below and press Enter. For example: What should I cook tonight?";
    const made = greetLines.get(prof.id)?.line;
    if (made) return made;
    return pool[Math.floor(greetingSeed * 1000) % pool.length];
  }

  function renderMessage(m, i) {
    const wrap = el("div", "msg " + m.role);
    wrap.dataset.id = m.id || "";
    // a chat brought in from another app (importer.py) says so above its first message
    if (i === 0 && current?.import?.label) {
      const when = current.import.at ? new Date(current.import.at).toLocaleDateString(UI_LANG, { day: "numeric", month: "short", year: "numeric" }) : "";
      wrap.append(el("p", "import-note", `Imported from ${current.import.label}${when ? ` on ${when}` : ""}. Tool steps show what ran there; nothing runs again here.`));
    }
    if (m.role === "user" && m.routine && window.Routines) {   // a routine's scheduled run (routines.js): one compact line
      wrap.classList.add("routine-run");
      wrap.append(window.Routines.runLine(m));
      return wrap;
    }
    if (m.role === "user") {
      if (m.files?.length) wrap.append(window.Media.messageFiles(m.files));
      if (m.images?.length) {   // chats saved before files moved to the server
        const imgs = el("div", "msg-files");
        for (const src of m.images) { const b = el("span", "mf-img"); const im = new Image(); im.src = src; im.alt = "Attached image"; b.append(im); imgs.append(b); }
        wrap.append(imgs);
      }
      if (m.text) {
        const bubble = el("div", "bubble");
        const text = m.text.trimEnd();   // a trailing space or line break would add to the bubble's right padding
        const slash = /^\/[A-Za-z0-9][\w.:-]*/.exec(text);   // a /skill or /app the user picked
        if (slash) {
          bubble.append(el("span", "slash-tok", slash[0]), text.slice(slash[0].length));
          bubble.classList.toggle("slash-only", text.length === slash[0].length);   // just the chip: it fills the bubble evenly
        }
        else bubble.textContent = text;
        wrap.append(bubble);
      }
      const a = el("div", "actions user-actions");
      // an edited message: its earlier versions, each with the replies that followed it
      if (hasVersions(m)) a.append(versionSwitcher(m, "Your message", (n, label) => switchUserVersion(m, n, label)));
      a.append(btn(icon.copy, "Copy message", (b) => copy(m.text || "", b), "Copy"));
      if (!chatBusy(current)) a.append(btn(icon.edit, "Edit message", () => editMessage(wrap, m), "Edit"));
      wrap.append(a);
      return wrap;
    }
    fillAssistant(wrap, m, i === current.messages.length - 1);
    return wrap;
  }

  function fillAssistant(wrap, m, isLast) {
    wrap.innerHTML = "";
    wrap._len = -1;
    wrap._think = null;
    const parts = {
      thinking: el("div", "slot-thinking"), steps: el("div", "slot-steps"), results: el("div", "slot-results"),
      body: el("div", "body" + (m.streaming ? " pending" : "")), status: el("div", "slot-status"),
      learn: el("div", "slot-learn"), foot: el("div", "slot-foot"),
    };
    wrap._parts = parts;
    wrap.append(parts.thinking, parts.steps, parts.results, parts.body, parts.status, parts.learn, parts.foot);
    updateAssistant(wrap, m, isLast, true);
  }

  // Updates only what changed, so expanded sections, scroll positions and selections survive streaming.
  function updateAssistant(wrap, m, isLast, full = false) {
    const p = wrap._parts;
    // thinking: its row stands alone, or leads the run of steps that follows (renderSteps moves it there)
    let d = wrap._think;
    if (m.reasoning) {
      if (!d) {
        d = wrap._think = el("details", "thinking");
        // one quiet row: the doorway (lit while thinking), what happened, a chevron
        d.innerHTML = `<summary><span class="door sm" aria-hidden="true"></span><span class="think-label"></span>${icon.chevron}</summary>`;
        d.append(el("div", "thoughts"));
        d.ontoggle = () => { m.thinkingOpen = d.open; };
        if (m.thinkingOpen) d.open = true;
        p.thinking.append(d);
      }
      d.className = "thinking" + (m.thinkingLive ? " live" : "");
      d.querySelector("summary .door").className = "door sm" + (m.thinkingLive ? " live" : " off");
      const secs = m.thinkMs ? Math.max(1, Math.round(m.thinkMs / 1000)) : 0;
      const lab = d.querySelector(".think-label");
      lab.className = "think-label" + (m.thinkingLive ? " live-text" : "");
      lab.textContent = m.thinkingLive ? "Thinking…" : secs ? `Thought for ${secs}s` : "Thoughts";
      const t = d.querySelector(".thoughts");
      if (t.textContent.length !== m.reasoning.trim().length) t.textContent = m.reasoning.trim();
    } else if (d) { d.remove(); d = wrap._think = null; }

    // steps and their media
    const sig = JSON.stringify([d ? [!!m.thinkingLive, m.thinkMs] : 0, (m.steps || []).map((s) => [s.id, s.running, s.ok, !!s.media, s.image?.id, s.progress, s.download, s.task, !!s.approval, s.decision, s.decided, s.summary, s.file?.id, s.proposals?.map((r) => r.decided)])]);
    if (full || sig !== wrap._stepSig) {
      wrap._stepSig = sig;
      const scrolled = d?.querySelector(".thoughts").scrollTop;   // moving the row would lose the reader's place
      const box = m.steps?.length ? renderSteps(m.steps, m, d, d?.parentNode === p.thinking) : null;
      p.steps.replaceChildren(...(box ? [box] : []));
      if (d) {
        if (!box?.contains(d)) p.thinking.append(d);
        d.querySelector(".thoughts").scrollTop = scrolled;
      }
      p.results.replaceChildren(...renderResults(m.steps || []));
    }

    // body
    if (full || (m.content || "").length !== wrap._len || !!m.quiet !== !!wrap._quiet) {
      wrap._len = (m.content || "").length;
      wrap._quiet = !!m.quiet;
      if (m.quiet && !(m.content || "").trim()) p.body.replaceChildren(el("p", "rt-quiet", "Nothing needs you today"));   // a routine run with nothing to report
      else {
        p.body.innerHTML = window.renderMarkdown(m.content || "", { images: imagesOf(m) });
        window.enhanceMarkdown(p.body, { final: !m.streaming });
      }
    }
    p.body.className = "body" + (m.streaming ? " pending" : "");

    // status
    p.status.replaceChildren();
    if (m.reconnecting) p.status.append(el("p", "note", m.reconnecting));
    else if (m.swapStatus && m.streaming) p.status.append(el("p", "note", m.swapStatus));
    if (m.error) {
      // what happened, and (on the latest reply) a way to try again
      const e = el("div", "error");
      e.setAttribute("role", "alert");
      e.append(el("span", "error-text", m.error));
      if (m.errorDetail && m.errorDetail !== m.error) {
        const d = el("details", "error-details");
        d.open = viewLevel() === "technical";
        d.append(el("summary", "", "Details"), el("pre", "", m.errorDetail));
        e.append(d);
      }
      if (isLast && !m.streaming && current?.messages.includes(m)) {
        const again = el("button", "btn-retry", "Try again");
        again.type = "button";
        again.onclick = () => regenerate();
        e.append(again);
      }
      p.status.append(e);
    }
    if (m.truncated && !m.streaming) p.status.append(el("p", "note", "The reply hit the length limit and stopped. Ask Shiel to continue."));

    // what it asked to remember or forget, waiting for your OK (learning.js)
    const learnSig = m.streaming ? "" : (m.steps || []).filter((s) => s.name !== "schedule").map((s) => stepRows(s).map((r) => r.id).join(",")).join(",");
    if (full || learnSig !== wrap._learnSig) {
      wrap._learnSig = learnSig;
      if (learnSig.replace(/,/g, "") && window.Learning) window.Learning.mount(p.learn, m, current);
      else p.learn.replaceChildren();
    }

    // footer: sources + actions
    if (full || !m.streaming) {
      p.foot.replaceChildren();
      if (!m.streaming) {
        const chips = window.Media.sourceChips(sourcesOf(m));
        if (chips) p.foot.append(chips);
        p.foot.append(actionsFor(m, isLast));
      }
    }
  }

  // image URL -> signed proxy address, for pictures this reply's tools returned
  function imagesOf(m) {
    const map = new Map();
    const key = window.Embeds.urlKey;
    for (const st of m.steps || []) for (const it of st.media || []) {
      if (it.image && it.image_p) map.set(key(it.image), it.image_p);
      if (it.thumbnail && it.thumbnail_p) map.set(key(it.thumbnail), it.thumbnail_p);
    }
    return map;
  }

  function sourcesOf(m) {
    const out = [];
    const linked = new Set([...(m.content || "").matchAll(/\]\((https?:\/\/[^)\s]+)\)/g)].map((x) => x[1]));
    for (const st of m.steps || []) {
      if (st.ok === false) continue;
      if (st.name === "fetch_url") out.push(...(st.sources || []));
      if (st.name === "web_search") out.push(...(st.sources || []).filter((s) => linked.has(s.url)));
    }
    return out;
  }

  function actionsFor(m, isLast) {
    const a = el("div", "actions");
    if (hasVersions(m)) a.append(versionSwitcher(m, "Reply", (n, label) => switchVersion(m, n, label)));
    if (m.content) a.append(btn(icon.copy, "Copy reply", (b) => copy(m.content, b), "Copy"));
    if (isLast) a.append(btn(icon.retry, "Regenerate", regenerate));
    if (isLast && m.content && !m.streaming && current?.messages.includes(m)) a.append(rewriteReplyButton());
    // the finished chat's last reply: write down how this was done, for next time (connectors.js)
    // (connectors.js loads after this file, so it's looked up on click: the first paint may come before it)
    if (isLast && (m.content || m.steps?.length) && current?.messages.includes(m)) {
      const chatId = current.id;
      const s = btn(icon.skill, "", () => window.Connectors?.draftSkillFromChat(chatId));
      s.classList.add("act-label");
      s.removeAttribute("aria-label");   // named by its text
      s.removeAttribute("data-tooltip");
      s.append(el("span", null, "Save as skill"));
      a.append(s);
    }
    if (m.lora) a.append(el("span", "tag", "Unfiltered"));
    if (m.stopped) a.append(el("span", "stat", "Stopped"));
    if (m.steered) a.append(el("span", "stat", "Steered"));
    // the speed is a technical detail: shown only with Settings > Appearance > Show technical details
    // (CSS hides it otherwise); last, so hiding it never moves the others
    if (m.tps) {
      const sp = el("span", "stat speed", `${m.tps.toFixed(0)} tok/s`);
      sp.title = "How fast this reply was written, in tokens (word pieces) per second";
      a.append(sp);
    }
    return a;
  }

  // Versions of a message (m.alts, m.n): regenerated replies, or edits of a user message.
  function hasVersions(m) { return Array.isArray(m.alts) && m.alts.length > 0; }
  // "‹ 2 / 3 ›". pick(n, label) shows version n; label is the button used, so focus can go back to it.
  function versionSwitcher(m, what, pick) {
    const n = m.n || 1, nums = [n, ...m.alts.map((x) => x.n)].sort((x, y) => x - y);
    const pos = nums.indexOf(n), total = nums.length;
    const v = el("span", "versions");
    v.setAttribute("role", "group");
    v.setAttribute("aria-label", `${what}, version ${pos + 1} of ${total}`);   // read out when focus lands in it
    const prev = btn(icon.left, "Previous version", () => pick(nums[pos - 1], "Previous version"), "Previous");
    const next = btn(icon.chevron, "Next version", () => pick(nums[pos + 1], "Next version"), "Next");
    prev.disabled = pos === 0; next.disabled = pos === total - 1;
    const num = el("span", "vnum", `${pos + 1} / ${total}`);
    num.setAttribute("aria-hidden", "true");   // the group's label says it in words
    v.append(prev, num, next);
    // replies from different models (imported side-by-side answers): say whose this one is
    if (m.model && m.alts.some((x) => x.model && x.model !== m.model)) {
      v.append(el("span", "vmodel", m.model));
      v.setAttribute("aria-label", `${what} from ${m.model}, version ${pos + 1} of ${total}`);
    } else if (m.mode && m.alts.some((x) => x.mode && x.mode !== m.mode)) {
      // the same reply in Fast and in Quality: say which this one is
      const name = ANSWER_LABELS[m.mode] || m.mode;
      v.append(el("span", "vmodel", name));
      v.setAttribute("aria-label", `${what} in ${name}, version ${pos + 1} of ${total}`);
    }
    return v;
  }
  // After a switch re-renders a message, the keyboard stays on its switcher (the same arrow if it can
  // still go that way, else the other one).
  function refocusSwitcher(node, label) {
    if (!label || !node) return;
    const bs = [...node.querySelectorAll(".versions button")];
    (bs.find((b) => b.getAttribute("aria-label") === label && !b.disabled) || bs.find((b) => !b.disabled))?.focus();
  }

  const host = (u) => window.Media.host(u) || u;
  // The model's image tools that show as an ordinary step row: [while running, done, failed]
  const IMAGE_LABELS = {
    image_queue: (a) => a.action === "cancel" ? ["Canceling images…", "Canceled images", "Couldn't cancel"]
      : ["Checking the image queue…", "Checked the image queue", "Couldn't check the image queue"],
    image_settings: (a, st) => a.set ? ["Changing image settings…", st.summary === "no change" ? "Image settings unchanged" : "Changed image settings", "Couldn't change image settings"]
      : ["Reading image settings…", "Image settings", "Couldn't read image settings"],
    remove_lora: (a) => [`Removing ${a.name || "a LoRA"}…`, `Removed ${a.name || "a LoRA"}`, "Couldn't remove the LoRA"],
    list_loras: () => ["Listing LoRAs…", "Listed LoRAs", "Couldn't list LoRAs"],
    civitai_search: (a) => [`Searching Civitai for “${a.query || ""}”…`, `Searched Civitai for “${a.query || ""}”`, "Couldn't search Civitai"],
    add_lora: (a, st) => [st.download && window.loraDownloadText ? window.loraDownloadText(st.download) : "Adding a LoRA…",
      "Added a LoRA", "Couldn't add the LoRA"],
    danbooru_prompt: () => ["Writing Danbooru tags…", "Wrote Danbooru tags", "Couldn't write the tags"],
    queue_images: (a, st) => [st.download && window.loraDownloadText ? window.loraDownloadText(st.download)
      : st.task ? `Writing tags for task ${st.task} of ${a.tasks?.length || st.task}…` : "Queueing images…",
      "Queued images", "Couldn't queue the images"],
  };

  const IMAGE_STEPS = new Set(["generate_image", "queue_images", "danbooru_prompt"]);
  // Runs of ordinary steps fold into one row ("Thought for 4s, searched the web 3 times, read 2 pages");
  // a chevron opens them. Image cards stand on their own and end a run.
  const pl = (n, one, many) => window.StepGroup.plural(n, one, many);
  const STEP_CATS = {
    think: (rs) => rs[0].label,
    search: (rs, a) => `${a ? "Searching" : "Searched"} the web${rs.length > 1 ? ` ${rs.length} times` : ""}`,
    page: (rs, a) => `${a ? "Reading" : "Read"} ${pl(rs.length, "page")}`,
    doc: (rs, a) => `${a ? "Reading" : "Read"} ${pl(rs.length, "document")}`,
    memory: (rs, a) => `${a ? "Updating" : "Updated"} memory`,
    chats: (rs, a) => `${a ? "Looking through" : "Looked through"} earlier chats`,
    imgtool: (rs, a) => `${a ? "Using" : "Used"} ${pl(rs.length, "image tool")}`,
    connector: (rs, a) => `${a ? "Using" : "Used"} ${pl(rs.length, "connector tool")}`,
    other: (rs, a) => `${a ? "Using" : "Used"} ${pl(rs.length, "tool")}`,
    compact: (rs, a) => `${a ? "Summarizing" : "Summarized"} earlier messages`,
    check: (rs, a) => `${a ? "Checking" : "Checked"} the answer`,
    todo: (rs, a) => `${a ? "Updating" : "Updated"} your to-do list`,
  };
  function stepCat(st) {
    if (st.name === "web_search") return "search";
    if (st.name === "fetch_url") return "page";
    if (st.name === "read_file") return "doc";
    if (["remember", "forget", "review_memories"].includes(st.name)) return "memory";
    if (st.name === "search_chat") return "chats";
    if (st.name === "compact_context") return "compact";
    if (st.name === "check_answer") return "check";
    if (st.name === "todo" || st.name === "schedule") return "todo";
    if (IMAGE_LABELS[st.name]) return "imgtool";
    if (window.Connectors?.isStep(st.name)) return "connector";
    return "other";
  }
  // think: the reply's thinking row, if it has one; thinkAlone: it stood on its own until now
  function renderSteps(steps, m, think, thinkAlone) {
    const box = el("div", "steps");
    let run = [];
    const flush = () => {
      if (!run.length) return;
      const key = run[0].id;
      if (think) {
        const secs = m.thinkMs ? Math.max(1, Math.round(m.thinkMs / 1000)) : 0;
        if (think.open && thinkAlone) openSteps.add("g:" + key);   // someone is reading it: don't fold it away
        run.unshift({ node: think, cat: "think", aside: true, running: !!m.thinkingLive,
                      label: m.thinkingLive ? "Thinking" : secs ? `Thought for ${secs}s` : "Thought" });
        think = null;
      }
      box.append(...window.StepGroup.build(run, { key, cats: STEP_CATS, open: openSteps }));
      run = [];
    };
    for (const st of steps) {
      if (IMAGE_STEPS.has(st.name) && window.renderImageStep) {
        try { const node = window.renderImageStep(st); if (node) { flush(); think = null; box.append(node); continue; } } catch (e) { console.error(e); }
      }
      // a reminder or routine to confirm (its card, then one line), and what a to-do change did with Undo
      // (routines.js): they stand on their own, like image cards
      if ((st.name === "schedule" || st.name === "todo") && window.Routines) {
        try {
          const node = st.name === "schedule" ? window.Routines.stepNode(st, { chatId: current?.id }) : window.Routines.todoNode(st);
          if (node) { flush(); think = null; box.append(node); continue; }
        } catch (e) { console.error(e); }
      }
      const d = el("details", "step" + (st.running ? " live" : "") + (st.ok === false ? " failed" : ""));
      if (openSteps.has(st.id)) d.open = true;
      d.ontoggle = () => { if (d._auto) { d._auto = false; return; } if (d.open) openSteps.add(st.id); else openSteps.delete(st.id); };
      const sum = el("summary");
      const label = el("span", "step-label");
      const kind = st.args?.type;
      let ico = icon.page;
      if (st.name === "web_search") {
        ico = kind === "images" ? icon.photo : kind === "videos" ? icon.film : icon.search;
        const what = kind === "images" ? "photos of" : kind === "videos" ? "videos of" : "";
        const verb = st.running ? "Searching" : st.ok === false ? "Couldn't search" : "Searched";
        label.textContent = `${verb} ${what} “${st.args?.query || ""}”`.replace("  ", " ");
      } else if (st.name === "fetch_url") {
        label.textContent = `${st.running ? "Reading" : st.ok === false ? "Couldn't open" : "Read"} ${host(st.args?.url || "")}`;
      } else if (st.name === "read_file") {
        label.textContent = `${st.running ? "Reading" : "Read"} ${st.summary || "your document"}`;
      } else if (st.name === "search_vault") {
        ico = icon.search;
        label.textContent = st.running ? "Searching Obsidian" : st.ok === false ? "Couldn't search Obsidian" : "Searched Obsidian";
      } else if (st.name === "read_vault_note") {
        label.textContent = st.running ? "Reading Obsidian note" : st.ok === false ? "Couldn't read Obsidian note" : "Read Obsidian note";
      } else if (st.name === "remember" || st.name === "forget") {
        ico = icon.memory;
        const verb = st.name === "remember" ? ["Remembering", "Remembered", "Couldn't remember"] : ["Forgetting", "Forgot", "Couldn't forget"];
        const what = st.summary || st.args?.text || "";
        // queued for your OK (the card under the reply asks), then what you answered (the edited words, if changed)
        if (st.pending) verb[1] = st.name === "remember"
          ? { approved: "Remembered", dismissed: "Not saved" }[st.decided] || "Asked you before remembering"
          : { approved: "Forgot", dismissed: "Kept" }[st.decided] || "Asked you before forgetting";
        label.textContent = st.running ? `${verb[0]}…` : st.ok === false ? verb[2] : `${verb[1]}: ${what}`;
      } else if (st.name === "review_memories") {
        ico = icon.memory;
        const rows = st.proposals || [];
        label.textContent = st.running ? "Reviewing memory…" : st.ok === false ? "Couldn't review memory"
          : !rows.length ? "Reviewed memory: nothing to change"
          : rows.every((r) => r.decided) && window.Learning
            ? window.Learning.summary(rows.map((r) => ({ kind: r.kind, status: r.decided }))).replace(/\.$/, "")
            : `Asked you about ${rows.length} memory change${rows.length === 1 ? "" : "s"}`;
      } else if (st.name === "search_chat") {
        ico = icon.search;
        const reading = !!st.args?.chat_id;
        label.textContent = st.running ? (reading ? "Reading an earlier chat…" : "Looking through earlier chats…")
          : st.ok === false ? (reading ? "Couldn't open that earlier chat" : "Couldn't look through earlier chats")
          : reading ? "Read an earlier chat" : "Looked through earlier chats";
      } else if (st.name === "compact_context") {   // older turns folded into a summary (server compaction.py)
        ico = '<svg viewBox="0 0 24 24"><path d="M4 14h6v6M20 10h-6V4M10 14l-6 6M14 10l6-6"/></svg>';
        label.textContent = st.running ? "Summarizing earlier messages…"
          : st.ok === false ? "Couldn't summarize earlier messages" : "Summarized earlier messages";
      } else if (st.name === "schedule") {   // shown as a card once it's done (routines.js)
        ico = icon.clock;
        const what = st.args?.what === "routine" ? "routine" : "reminder";
        label.textContent = st.running ? `Setting up a ${what}…` : st.ok === false ? `Couldn't set up the ${what}` : `Set up a ${what}`;
      } else if (st.name === "todo") {
        ico = icon.check;
        const act = st.action || st.args?.action;
        label.textContent = st.running ? (act === "list" ? "Reading your to-do list…" : "Updating your to-do list…")
          : st.ok === false ? "Couldn't update your to-do list" : act === "list" ? "Read your to-do list" : "Updated your to-do list";
      } else if (st.name === "check_answer") {   // Quality: the draft reviewed before it was shown (answer_check.py)
        ico = icon.check;
        label.textContent = st.running ? (st.fixing ? `Fixing ${st.fixing === 1 ? "1 problem" : st.fixing + " problems"}…` : "Checking the answer…")
          : st.ok === false && !st.issues ? "Couldn't check the answer" : "Checked the answer";
      } else if (IMAGE_LABELS[st.name]) {
        ico = icon.photo;
        const [going, done, failed] = IMAGE_LABELS[st.name](st.args || {}, st);
        label.textContent = st.running ? going : st.ok === false ? failed : done;
      } else if (window.Connectors?.isStep(st.name)) {
        const r = window.Connectors.stepLabel(st);
        ico = r.icon || icon.tool; label.textContent = r.label;
      } else { ico = icon.tool; label.textContent = st.name.replace(/_/g, " "); }
      // running: the lit doorway in the icon's place, and the label being worked on
      sum.innerHTML = st.ok === false ? icon.warn : st.running ? '<span class="door sm live" aria-hidden="true"></span>' : ico;
      if (st.running) label.classList.add("live-text");
      sum.append(label);
      const quiet = ["read_file", "remember", "forget", "review_memories"].includes(st.name);
      if (st.ok === false) {
        // the reason gets its own line and wraps; a summary next to the label would push it off screen
        sum.append(el("span", "step-error", st.error || "Failed."));
      } else {
        const meta = el("span", "step-meta", st.running || quiet ? "" : (st.summary || ""));
        if (meta.textContent) sum.append(meta);
      }
      d.append(sum);
      const extra = window.Connectors?.isStep(st.name) ? window.Connectors.stepBody(st, m) : null;
      if (extra) { d.append(extra); if (st.approval) { d.open = true; d._auto = true; } }   // opened for the question only
      if (st.name === "search_chat" && st.chats?.length) {
        // each chat it found or read, as a link that opens it (at the message, in the right version)
        const ul = el("ul", "sources chat-hits");
        for (const c of st.chats) {
          const li = el("li");
          const a = el("a", null, c.title || "Untitled chat");
          a.href = "#c=" + encodeURIComponent(c.id);
          a.onclick = (e) => { if (e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); openChatAt(c.id, c.msg, c.path); };
          li.append(a, el("span", null, c.path?.length ? `${c.date} · an earlier version` : c.date || ""));
          ul.append(li);
        }
        d.append(ul);
      } else if ((st.name === "compact_context" || st.name === "check_answer") && st.text) {
        const t = el("div", "step-text");   // what the model now remembers of the turns above
        t.innerHTML = window.renderMarkdown(st.text);
        d.append(t);
      } else if (st.sources?.length) {
        const ul = el("ul", "sources");
        for (const src of st.sources) {
          const li = el("li");
          const a = el("a", null, src.title || src.url);
          a.href = /^https?:/i.test(src.url) ? src.url : "#";
          a.target = "_blank"; a.rel = "noopener noreferrer";
          li.append(a, el("span", null, host(src.url)));
          ul.append(li);
        }
        d.append(ul);
      } else if (!extra) sum.classList.add("bare");
      run.push({ node: d, id: st.id, cat: stepCat(st), running: !!st.running, failed: st.ok === false, waiting: !!st.approval,
                 what: st.args?.query || (st.args?.url ? host(st.args.url) : "") || st.summary || "",
                 icon: st.ok === false ? icon.warn : ico });
    }
    flush();
    return box;
  }

  // All photos from a reply's searches in one grid, all videos in one row.
  function renderResults(steps) {
    const photos = [], videos = [], seenP = new Set(), seenV = new Set();
    for (const st of steps) for (const it of st.media || []) {
      if (it.type === "image" && it.image && !seenP.has(it.image)) { seenP.add(it.image); photos.push(it); }
      if (it.type === "video" && it.url && !seenV.has(it.url)) { seenV.add(it.url); videos.push(it); }
    }
    const out = [];
    for (const st of steps) {
      const f = st.ok && st.name === "create_file" && st.file;
      if (!f || !/^[\w-]+$/.test(f.id || "")) continue;
      const card = el("div", "generated-file");
      const head = el("div", "generated-file-head");
      const info = el("div", "generated-file-info");
      info.append(el("strong", null, f.name || "File"), el("span", null, `${Math.max(1, Math.ceil((f.size || 0) / 1024))} KB`));
      const download = el("a", "btn small", "Download");
      download.href = window.Api.fileUrl(f.id, { download: true });
      download.setAttribute("download", f.name || "file");
      head.append(info, download);
      const details = el("details", "generated-file-preview");
      details.append(el("summary", null, "Preview"));
      const preview = el("pre", null, "Loading…");
      details.append(preview);
      details.ontoggle = async () => {
        if (!details.open || details.dataset.loaded) return;
        details.dataset.loaded = "1";
        try {
          const response = await fetch(window.Api.fileUrl(f.id));
          if (!response.ok) throw new Error();
          preview.textContent = await response.text();
        } catch { preview.textContent = "Couldn't load preview"; delete details.dataset.loaded; }
      };
      card.append(head, details); out.push(card);
    }
    if (photos.length) out.push(window.Media.gallery(photos));
    if (videos.length) out.push(window.Media.videoRow(videos));
    return out;
  }

  function btn(svg, label, fn, tooltip = label) {
    const b = el("button");
    b.type = "button"; b.innerHTML = svg;
    if (label) b.setAttribute("aria-label", label);
    if (tooltip) b.dataset.tooltip = tooltip;
    b.onclick = (e) => { e.preventDefault(); fn(b); };
    return b;
  }

  async function copy(text, b) {
    try { await navigator.clipboard.writeText(text); }
    catch {
      const ta = document.createElement("textarea");
      ta.value = text; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove();
    }
    if (b) {
      const old = b.innerHTML;
      b.innerHTML = b.dataset.copy !== undefined ? icon.check + "Copied" : icon.check;
      setTimeout(() => { b.innerHTML = old; }, 1400);
    }
  }
  els.messages.addEventListener("click", (e) => {
    const b = e.target.closest("[data-copy]");
    if (b) copy(b.closest(".code").querySelector("code").textContent, b);
  });

  // ---------------------------------------------------------------- scrolling
  // Follow a streaming reply while the reader is at its end. Any move up lets go at once (a short drag up
  // to reread a line used to snap back on the next chunk); coming back near the end follows again.
  let stick = true, lastTop = 0;
  els.thread.addEventListener("scroll", () => {
    const t = els.thread, gap = t.scrollHeight - t.scrollTop - t.clientHeight;
    if (t.scrollTop < lastTop - 1) stick = gap < 2;
    else if (gap < 80) stick = true;
    lastTop = t.scrollTop;
    jumpBtn.update();
  }, { passive: true });
  // The floating "Jump to latest" button (JumpLatest, defined near the top of this file; Code uses it too).
  const jumpBtn = JumpLatest.attach(els.thread, { onJump: () => { stick = true; } });
  function scrollToBottom(force) {
    if (force || stick) els.thread.scrollTop = els.thread.scrollHeight;
    if (force) jumpBtn.reset();
    else if (!stick) jumpBtn.fresh();   // output arrived while the reader is up the page
    jumpBtn.update();
  }

  // ================================================================ sending & queue
  const lastMsg = (chat) => chat?.messages[chat.messages.length - 1];
  const chatBusy = (chat) => { const m = lastMsg(chat); return !!(m && m.role === "assistant" && m.streaming); };
  const midSessionMode = () => {
    const v = S().defaults?.midSession;
    return v === "steer" || v === "interrupt" ? v : "queue";
  };
  const hasDraft = () => !!(els.input.value.trim() || pending.some((a) => a.state === "ready"));
  const queueOf = (chat) => (chat?.id && queues.get(chat.id)) || [];
  function ensureQueue(chat) {
    let q = queues.get(chat.id);
    if (!q) { q = []; queues.set(chat.id, q); }
    return q;
  }
  function loadQueues() {
    try {
      const raw = JSON.parse(localStorage.getItem(QUEUE_KEY) || "{}");
      if (!raw || typeof raw !== "object") return;
      for (const [cid, arr] of Object.entries(raw)) {
        if (Array.isArray(arr) && arr.length) {
          queues.set(cid, arr.filter((x) => x && (typeof x.text === "string" || Array.isArray(x.files))));
        }
      }
    } catch {}
  }
  function saveQueues() {
    try {
      const out = {};
      for (const [cid, arr] of queues.entries()) if (arr.length) out[cid] = arr;
      if (Object.keys(out).length) localStorage.setItem(QUEUE_KEY, JSON.stringify(out));
      else localStorage.removeItem(QUEUE_KEY);
    } catch {}
  }

  // ---------------------------------------------------------------- composer drafts
  // A half-written message stays with the chat it was typed in and comes back when that chat is opened again,
  // after a reload too. Device-local, like the queue: localStorage DRAFT_KEY, { [slot]: { text, files, at } },
  // slot = the chat's id, or "new" for the composer of a chat that doesn't exist yet. files are the ready
  // attachments as takeComposerDraft sends them (uploads stay on the server, so the refs keep working); one
  // still uploading isn't saved. at = the last edit: a draft untouched for 30 days goes, and at most 100 stay.
  const DRAFT_TTL = 30 * 864e5, DRAFT_MAX = 100, DRAFT_MAX_TEXT = 100000;
  // Pure: the drafts worth keeping at `now` (well-formed, not empty, not expired, the newest DRAFT_MAX).
  function pruneDrafts(all, now) {
    const keep = Object.entries(all && typeof all === "object" ? all : {})
      .filter(([, d]) => d && typeof d.text === "string" && Array.isArray(d.files) && typeof d.at === "number" && now - d.at < DRAFT_TTL)
      .map(([k, d]) => [k, { text: d.text.slice(0, DRAFT_MAX_TEXT), files: d.files.filter((f) => f && typeof f === "object" && f.id), at: d.at }])
      .filter(([, d]) => d.text.trim() || d.files.length)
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
  const attachmentRef = (a) => (a.kind === "video"
    ? { id: a.frames[0].id, kind: "video", name: a.name, duration: a.duration, frames: a.frames }
    : window.Api.fileRef(a.file));
  const composerDraft = () => ({ text: els.input.value.slice(0, DRAFT_MAX_TEXT), files: pending.filter((a) => a.state === "ready").map(attachmentRef) });
  const sameDraft = (a, b) => (a?.text || "") === (b?.text || "") && JSON.stringify(a?.files || []) === JSON.stringify(b?.files || []);
  // Writes the composer into its slot now. Unchanged content keeps its date, so opening and leaving
  // a chat doesn't make an old draft look new; an empty composer frees the slot.
  function saveDraft() {
    clearTimeout(saveDraft.t);
    if (!draftSlot) return;
    const d = composerDraft(), had = drafts[draftSlot];
    if (!d.text.trim() && !d.files.length) { if (!had) return; delete drafts[draftSlot]; }
    else if (sameDraft(had, d)) return;
    else drafts[draftSlot] = { ...d, at: Date.now() };
    storeDrafts();
  }
  const saveDraftSoon = () => { clearTimeout(saveDraft.t); saveDraft.t = setTimeout(saveDraft, 400); };
  function clearDrafts(slots) {
    let n = 0;
    for (const s of slots) if (drafts[s]) { delete drafts[s]; n++; }
    if (n) storeDrafts();
  }
  // Puts a slot's draft in the composer (an empty composer when it has none), after saving what was there.
  // The content moves only if it differs; the field takes focus only with a mouse, and only for a draft.
  function loadDraft(slot, { focus = !coarse } = {}) {
    saveDraft();
    if (slot === draftSlot) return;   // already this chat's composer (an upload in it carries on)
    draftSlot = slot;
    const d = drafts[slot] || { text: "", files: [] };
    const now = composerDraft();
    if (sameDraft(now, d) && pending.every((a) => a.state === "ready")) return;
    restoreDraft(d, { focus: focus && !!(d.text || d.files.length) });
  }
  const hasSavedDraft = (id) => !!drafts[id] && id !== current?.id;
  // A deleted chat's draft goes with it; if the composer holds it, it isn't saved back on the way out.
  function dropDraft(id) {
    if (draftSlot === id) { clearTimeout(saveDraft.t); draftSlot = null; }
    clearDrafts([id]);
  }
  function wipeDrafts() {
    clearTimeout(saveDraft.t);
    drafts = {}; draftSlot = null;
    try { localStorage.removeItem(DRAFT_KEY); } catch {}
  }
  addEventListener("pagehide", saveDraft);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") saveDraft(); });
  // another tab changed a draft: its row's label follows, and so does this composer while it isn't in use
  addEventListener("storage", (e) => {
    if (e.key !== DRAFT_KEY && e.key !== null) return;
    const before = draftSlot && drafts[draftSlot];
    loadDrafts();
    renderList();
    if (draftSlot && document.activeElement !== els.input && !sameDraft(before, drafts[draftSlot])) {
      const slot = draftSlot;
      draftSlot = null;   // take theirs as it is, without saving this one over it first
      loadDraft(slot, { focus: false });   // a change made elsewhere doesn't pull the focus here
    }
  });

  function formatFilesSummary(files) {
    if (!files?.length) return "";
    if (files.length === 1) return files[0].name || "1 attachment";
    return `${files.length} attachments`;
  }

  // The queue bar animates only for changes the person makes in the open chat: it appears with the first queued
  // message and leaves with the last, a row enters when added, leaves when removed, and the rest close up (flip).
  // Rows are reused by id, so a re-render never replays anything; switching chats draws the bar without motion.
  let queueCid = null;   // the chat the bar was last drawn for
  function renderQueue() {
    if (!els.queue) return;
    const A = window.Anim;
    const chat = current;
    const cid = chat?.id;
    const q = cid ? queueOf(chat) : [];
    const steerItem = cid ? pendingSteers.get(cid) : null;
    const same = queueCid === (cid || null);
    queueCid = cid || null;
    if (!q.length && !steerItem) {
      const clear = () => {
        els.queue.hidden = true;
        els.queue.classList.remove("is-paused", "is-steering");
        els.queue.replaceChildren();
      };
      if (A && same && !els.queue.hidden) A.leave(els.queue, "item", { then: clear });
      else { if (A) A.cancel(els.queue); clear(); }
      return;
    }
    const paused = !!cid && queuePaused.has(cid) && !steerItem;
    const busy = chatBusy(chat);
    const appearing = els.queue.hidden || els.queue.inert;   // first row, or a leave being reversed
    els.queue.hidden = false;
    if (A) { if (appearing && same) A.enter(els.queue, "item"); else if (appearing) A.cancel(els.queue); }
    els.queue.classList.toggle("is-paused", paused);
    els.queue.classList.toggle("is-steering", !!steerItem);

    const head = el("div", "cq-head");
    const status = el("div", "cq-status");
    const dot = el("span", "cq-dot"); dot.setAttribute("aria-hidden", "true");
    const statusText = steerItem
      ? "Steering after current step…"
      : paused
        ? (q.length === 1 ? "Paused · 1 message" : `Paused · ${q.length} messages`)
        : (q.length === 1 ? "Up next" : `Queued · ${q.length}`);
    status.append(dot, el("span", null, statusText));
    const headActs = el("div", "cq-head-acts");
    if (paused && !busy && q.length) {
      const resume = el("button", "btn-quiet small cq-head-btn", "Resume");
      resume.type = "button";
      resume.onclick = () => resumeQueue(chat);
      headActs.append(resume);
    }
    if (!steerItem && (q.length > 1 || paused)) {
      const clear = el("button", "btn-quiet small cq-head-btn", "Clear");
      clear.type = "button";
      clear.onclick = () => clearQueue(chat);
      headActs.append(clear);
    }
    head.append(status, headActs);

    let listEl = els.queue.querySelector(":scope > .cq-list");
    if (!listEl) {
      listEl = el("div", "cq-list");
      listEl.setAttribute("role", "list");
    }
    if (!same) listEl.replaceChildren();
    const prevRows = new Map();   // rows already drawn for this chat, by key (a leaving row is not reused)
    for (const r of listEl.children) if (r.dataset.k && !r.inert) prevRows.set(r.dataset.k, r);
    const rows = [];              // [key, row], in order
    const take = (key) => {
      const row = prevRows.get(key) || el("div", "cq-item");
      if (prevRows.has(key)) row.replaceChildren();
      else {
        row.setAttribute("role", "listitem");
        row.dataset.k = key;
        row.addEventListener("contextmenu", (e) => row._ctx?.(e));
      }
      rows.push([key, row]);
      return row;
    };

    if (steerItem) {
      const row = take("steer");
      row.append(el("span", "cq-num", "→"));
      const tx = el("div", "cq-text");
      const preview = (steerItem.text || "").replace(/\s+/g, " ").trim() || formatFilesSummary(steerItem.files);
      tx.append(el("div", "cq-preview", preview));
      if ((steerItem.text || "").trim() && steerItem.files?.length) tx.append(el("div", "cq-meta", formatFilesSummary(steerItem.files)));
      row.append(tx);
    }

    q.forEach((item, idx) => {
      const row = take("q" + item.id);
      row.dataset.qid = item.id;
      row.append(el("span", "cq-num", String(idx + 1)));

      const tx = el("div", "cq-text");
      const cleanText = (item.text || "").replace(/\s+/g, " ").trim();
      tx.append(el("div", "cq-preview", cleanText || formatFilesSummary(item.files) || "Message"));
      if (cleanText && item.files?.length) tx.append(el("div", "cq-meta", formatFilesSummary(item.files)));

      const tools = el("div", "cq-tools");
      if (busy) {
        const sb = btn(icon.steer, "Steer active reply with this message", () => steerQueuedItem(chat, item.id), "Steer");
        sb.classList.add("cq-btn");
        tools.append(sb);
      }
      const nowBtn = btn(icon.sendNow, busy ? "Interrupt and send now" : "Send now", () => sendQueuedNow(chat, item.id), "Send now");
      nowBtn.classList.add("cq-btn");
      const editBtn = btn(icon.edit, "Edit queued message", () => editQueuedItem(chat, item.id), "Edit");
      editBtn.classList.add("cq-btn");
      tools.append(nowBtn, editBtn);

      if (q.length > 1) {
        const upBtn = btn(icon.up, "Move message up", () => moveQueuedItem(chat, item.id, -1), "Move up");
        upBtn.classList.add("cq-btn"); upBtn.disabled = idx === 0;
        const dnBtn = btn(icon.down, "Move message down", () => moveQueuedItem(chat, item.id, 1), "Move down");
        dnBtn.classList.add("cq-btn"); dnBtn.disabled = idx === q.length - 1;
        tools.append(upBtn, dnBtn);
      }

      const rmBtn = btn(icon.trash, "Remove queued message", () => removeQueuedItem(chat, item.id), "Remove");
      rmBtn.classList.add("cq-btn", "danger");
      tools.append(rmBtn);

      const more = btn(MORE_ICON, "Queued message actions", () => {
        const r = more.getBoundingClientRect();
        openQueueMenu(chat, item, idx, q.length, { x: r.right - 200, y: r.bottom + 4 });
      }, "Actions");
      more.classList.add("cq-btn", "cq-more");
      more.setAttribute("aria-haspopup", "menu");
      tools.append(more);

      row._ctx = (e) => {
        e.preventDefault();
        openQueueMenu(chat, item, idx, q.length, { x: e.clientX, y: e.clientY });
      };

      row.append(tx, tools);
    });

    // Rows that are gone leave in place (out of flow, where they were) while the rest close up.
    const keep = new Set(rows.map(([k]) => k));
    const gone = [...prevRows].filter(([k]) => !keep.has(k)).map(([, r]) => r);
    const kept = rows.filter(([k]) => prevRows.has(k)).map(([, r]) => r);
    const animate = !!A && same && !appearing && !els.queue.hidden;
    const mutate = () => {
      const was = new Map();   // leaving row -> where it is on screen now
      for (const r of gone) {
        if (!animate) { r.remove(); continue; }
        was.set(r, r.getBoundingClientRect());
        r.style.cssText = `position:absolute;left:0;top:${r.offsetTop}px;width:${r.offsetWidth}px`;
        A.leave(r, "item");
      }
      listEl.append(...rows.map(([, r]) => r));
      const oldHead = els.queue.querySelector(":scope > .cq-head");
      if (oldHead) oldHead.replaceWith(head); else els.queue.prepend(head);
      if (listEl.parentNode !== els.queue) els.queue.append(listEl);
      // The list is anchored to the bottom, so it moves when it shrinks: put each leaving row back on the
      // screen position it had, so it fades where it was instead of sliding onto its neighbour.
      for (const [r, b] of was) {
        const dy = b.top - r.getBoundingClientRect().top;
        if (Math.abs(dy) > .5) r.style.top = (parseFloat(r.style.top) + dy) + "px";
      }
    };
    if (animate) {
      A.flip(kept, mutate);
      A.stagger(rows.filter(([k]) => !prevRows.has(k)).map(([, r]) => r), "item", { each: .04 });
    } else mutate();
  }

  function openQueueMenu(chat, item, idx, total, at) {
    const busy = chatBusy(chat);
    window.ContextMenu.show(at, [
      busy ? { label: "Steer reply", icon: icon.steer, run: () => steerQueuedItem(chat, item.id) } : null,
      { label: busy ? "Interrupt & send now" : "Send now", icon: icon.sendNow, run: () => sendQueuedNow(chat, item.id) },
      { label: "Edit", icon: icon.edit, run: () => editQueuedItem(chat, item.id) },
      total > 1 ? { label: "Move up", icon: icon.up, disabled: idx === 0, run: () => moveQueuedItem(chat, item.id, -1) } : null,
      total > 1 ? { label: "Move down", icon: icon.down, disabled: idx === total - 1, run: () => moveQueuedItem(chat, item.id, 1) } : null,
      { separator: true },
      { label: "Remove", icon: icon.trash, danger: true, run: () => removeQueuedItem(chat, item.id) },
    ], { label: "Queued message" });
  }

  function popQueuedItem(chat, qid) {
    const q = queues.get(chat?.id);
    if (!q) return null;
    const i = q.findIndex((x) => x.id === qid);
    if (i < 0) return null;
    const [item] = q.splice(i, 1);
    if (!q.length) { queues.delete(chat.id); queuePaused.delete(chat.id); }
    saveQueues();
    if (current === chat) renderQueue();
    return item;
  }

  function removeQueuedItem(chat, qid) { popQueuedItem(chat, qid); }

  function moveQueuedItem(chat, qid, delta) {
    const q = queues.get(chat?.id);
    if (!q) return;
    const i = q.findIndex((x) => x.id === qid);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= q.length) return;
    [q[i], q[j]] = [q[j], q[i]];
    saveQueues();
    if (current === chat) renderQueue();
  }

  function clearQueue(chat) {
    if (!chat?.id) return;
    queues.delete(chat.id);
    queuePaused.delete(chat.id);
    saveQueues();
    if (current === chat) renderQueue();
  }

  async function resumeQueue(chat) {
    if (!chat?.id || chatBusy(chat)) return;
    queuePaused.delete(chat.id);
    const q = queues.get(chat.id);
    if (!q?.length) { renderQueue(); return; }
    const next = q.shift();
    if (!q.length) queues.delete(chat.id);
    saveQueues();
    if (current === chat) renderQueue();
    await dispatchMessage(chat, next, { silentConflict: true });
  }

  async function editQueuedItem(chat, qid) {
    if ((els.input.value.trim() || pending.length) && !await Dialog.confirm("Replace your current draft with this queued message?", { ok: "Replace" })) return;
    const item = popQueuedItem(chat, qid);
    if (!item) return;
    restoreDraft(item);
  }

  async function sendQueuedNow(chat, qid) {
    const item = popQueuedItem(chat, qid);
    if (!item) return;
    queuePaused.delete(chat.id);
    if (chatBusy(chat)) await interruptWithItem(chat, item);
    else await dispatchMessage(chat, item, { silentConflict: true });
  }

  async function steerQueuedItem(chat, qid) {
    const item = popQueuedItem(chat, qid);
    if (!item) return;
    queuePaused.delete(chat.id);
    await steerWithItem(chat, item);
  }

  function params(chat) {
    const d = S().defaults || {};
    // a writing action (Fix spelling, Shorter, ...) runs Fast whatever the Answers choice
    const ask = chat?.messages?.[chat.messages.length - 2];
    const quick = ask?.role === "user" && !!ask.quick;
    if (controlsKind() === "simple") {
      // the server picks the model and how much it thinks; api.js sends mode beside params
      const p = { mode: quick ? "fast" : answerMode() };
      if (loraAvailable) p.lora = [{ id: 0, scale: chatProfile(chat).lora > 0 ? 1.0 : 0.0 }];
      return p;
    }
    const p = { reasoning_effort: quick ? "off" : effectiveEffort(chat) };
    if (p.reasoning_effort === "off") Object.assign(p, { temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 });
    // the server sets the strength from the chat's profile; this says the adapter is loaded
    if (loraAvailable) p.lora = [{ id: 0, scale: chatProfile(chat).lora > 0 ? 1.0 : 0.0 }];
    const chosenModel = chosenModelId(chat);
    if (chosenModel && (multiModel || chat?.model)) p.model = chosenModel;
    return p;
  }

  function takeComposerDraft() {
    if (pending.some((a) => a.state === "uploading")) { toast("Wait for the attachments to finish uploading."); return null; }
    const text = els.input.value.trim();
    const ready = pending.filter((a) => a.state === "ready");
    if (!text && !ready.length) return null;
    const files = ready.map(attachmentRef);
    for (const a of pending) if (a.preview?.startsWith("blob:")) URL.revokeObjectURL(a.preview);
    pending = []; renderAttachments();
    els.input.value = ""; autosize(); updateSend(); paintWriteActs();
    // sent or queued: the draft is done (a "new" one becomes a chat in ensureChatForDraft)
    clearDrafts([draftSlot]);
    return { id: uid(), text, files };
  }

  // Fills the composer with item ({text, files}): a queued message taken back to edit, or a chat's saved draft.
  function restoreDraft(item, { focus = true } = {}) {
    for (const a of pending) if (a.preview?.startsWith("blob:")) URL.revokeObjectURL(a.preview);
    pending = (item.files || []).map((f) => {
      if (f.kind === "video") return { key: uid(), kind: "video", name: f.name, duration: f.duration, state: "ready", frames: f.frames, preview: f.frames?.[0] ? window.Api.fileUrl(f.frames[0].id) : "" };
      if (f.kind === "image") return { key: uid(), kind: "image", name: f.name, state: "ready", file: f, preview: window.Api.fileUrl(f.id) };
      return { key: uid(), kind: "document", name: f.name, state: "ready", file: f };
    });
    els.input.value = item.text || "";
    renderAttachments(); autosize(); updateSend(); paintWriteActs();
    if (focus) {
      els.input.focus({ preventScroll: true });
      els.input.setSelectionRange(els.input.value.length, els.input.value.length);
    }
    saveDraft();
  }

  function ensureChatForDraft(item) {
    if (current) return current;
    const now = Date.now();
    const title = (item.text || item.files?.[0]?.name || "New chat").replace(/\s+/g, " ").slice(0, 60);
    current = { id: uid(), title, autoTitle: true, created: now, updated: now, messages: [], rev: 0, _loaded: true,
                profile: profileById(S().defaults?.profile).id };
    const chosenModel = chosenModelId(null);
    if (chosenModel && multiModel) current.model = chosenModel;
    docs.set(current.id, current);
    upsertMeta(current);
    history.replaceState(null, "", "#c=" + current.id);
    draftSlot = current.id;   // the composer now writes to the chat it started
    return current;
  }

  async function dispatchMessage(chat, item, { silentConflict = false } = {}) {
    await reply(chat, (c) => {
      c.messages.push({ id: uid(), role: "user", text: item.text || "", files: item.files || [], ...(item.quick ? { quick: item.quick } : {}) });
      return newAssistant(c);
    }, { silentConflict });
  }

  function enqueueItem(chat, item) {
    ensureQueue(chat).push(item);
    saveQueues();
    if (current === chat) renderQueue();
  }

  async function interruptWithItem(chat, item) {
    const m = lastMsg(chat);
    if (m && m.role === "assistant" && m.streaming) {
      if (!m.jobId && m._startPromise) {
        m.cancelRequested = true;
        try { await m._startPromise; } catch {}
      } else {
        await stop(m, { keepQueue: true });
      }
    }
    await dispatchMessage(chat, item, { silentConflict: true });
  }

  async function steerWithItem(chat, item) {
    const m = lastMsg(chat);
    if (!m || m.role !== "assistant" || !m.streaming) {
      await dispatchMessage(chat, item, { silentConflict: true });
      return;
    }
    if (pendingSteers.has(chat.id)) {
      ensureQueue(chat).unshift(item);
      saveQueues();
      if (current === chat) renderQueue();
      return;
    }
    pendingSteers.set(chat.id, item);
    if (current === chat) renderQueue();
    if (!m.jobId) {
      m.steerRequested = true;
      return;
    }
    try {
      await fetch(`/api/jobs/${m.jobId}/steer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "manual" });
    } catch {}
  }

  async function submit({ mode: overrideMode = null, quick = null } = {}) {
    if (!hasDraft()) {
      if (chatBusy(current) && !overrideMode) stop(lastMsg(current));
      return;
    }
    const item = takeComposerDraft();
    if (!item) return;
    if (quick) item.quick = quick;
    if (!chatBusy(current)) {
      const chat = ensureChatForDraft(item);
      if (overrideMode === "queue" && queuePaused.has(chat.id) && queueOf(chat).length) {
        enqueueItem(chat, item);
        return;
      }
      await dispatchMessage(chat, item);
      return;
    }
    const action = overrideMode || midSessionMode();
    if (action === "interrupt") await interruptWithItem(current, item);
    else if (action === "steer") await steerWithItem(current, item);
    else enqueueItem(current, item);
  }

  function newAssistant(chat) {
    const m = { id: uid(), role: "assistant", content: "", reasoning: "", streaming: true, lora: loraAvailable && chatProfile(chat).lora > 0 };
    chat.messages.push(m);
    return m;
  }

  // prepare(chat) adds the messages for this turn and returns the assistant placeholder.
  // If another device changed the chat meanwhile, prepare runs again on the newer copy.
  async function reply(chat, prepare, { silentConflict = false } = {}) {
    const known = new Set(chat.messages.map((x) => x.id));
    let m = prepare(chat);
    delete chat.archived;     // a reply brings an archived chat back to the sidebar
    chat.updated = Date.now();
    upsertMeta(chat);
    if (current === chat) { renderThread({ live: known }); scrollToBottom(true); updateBusy(); }
    renderList();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const startP = window.Api.startJob(chat, m.id, S().defaults?.web !== false, params(chat), { refreshCtx: refreshNext.has(chat.id) });
        m._startPromise = startP;
        const r = await startP;
        delete m._startPromise;
        if (r.conflict) {
          adopt(r.conflict);
          if (!silentConflict) toast("This chat changed on another device; your message was added to the latest version.");
          m = prepare(chat);
          delete chat.archived;
          if (current === chat) renderThread();
          continue;
        }
        m.jobId = r.id;
        if (r.mode) m.mode = r.mode; else delete m.mode;
        refreshNext.delete(chat.id);
        if (r.profile) chat.profile = r.profile;
        upsertMeta(chat); renderList();
        if (m.cancelRequested) {
          delete m.cancelRequested;
          await stop(m, { keepQueue: true });
          return;
        }
        if (m.steerRequested) {
          delete m.steerRequested;
          fetch(`/api/jobs/${m.jobId}/steer`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "manual" }).catch(() => {});
        }
        follow(chat, m);
        return;
      } catch (err) {
        delete m._startPromise;
        m.streaming = false;
        // a refusal with its own plain sentence (400s) is shown as written; network and 5xx failures
        // ("Failed to fetch", "HTTP 502") are not sentences a person can act on
        const plain = err.signedOut || (err.status >= 400 && err.status < 500 && err.message && !/^HTTP \d|^The server returned/.test(err.message));
        m.error = plain || /^This chat keeps changing/.test(err.message || "") ? err.message
          : "Shiel isn't responding. Close and reopen the app, then press Try again.";
        m.errorDetail = m.error === err.message ? "" : String(err.message || "");
        if (err.signedOut) noteSignedOut();
        if (queueOf(chat).length && S().defaults?.pauseQueueOnStop !== false) queuePaused.add(chat.id);
        paintMsg(chat, m, true);
        if (current === chat) updateBusy();
        refreshConfig();
        return;
      }
    }
    m.streaming = false; m.error = "This chat keeps changing on another device. Try again.";
    paintMsg(chat, m, true);
    if (current === chat) updateBusy();
  }

  function regenerate() {
    const chat = current;
    if (!chat || chatBusy(chat)) return;
    const last = lastMsg(chat);
    reply(chat, (c) => {
      const m = lastMsg(c);
      if (m?.role === "assistant") {
        if (m.content || m.steps?.length) {
          const snap = { n: m.n || 1 };
          for (const k of ["content", "reasoning", "steps", "thinkMs", "tps", "lora", "stopped", "steered", "error", "jobId", "truncated", "model"]) if (m[k] !== undefined) snap[k] = m[k];
          m.alts = [...(m.alts || []), snap];
          m.n = Math.max(...m.alts.map((x) => x.n)) + 1;
        }
        for (const k of ["content", "reasoning", "steps", "thinkMs", "tps", "stopped", "steered", "error", "jobId", "truncated", "thinkingOpen", "model"]) delete m[k];
        Object.assign(m, { content: "", reasoning: "", streaming: true, lora: loraAvailable && chatProfile(chat).lora > 0 });
        return m;
      }
      return newAssistant(c);
    });
    void last;
  }

  function switchVersion(m, n, label) {
    const i = (m.alts || []).findIndex((x) => x.n === n);
    if (i < 0 || m.streaming) return;
    const keys = ["content", "reasoning", "steps", "thinkMs", "tps", "lora", "stopped", "steered", "error", "jobId", "truncated", "model"];
    const cur = { n: m.n || 1 };
    for (const k of keys) if (m[k] !== undefined) cur[k] = m[k];
    const next = m.alts[i];
    for (const k of keys) delete m[k];
    Object.assign(m, next);
    m.alts = [...m.alts.slice(0, i), cur, ...m.alts.slice(i + 1)];
    paintMsg(current, m, true);
    refocusSwitcher(els.messages.children[current.messages.indexOf(m)], label);
    const chat = current;
    mutateLocal(chat);
  }

  // ---------------------------------------------------------------- edited messages
  // Editing a user message keeps what it replaced. The message gets alts: [{n, text, files, at, edited,
  // tail}], one per earlier version, where tail is the messages that followed that version (which may
  // hold edited messages of their own). chat.messages is always the path on screen, so the server
  // reads it as before; switching versions swaps the version and its tail in and out.
  const USER_KEYS = ["text", "files", "images", "at", "edited"];
  function userVersion(m, tail) {
    const v = { n: m.n || 1 };
    for (const k of USER_KEYS) if (m[k] !== undefined) v[k] = m[k];
    v.tail = tail;
    return v;
  }
  const BUSY_TEXT = "Shiel is still writing a reply. Wait for it to finish, or stop it, then try again.";

  function switchUserVersion(m, n, label) {
    const chat = current;
    if (!chat) return;
    if (chatBusy(chat)) { toast(BUSY_TEXT); return; }
    if (els.messages.querySelector(".edit-box")) { toast("Send or cancel the message you're editing first."); return; }
    const i = chat.messages.indexOf(m), j = (m.alts || []).findIndex((x) => x.n === n);
    if (i < 0 || j < 0) return;
    const shown = userVersion(m, chat.messages.slice(i + 1));
    const next = m.alts[j];
    for (const k of USER_KEYS) delete m[k];
    for (const k of USER_KEYS) if (next[k] !== undefined) m[k] = next[k];
    m.n = next.n;
    m.alts = [...m.alts.slice(0, j), shown, ...m.alts.slice(j + 1)];
    chat.messages.splice(i + 1, chat.messages.length, ...(Array.isArray(next.tail) ? next.tail : []));
    renderFrom(i);
    refocusSwitcher(els.messages.children[i], label);
    followAll(chat); updateBusy();   // a reply in that version may still have been in progress
    mutateLocal(chat);
  }

  // Saves a change already made to the open chat (no re-apply on conflict: the server copy wins).
  async function mutateLocal(chat) {
    try {
      const r = await window.Api.putChat(chat);
      if (r.conflict) {
        adopt(r.conflict);
        if (chat === current) {
          renderThread(); followAll(chat); updateBusy();
          toast("This chat was just updated, so it now shows the latest copy. Try again if you need to.");
        }
      }
      upsertMeta(chat);
    } catch (e) { toast(e.message, { error: true }); }
  }

  function editMessage(wrap, m) {
    if (chatBusy(current)) { toast(BUSY_TEXT); return; }
    const chat = current;
    const ed = el("div", "edit-box");
    const ta = el("textarea");
    ta.value = m.text || ""; ta.setAttribute("aria-label", "Edit message"); ta.rows = 2;
    const row = el("div", "edit-actions");
    const cancel = el("button", "btn-quiet", "Cancel"); cancel.type = "button";
    const save = el("button", "btn-primary", "Send"); save.type = "button";
    row.append(el("span", "edit-hint", "Sends this as a new version. The earlier one and its replies are kept: switch back with the arrows under this message."), cancel, save);
    ed.append(ta, row);
    const bubble = wrap.querySelector(".bubble"), acts = wrap.querySelector(".user-actions");
    if (bubble) bubble.replaceWith(ed); else wrap.insertBefore(ed, acts);
    acts.hidden = true;
    const grow = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, innerHeight * 0.5) + "px"; };
    ta.addEventListener("input", grow); grow(); ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    cancel.onclick = () => renderThread();
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Escape") renderThread();
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && !coarse && S().display?.enterSends !== false) { e.preventDefault(); save.click(); }
    });
    save.onclick = () => {
      const text = ta.value.trim();
      if (!text && !m.files?.length) return;
      if (chatBusy(chat)) { toast(BUSY_TEXT); return; }   // a reply started meanwhile (another device)
      const id = m.id;
      reply(chat, (c) => {
        const i = c.messages.findIndex((x) => x.id === id);
        if (i < 0) { c.messages.push({ id: uid(), role: "user", text, files: m.files || [] }); return newAssistant(c); }
        // the version on screen and the replies after it are kept as an earlier version
        const old = c.messages[i];
        const alts = [...(hasVersions(old) ? old.alts : []), userVersion(old, c.messages.slice(i + 1))];
        const fresh = { ...old, text, edited: true, alts, n: Math.max(...alts.map((x) => x.n || 1)) + 1 };
        delete fresh.at;  // the server stamps the time it is sent again
        c.messages.splice(i, c.messages.length, fresh);
        return newAssistant(c);
      });
    };
  }

  function paintMsg(chat, m, full = false) {
    if (current !== chat) return;
    const idx = chat.messages.indexOf(m);
    const node = els.messages.children[idx];
    if (!node) return;
    if (full || !node._parts) fillAssistant(node, m, idx === chat.messages.length - 1);
    else updateAssistant(node, m, idx === chat.messages.length - 1);
    scrollToBottom();
  }

  // The broker's queue lines name its internals ("Loading qwen3-…"); say what is happening instead.
  function friendlySwapStatus(text) {
    const t = String(text || "").trim();
    if (/^waiting for image/i.test(t)) return "Waiting for the image to finish…";
    if (/^loading\b/i.test(t)) return "Getting the assistant ready…";
    if (/^waiting for\b/i.test(t)) return "Waiting for the assistant…";
    return t;
  }

  function apply(chat, m, ev) {
    // The model broker's queue line ("Waiting for another reply…", "Loading …"): before the first
    // token or between tool rounds; cleared by the next text, thought or step.
    if (!ev.done && typeof ev.status === "string" && ev.status) {
      m.swapStatus = friendlySwapStatus(ev.status);
      if (current === chat) paintTitle();
    }
    if (ev.r) {
      if (m.swapStatus) { delete m.swapStatus; if (current === chat) paintTitle(); }
      m.reasoning = (m.reasoning || "") + ev.r;
      if (!m.content) m.thinkingLive = true;
    }
    if (ev.c) {
      if (m.swapStatus) { delete m.swapStatus; if (current === chat) paintTitle(); }
      m.thinkingLive = false;
      m.content = (m.content || "") + ev.c;
    }
    if (ev.think_ms) { m.thinkMs = ev.think_ms; m.thinkingLive = false; }
    if (ev.tps) m.tps = ev.tps;
    if (ev.truncated) m.truncated = true;
    if (ev.tool) {
      if (m.swapStatus) { delete m.swapStatus; if (current === chat) paintTitle(); }
      (m.steps ||= []).push({ ...ev.tool, running: true });
      m.thinkingLive = false;
    }
    if (ev.tool_progress) {
      const st = (m.steps || []).find((x) => x.id === ev.tool_progress.id);
      if (st) Object.assign(st, ev.tool_progress);
    }
    if (ev.tool_done) {
      const st = (m.steps || []).find((x) => x.id === ev.tool_done.id);
      if (st) { Object.assign(st, ev.tool_done); delete st.running; }
      // The model changed the image settings: Image mode picks them up from here
      if (ev.tool_done.image_settings && window.Api?.setSettings) window.Api.setSettings({ image: ev.tool_done.image_settings });
      if (st && ["remove_lora", "add_lora"].includes(st.name) && ev.tool_done.ok) window.refreshImageLoras?.();
    }
    if (ev.done) {
      delete m.swapStatus;
      m.streaming = false; m.thinkingLive = false;
      if (ev.status === "cancelled") m.stopped = true;
      if (ev.status === "steered") m.steered = true;
      if (ev.status === "error") { m.error = ev.error || "The model stopped with an error."; m.errorDetail = ev.detail || ""; }
      if (ev.rev) chat.rev = ev.rev;
    }
  }

  const sleep = (ms, f) => new Promise((res) => { const t = setTimeout(res, ms); f.wake = () => { clearTimeout(t); res(); }; });

  function followAll(chat) { for (const m of chat.messages) if (m.role === "assistant" && m.streaming && m.jobId) follow(chat, m); }

  async function follow(chat, m) {
    if (followers.has(m) || !m.jobId) return;
    const f = { stopped: false, fetchCtl: null, wake: null };
    followers.set(m, f);
    m.seen = 0;
    // a reply resumed from the server: start from its events, not the stale stored text
    const resumed = !!(m.content || m.reasoning || m.steps?.length);
    let raf = 0, failures = 0;
    const schedule = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; paintMsg(chat, m); }); };
    if (resumed) { m.content = ""; m.reasoning = ""; m.steps = []; }

    while (m.streaming && !f.stopped) {
      f.fetchCtl = new AbortController();
      try {
        const r = await fetch(`/api/jobs/${m.jobId}/events?from=${m.seen || 0}`, { signal: f.fetchCtl.signal, cache: "no-store", redirect: "manual" });
        if (r.type === "opaqueredirect" || r.status === 401 || r.status === 403) {
          noteSignedOut();
          m.reconnecting = "You've been signed out. Sign in again to reconnect — the reply continues running on the server.";
          schedule();
          break;
        }
        if (r.status === 404) {
          apply(chat, m, { done: true, status: "error", error: "This reply was lost. Press Try again to write it again." });
          break;
        }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = "", id = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (failures || m.reconnecting) { failures = 0; m.reconnecting = null; schedule(); }
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).trimEnd();
            buf = buf.slice(i + 1);
            if (line.startsWith("id:")) id = parseInt(line.slice(3), 10);
            else if (line.startsWith("data:")) {
              let ev; try { ev = JSON.parse(line.slice(5)); } catch { continue; }
              apply(chat, m, ev);
              m.seen = (id ?? m.seen) + 1;
              schedule();
            }
          }
        }
        if (m.streaming) throw new Error("stream ended early");
      } catch (err) {
        if (f.stopped) break;
        if (err.name === "AbortError") continue;  // woken by reconnectAll(): retry now
        failures++;
        m.reconnecting = failures > 3
          ? "Lost contact with Shiel. Trying to reconnect; your reply is still being written."
          : "Reconnecting…";
        schedule();
        await sleep(Math.min(1000 * 2 ** (failures - 1), 15000), f);
      }
    }
    followers.delete(m);
    if (raf) cancelAnimationFrame(raf);
    if (!m.reconnecting?.startsWith("You've been signed out")) m.reconnecting = null;
    delete m.thinkingOpen; delete m.seen; delete m.swapStatus;
    chat.updated = Date.now();
    upsertMeta(chat); renderList();
    paintMsg(chat, m, true);
    if (current === chat) { updateBusy(); renderUserActions(); }
    if (m.error) refreshConfig();
    // the server names new chats right after the first reply
    if (chat.autoTitle && !m.error) setTimeout(() => refreshList(), 4000);
    if (!f.stopped) {
      if (m.stopped) {
        if (pendingSteers.has(chat.id)) {
          const s = pendingSteers.get(chat.id);
          pendingSteers.delete(chat.id);
          ensureQueue(chat).unshift(s);
          saveQueues();
        }
        if (queueOf(chat).length && S().defaults?.pauseQueueOnStop !== false) queuePaused.add(chat.id);
        if (current === chat) renderQueue();
      } else if (pendingSteers.has(chat.id)) {
        const steerItem = pendingSteers.get(chat.id);
        pendingSteers.delete(chat.id);
        if (current === chat) renderQueue();
        dispatchMessage(chat, steerItem, { silentConflict: true });
      } else if (queueOf(chat).length) {
        if (m.error && S().defaults?.pauseQueueOnStop !== false) {
          queuePaused.add(chat.id);
          if (current === chat) renderQueue();
        } else if (!queuePaused.has(chat.id)) {
          const q = queues.get(chat.id);
          const next = q.shift();
          if (!q.length) queues.delete(chat.id);
          saveQueues();
          if (current === chat) renderQueue();
          dispatchMessage(chat, next, { silentConflict: true });
        }
      }
    }
  }

  // edit buttons appear only when nothing is being written
  function renderUserActions() {
    if (!current) return;
    current.messages.forEach((m, i) => {
      if (m.role !== "user") return;
      const node = els.messages.children[i];
      const acts = node?.querySelector(".user-actions");
      if (acts && !acts.querySelector('[aria-label="Edit message"]')) acts.append(btn(icon.edit, "Edit message", () => editMessage(node, m), "Edit"));
    });
  }

  async function stop(m, { keepQueue = false } = {}) {
    if (!m) return;
    const chat = current?.messages.includes(m) ? current : null;
    if (!keepQueue && chat) {
      if (pendingSteers.has(chat.id)) {
        const s = pendingSteers.get(chat.id);
        pendingSteers.delete(chat.id);
        ensureQueue(chat).unshift(s);
        saveQueues();
      }
      if (queueOf(chat).length && S().defaults?.pauseQueueOnStop !== false) queuePaused.add(chat.id);
      renderQueue();
    }
    if (!m.jobId) { m.cancelRequested = true; return; }  // sent once the reply has an id
    const f = followers.get(m);
    if (keepQueue) {
      if (f) { f.stopped = true; f.fetchCtl?.abort(); f.wake?.(); }
      m.streaming = false; m.stopped = true;
      if (chat) paintMsg(chat, m, true);
      try { await fetch(`/api/jobs/${m.jobId}/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "manual" }); } catch {}
      return;
    }
    try {
      const r = await fetch(`/api/jobs/${m.jobId}/cancel`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", redirect: "manual" });
      if (r.ok) return;  // the follower receives the "cancelled" event and finishes
    } catch {}
    if (f) { f.stopped = true; f.fetchCtl?.abort(); f.wake?.(); }
    m.streaming = false; m.stopped = true;
    paintMsg(current, m, true); updateBusy();
  }

  // Phones suspend background tabs and drop their connections; reconnect at once on return.
  function reconnectAll() { for (const f of followers.values()) { f.fetchCtl?.abort(); f.wake?.(); } }
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { reconnectAll(); refreshList(); } });
  addEventListener("online", () => { reconnectAll(); refreshList(); });
  addEventListener("pageshow", (e) => { if (e.persisted) reconnectAll(); });

  // The on-screen keyboard, like a native app: the top bar and the page stay where they are, and the
  // message box rides up with the keyboard while the thread above it gives way.
  // Android already does this (interactive-widget=resizes-content in the viewport meta). iOS keeps the
  // layout the full screen height and slides the whole page up instead, so there the app sizes itself
  // to the part above the keyboard, in step with it, and keeps the page from being pushed.
  const vv = window.visualViewport;
  if (vv) {
    const root = document.documentElement;
    const shell = document.querySelector(".shell");
    const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const still = matchMedia("(prefers-reduced-motion: reduce)");
    const inComposer = (el) => !!el?.matches?.(".composer textarea, .composer input[type=text]");
    const isField = (el) => !!el?.matches?.("textarea, select, [contenteditable]:not([contenteditable=false]), input:not([type=checkbox], [type=radio], [type=button], [type=submit], [type=reset], [type=file], [type=range], [type=color])");
    const orient = () => (screen.orientation?.type ? (screen.orientation.type.startsWith("landscape") ? "L" : "P") : (innerWidth > innerHeight ? "L" : "P"));
    // The app's height with no keyboard up, per orientation. Not innerHeight: on iOS (a Home Screen web
    // app, and Safari tabs on some versions) innerHeight shrinks along with the keyboard, so measured
    // against it the keyboard seemed to vanish halfway up and the message box dropped back behind it.
    // Taken from the shell whenever nothing sizes it and no field is in use.
    const fullH = {};
    const full = () => fullH[orient()] || innerHeight;
    // how tall the keyboard was last time, per screen width, so the box can start rising with it
    const gapKey = () => "shiel.kbgap." + innerWidth + orient();
    let target = null;     // the height the app is heading to (null: the full screen)
    let typing = false;    // a text field has focus, so an on-screen keyboard may be up (iOS)
    let hold = 0;          // until then, keep a height set ahead of the keyboard: its first readings lag
    let closing = 0;       // and after the box lets go, don't follow the keyboard's last readings back up
    let frame = 0;
    const remember = () => {
      if (target != null || typing || performance.now() < closing) return;
      const h = Math.round(shell.getBoundingClientRect().height);
      if (h > 0) fullH[orient()] = h;
    };

    // the open view's thread keeps its bottom where it is while the app grows or shrinks
    // (and while the message box's padding eases, see .kb-open .composer)
    const thread = () => document.querySelector(".main > .view:not([hidden]) .thread");
    let anchor = null;   // { sc, fromBottom }
    function apply(h) {
      if (h == null) root.style.removeProperty("--app-h"); else root.style.setProperty("--app-h", h + "px");
      if (anchor) { const { sc, fromBottom } = anchor; sc.scrollTop = sc.scrollHeight - sc.clientHeight - fromBottom; }
    }
    // A cut that lands in one step lets iOS see the message box already above the keyboard, but it would pop. So
    // what is drawn glides: the box (and anything below the thread) starts where it was, shown glideX px low, and
    // settles into place while the thread's tail follows it, as when the height eased. Layout stays final all the
    // while; only a translate and a negative margin carry the picture.
    let glideX = 0, glideNodes = null, glideFrame = 0, glideTimer = 0;
    const paintGlide = (x, quiet) => {
      const g = glideNodes;
      if (!g) return;
      g.th.style.marginBottom = x > .5 ? -x + "px" : "";
      for (const e of g.below) e.style.translate = x > .5 ? "0 " + x + "px" : "";
      if (!quiet) g.th.scrollTop = g.th.scrollHeight - g.th.clientHeight - g.fromBottom;
    };
    function endGlide() {
      cancelAnimationFrame(glideFrame); clearTimeout(glideTimer);
      glideX = 0; paintGlide(0, true); glideNodes = null; shell.style.overflow = "";
    }
    function armGlide(x, fromBottom) {
      endGlide();
      const th = thread();
      if (!th || still.matches || x < 4) return;
      const below = [];
      for (let e = th.nextElementSibling; e; e = e.nextElementSibling) if (!e.hidden) below.push(e);
      if (!below.length) return;
      shell.style.overflow = "visible";   // the box starts below the cut app's edge: don't clip it there
      const g = glideNodes = { th, below, fromBottom, from: below[0].getBoundingClientRect().top + x, t0: 0, go: false };
      glideX = x; paintGlide(x);
      glideTimer = setTimeout(runGlide, 150);   // nobody started it: go anyway
      const sp = window.Anim?.spring?.({ visualDuration: .3 });
      const ms = sp ? sp.ms : 320;
      const prog = (o) => {   // progress 0..1 along the spring's samples, else an ease-out
        if (!sp) return 1 - Math.pow(1 - o, 3);
        const f = sp.frames; let i = 1;
        while (i < f.length - 1 && f[i][0] < o) i++;
        const [a, pa] = f[i - 1], [b, pb] = f[i];
        return pa + (pb - pa) * (b > a ? (o - a) / (b - a) : 1);
      };
      // every frame: low by what's left of the way from where the box was to where it now belongs (its
      // padding eases too), times what's left of the glide, which only begins once it is let go
      const step = (now) => {
        if (g.go) g.t0 ||= now;
        const o = g.go ? Math.min(1, (now - g.t0) / ms) : 0;
        glideX = Math.max(0, g.from - (below[0].getBoundingClientRect().top - glideX)) * (1 - prog(o));
        paintGlide(glideX);
        if (o < 1) glideFrame = requestAnimationFrame(step); else endGlide();
      };
      glideFrame = requestAnimationFrame(step);
    }
    // let the glide begin (at its first frame: the page is busy with the keyboard for a moment after focus)
    function runGlide() { clearTimeout(glideTimer); if (glideNodes) glideNodes.go = true; }
    function goTo(h, instant) {
      h = h == null ? null : Math.round(h);
      if (h === target) return;
      const to = h ?? full();
      target = h;
      if (h == null) endGlide();
      root.classList.toggle("kb-open", h != null);
      if (window.scrollY) window.scrollTo(0, 0);
      cancelAnimationFrame(frame);
      const sc = thread();
      if (!anchor || anchor.sc !== sc) anchor = sc ? { sc, fromBottom: Math.max(0, sc.scrollHeight - sc.scrollTop - sc.clientHeight) } : null;
      const from = shell.getBoundingClientRect().height;
      const done = () => { anchor = null; };
      if (still.matches || Math.abs(to - from) < 4 || document.hidden) { apply(h); done(); return; }
      // instant: the height lands now; the loop below only keeps the thread's bottom anchored while the padding settles
      if (instant) { apply(h); if (h != null && to < from) armGlide(from - to, anchor?.fromBottom ?? 0); }
      const t0 = performance.now(), dur = 300;
      const step = (now) => {
        const p = Math.max(0, Math.min(1, (now - t0) / dur)), e = 1 - Math.pow(1 - p, 3);   // eases out, like the keyboard
        apply(p < 1 && !instant ? from + (to - from) * e : h);
        if (now - t0 < dur + 80) frame = requestAnimationFrame(step);   // a few more frames: the padding settles too
        else done();
      };
      frame = requestAnimationFrame(step);
    }
    // iOS can also pan the visual viewport itself to reveal the field (window.scrollY stays 0, so the scroll
    // listener below never sees it). Can't be undone from script, so the app is moved down by the same
    // distance: it stays at the top of what's on screen. Only while typing, and not while pinch-zoomed.
    const pin = (on) => {
      const y = on && vv.scale < 1.02 ? Math.max(0, Math.round(vv.offsetTop)) : 0;
      const want = y ? y + "px" : "";
      if (shell.style.top !== want) shell.style.top = want;
    };
    const fitViewport = () => {
      if (window.scrollY) window.scrollTo(0, 0);
      if (isIOS) pin(typing);
      if (!isIOS) {   // Android resizes the page itself; this only covers browsers that don't
        if (innerHeight - vv.height > 80) goTo(vv.height); else goTo(null);
        return;
      }
      // iOS: no field in use, no keyboard. Letting go is focusout's job, so the readings of a keyboard
      // on its way down can't pull the box back up.
      if (!typing) { remember(); return; }
      const gap = full() - vv.height;
      if (gap > 80) { hold = 0; try { localStorage.setItem(gapKey(), String(Math.round(gap))); } catch {} goTo(vv.height); }
      else if (performance.now() > hold) goTo(null);   // a hardware keyboard (an iPad's): the full height
    };
    vv.addEventListener("resize", fitViewport);
    vv.addEventListener("scroll", fitViewport);

    if (isIOS) {
      remember();
      addEventListener("resize", fitViewport);   // turning the phone: learn that orientation's height
      // iOS may still scroll the page to the box as the keyboard comes up (the visual viewport doesn't
      // report that one): put it back at once, or the whole app jumps up and down
      addEventListener("scroll", () => { if (window.scrollY) window.scrollTo(0, 0); }, { passive: true });

      // iOS works out how far to scroll for the keyboard from the layout it has when the keyboard starts, a
      // moment after focus. A layout change made in the focus handler isn't drawn until a frame later (drawing
      // is held up right then), so iOS scrolls for the old layout and the whole app, top bar included, jumps
      // up and slides back down; hiding the box or easing the height didn't change that. So a tap on the box
      // cuts the app to the space above the keyboard first, and only then focuses the box (both inside the tap's
      // handler): it is already above the keyboard, nothing is scrolled to, and the top bar never moves.
      const savedGap = () => { try { return +localStorage.getItem(gapKey()) || 0; } catch { return 0; } };
      const cutToKeyboard = () => {
        // the keyboard's height as last seen; on the very first time a phone's usual share of the screen
        // (the real height corrects it as soon as iOS reports it); an iPad's can't be guessed, it may have none
        const gap = savedGap() || (/iPhone|iPod/.test(navigator.userAgent) ? Math.round(full() * 0.5) : 0);
        // no keyboard after all (a hardware one): fitViewport puts the full height back once the hold is over
        if (gap > 80) { hold = performance.now() + 900; goTo(full() - gap, true); setTimeout(fitViewport, 950); }
        return gap > 80;
      };
      const touchOnly = matchMedia("(hover: none)");
      document.addEventListener("mousedown", (e) => {
        // a tap on the box (sent for a finished tap, never for a scroll); a mouse or trackpad keeps its own focus
        if (typing || e.button || e.defaultPrevented || !touchOnly.matches || !inComposer(e.target)) return;
        if (!cutToKeyboard()) return;
        // All in this one task: iOS only opens the keyboard for focus() made inside the tap's own handler (a
        // timer or a frame later is refused), and it notes where the box is as it takes focus. So the cut is
        // made first, the glide's offset is lifted for the instant of focus() (nothing is drawn in between),
        // and put back right after.
        const t = e.target, x = glideX;
        e.preventDefault();
        paintGlide(0, true);
        t.focus({ preventScroll: true });
        if (glideNodes) { paintGlide(x); runGlide(); }
        if (document.activeElement !== t) { hold = 0; goTo(null); }
      }, true);
      document.addEventListener("focusin", (e) => {
        if (!isField(e.target)) return;
        typing = true; closing = 0;
        // focus that didn't come from a tap on the box (the app moved it there): the same cut, if not made yet
        if (inComposer(e.target) && target == null) cutToKeyboard();
      });
      document.addEventListener("focusout", (e) => {
        if (!isField(e.target)) return;
        // going down: follow the keyboard right away rather than when iOS reports it gone
        setTimeout(() => {
          if (isField(document.activeElement)) return;   // on to another field: the keyboard stays up
          typing = false; hold = 0; closing = performance.now() + 700; pin(false); goTo(null);
        }, 0);
      });
    }
  }
  addEventListener("focus", () => refreshList());

  // The side panel (panel-chat.js) follows which chat and profile are open and whether a reply is running.
  let lastChatState = "";
  function chatState() { return { id: current?.id || null, profile: chatProfile(current).id, busy: chatBusy(current) }; }
  function emitChatState() {
    const d = chatState(), key = `${d.id}|${d.profile}|${d.busy}|${current?.messages?.length || 0}`;
    if (key === lastChatState) return;
    lastChatState = key;
    window.dispatchEvent(new CustomEvent("shiel:chatstate", { detail: d }));
  }
  function updateBusy() {
    emitChatState();
    paintTitle();
    updateSend();
    renderQueue();
    paintStatus();
  }
  function updateSend() {
    const b = chatBusy(current);
    const draft = hasDraft();
    const uploading = pending.some((a) => a.state === "uploading");
    const action = midSessionMode();
    const showSplit = b && draft;
    if (els.stopReply) els.stopReply.hidden = !showSplit;
    els.send.classList.toggle("busy", b && !draft);
    if (b && !draft) {
      els.send.setAttribute("aria-label", "Stop");
      window.Tooltip?.set(els.send, "Stop");
    } else if (showSplit) {
      const tip = action === "interrupt" ? "Interrupt" : action === "steer" ? "Steer" : "Queue";
      const aria = action === "interrupt" ? "Interrupt and send" : action === "steer" ? "Steer reply" : "Queue message";
      els.send.setAttribute("aria-label", aria);
      window.Tooltip?.set(els.send, tip);
    } else {
      els.send.setAttribute("aria-label", "Send");
      window.Tooltip?.set(els.send, "Send");
    }
    els.send.disabled = b ? (draft && uploading) : (uploading || !draft);
  }

  // ================================================================ composer
  function autosize() {
    els.input.style.height = "auto";
    // hidden (Settings or Image open) it measures 0 and would stay collapsed; route() sizes it again on return
    if (!els.input.scrollHeight) return;
    // at most 40% of what's visible, less with a keyboard up (the thread keeps a useful share of a short screen)
    const vis = Math.min(innerHeight, window.visualViewport?.height ?? innerHeight);
    els.input.style.height = Math.min(els.input.scrollHeight, vis * (vis < 520 ? 0.28 : 0.4)) + "px";
  }
  window.visualViewport?.addEventListener("resize", () => { if (els.input.value) autosize(); });
  els.input.addEventListener("input", () => { autosize(); updateSend(); saveDraftSoon(); });
  els.input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (e.key === "Enter") {
      if (!e.shiftKey && !e.altKey && !mod && !coarse && S().display?.enterSends !== false) {
        e.preventDefault(); submit();
      } else if (mod && !e.shiftKey && !e.altKey) {
        e.preventDefault(); submit({ mode: chatBusy(current) ? "interrupt" : null });
      } else if (e.altKey && !e.shiftKey && !mod) {
        e.preventDefault(); submit({ mode: "queue" });
      } else if (e.altKey && e.shiftKey && !mod) {
        e.preventDefault(); submit({ mode: chatBusy(current) ? "steer" : null });
      }
    } else if (e.key === "ArrowUp" && !e.shiftKey && !e.altKey && !mod && S().defaults?.upArrowEditsQueue !== false) {
      if (!els.input.value && !pending.length && els.input.selectionStart === 0 && els.input.selectionEnd === 0) {
        const q = current ? queueOf(current) : [];
        if (q.length) { e.preventDefault(); editQueuedItem(current, q[q.length - 1].id); }
      }
    }
  });
  if (els.stopReply) els.stopReply.addEventListener("click", () => { if (chatBusy(current)) stop(lastMsg(current)); });
  els.form.addEventListener("submit", (e) => { e.preventDefault(); submit(); });

  const setDefault = (patch) => window.Api.setSettings({ defaults: { ...S().defaults, ...patch } });
  const effortMenu = createPillMenu(els.effortBtn, {
    heading: "Thinking",
    options: effortOptions(""),
    value: "high",
    onSelect: (v) => setDefault({ effort: v }),
  });
  const ANSWER_OPTIONS = [
    { value: "fast", label: "Fast", desc: "Quick answers, no thinking" },
    { value: "balanced", label: "Balanced", desc: "Thinks briefly first" },
    { value: "quality", label: "Quality", desc: "Thinks it through, slower" },
  ];
  const answerMenu = createPillMenu(els.modePill, {
    heading: "Answers",
    options: ANSWER_OPTIONS,
    value: "balanced",
    onSelect: (v) => setDefault({ mode: v }),
  });
  const profileMenu = createPillMenu(els.profilePill, {
    heading: "Profile",
    options: [],
    value: "normal",
    onSelect: (v) => setDefault({ profile: v }),
  });
  // One model row for every model menu (Chat's here, Code's through appShell.modelOptions): the server's name,
  // and its load state, or for a connected provider's model where it goes.
  function modelOption(m) {
    const desc = [m.remote ? `Sent to ${m.provider || "its provider"}` : (m.state || "unloaded"), m.vision ? "vision" : "", m.lora ? "lora" : "", m.pinned ? "pinned" : ""].filter(Boolean).join(" · ");
    return { value: m.id, label: m.name || m.id, desc };
  }
  const MODEL_SEARCH = 6;   // model menus with this many models or more get a search field
  const modelMenu = createPillMenu(els.modelPill, {
    heading: "Model",
    options: [],
    value: "",
    search: MODEL_SEARCH,
    onSelect: (v) => {
      if (current) current.model = v;
      setDefault({ model: v });
      paintControls();
    },
  });

  function paintControls() {
    emitChatState();
    paintTitle();
    const d = S().defaults || {};
    const effortFor = chosenModelId(current);
    const eopts = effortOptions(effortFor);
    const esig = eopts.map((o) => o.value + ":" + o.label).join("|");
    if (els.effortBtn.dataset.sig !== esig) { effortMenu.setOptions(eopts); els.effortBtn.dataset.sig = esig; }
    effortMenu.setValue(effectiveEffort(current));
    answerMenu.setValue(answerMode());
    const simple = controlsKind() === "simple";
    els.modePill.hidden = !simple || !defaultThinks;
    els.effortBtn.hidden = simple || !modelThinks(effortFor);
    els.web.setAttribute("aria-pressed", String(d.web !== false));
    paintModes();
    // profile: chosen for a new chat; an open chat shows its own, fixed
    const ps = profilesList();
    els.profilePill.hidden = ps.length < 2;
    const sig = ps.map((p) => `${p.id}:${p.name}:${p.lora > 0 && loraAvailable}`).join("|");
    if (els.profilePill.dataset.sig !== sig) {
      profileMenu.setOptions(ps.map((p) => ({
        value: p.id,
        label: p.name,
      })));
      els.profilePill.dataset.sig = sig;
    }
    const locked = !!current?.messages?.length;
    const prof = chatProfile(current);
    profileMenu.setValue(prof.id);
    profileMenu.setDisabled(locked);
    // model: hidden on single-model hosts and in simple controls; selectable for new or active chats
    els.modelPill.hidden = simple || modelsList.length < 2;
    if (!simple && modelsList.length >= 2) {
      const msig = modelsList.map((m) => `${m.id}:${m.name || m.id}:${m.state || ""}:${!!m.remote}:${m.provider || ""}:${!!m.vision}:${!!m.lora}:${!!m.pinned}`).join("|");
      if (els.modelPill.dataset.sig !== msig) {
        modelMenu.setOptions(modelsList.map(modelOption));
        els.modelPill.dataset.sig = msig;
      }
      const mid = chosenModelId(current);
      const active = modelById(mid);
      const mState = active?.state || "unloaded";
      modelMenu.setValue(mid);
      els.modelPill.dataset.state = mState;
      els.modelPill.classList.toggle("loaded", mState === "loaded");
      els.modelPill.classList.toggle("sleeping", mState === "sleeping");
      const topName = active?.name || mid || configModelName;
      if (topName) {
        els.model.textContent = topName;
        if (els.drawerModel) els.drawerModel.textContent = topName;
      }
    } else {
      els.model.textContent = configModelName;
      if (els.drawerModel) els.drawerModel.textContent = configModelName;
      delete els.modelPill.dataset.state;
      els.modelPill.classList.remove("loaded", "sleeping");
    }
    rowEnds();
  }
  // On phones a composer's pill row scrolls sideways and fades at the right while it continues;
  // .at-end lifts the fade. Chat's row and Code's (code.js builds the same .composer .tools).
  const rowSeen = new WeakSet();
  const rowWatch = window.ResizeObserver ? new ResizeObserver(() => rowEnds()) : null;
  function rowEnds() {
    for (const t of document.querySelectorAll(".composer .tools")) {
      if (rowWatch && !rowSeen.has(t)) { rowSeen.add(t); rowWatch.observe(t); for (const c of t.children) rowWatch.observe(c); }
      t.classList.toggle("scrolled", t.scrollLeft > 2);
      t.classList.toggle("at-end", t.scrollWidth - t.clientWidth - t.scrollLeft < 2);
    }
  }
  addEventListener("scroll", (e) => { if (e.target.matches?.(".composer .tools")) rowEnds(); }, true);
  addEventListener("modechange", () => requestAnimationFrame(rowEnds));
  document.fonts?.ready.then(rowEnds);
  els.web.addEventListener("click", () => setDefault({ web: S().defaults?.web === false }));

  // ---------------------------------------------------------------- everyday starts & writing actions
  // Ways to start, under a new chat's greeting. A tap fills the message box to finish; nothing is sent.
  const STARTERS = [
    ["Draft an email", "Help me write an email. Who it's to and what it needs to say: "],
    ["Explain a bill or letter", "Explain this in plain words, and tell me if I need to do anything about it:\n\n"],
    ["Plan this week's meals", "Plan dinners for this week. How many of us, what we like, and what to avoid: "],
    ["Help me decide", "Help me decide. Ask what matters to me before you suggest anything. The choice: "],
    ["Make a to-do list", "Turn this into a short to-do list, most urgent first:\n\n"],
    ["Explain something simply", "Explain this simply, as if I'm new to it: "],
  ];
  function fillComposer(text) {
    els.input.value = text;
    autosize(); updateSend(); paintWriteActs(); saveDraft();
    els.input.focus();
    els.input.setSelectionRange(text.length, text.length);
  }
  // A first-time user (no chats yet) gets three warm ones; everyone else keeps the everyday set.
  const FIRST_STARTERS = [
    ["Plan dinners for the week", "Plan dinners for this week. How many of us, what we like, and what to avoid: "],
    ["Explain something in simple words", "Explain this in simple words, as if I'm new to it: "],
    ["Help me write a birthday card", "Help me write a birthday card. Who it's for and something about them: "],
  ];
  // The everyday set opens with one that fits the hour, so the row changes through the day.
  const TIMED_STARTERS = {
    morning: ["Plan my day", "Help me plan my day. What I need to get done, and any fixed times: "],
    afternoon: ["Summarize something", "Summarize this in a few short points:\n\n"],
    evening: ["Plan tomorrow", "Help me plan tomorrow. What's on, and what matters most: "],
    night: ["Sort out my thoughts", "Help me sort out what's on my mind, then suggest one next step. Here it is: "],
  };
  const daySlot = (h = new Date().getHours()) => h >= 5 && h < 12 ? "morning" : h >= 12 && h < 18 ? "afternoon" : h >= 18 && h < 23 ? "evening" : "night";
  let startersFor = null;
  function paintStarters() {
    const first = listLoaded && !list.length, slot = daySlot();
    const key = first ? "first" : slot;
    if (startersFor === key) return;
    startersFor = key;
    els.starters.classList.toggle("first", first);
    els.starters.scrollLeft = 0;
    els.starters.replaceChildren(...(first ? FIRST_STARTERS : [TIMED_STARTERS[slot], ...STARTERS]).map(([label, text]) => {
      const b = el("button", "btn-quiet small", label);
      b.type = "button";
      b.addEventListener("click", () => fillComposer(text));
      return b;
    }));
  }
  paintStarters();
  window.GreetHome?.fadeRow(els.starters);

  // Phones: the chats touched last, under the starters (greeting-home.js; hidden on wider screens,
  // where the sidebar shows them). Same filter as the sidebar: not archived, in this profile.
  function paintRecent() {
    if (!els.greetRecent || !window.GreetHome) return;
    const mode = modeId(), separate = profilesList().length > 1;
    const items = list
      .filter((c) => !c.archived && c.id !== current?.id && (!separate || profileById(c.profile).id === mode))
      .sort((a, b) => b.updated - a.updated)
      .slice(0, 3)
      .map((c) => ({ id: c.id, title: c.title || "New chat", href: "#c=" + c.id, at: c.updated,
                     mark: window.Activity?.mark("chat:" + c.id), kind: "chat" }));
    window.GreetHome.recent(els.greetRecent, { items, allLabel: "All chats", onAll: () => openDrawer() });
  }

  // Writing actions over a pasted or long draft: the draft goes out wrapped in the instruction, and runs Fast.
  const WRITE_ACTS = [
    ["fix", "Fix spelling", "Fix the spelling and grammar in this text and change nothing else."],
    ["shorter", "Shorter", "Make this text shorter and clearer without changing what it says."],
    ["friendlier", "Friendlier", "Rewrite this text to sound warmer and friendlier."],
    ["formal", "More formal", "Rewrite this text to sound more formal and professional."],
  ];
  const WRITE_TAIL = " Keep it in the same language. Reply with only the new text.";
  const WRITE_MIN_PASTE = 40, WRITE_MIN_DRAFT = 280;
  let writeOffered = false, writeHidden = false;
  function paintWriteActs() {
    const t = els.input.value.trim();
    if (!t) writeOffered = writeHidden = false;
    else if (t.length >= WRITE_MIN_DRAFT) writeOffered = true;
    els.writeActs.hidden = !writeOffered || writeHidden || !t || t.startsWith("/");
  }
  for (const [key, label, instruction] of WRITE_ACTS) {
    const b = el("button", "pill", label);
    b.type = "button";
    b.addEventListener("click", () => {
      const text = els.input.value.trim();
      if (!text) return;
      els.input.value = `${instruction}${WRITE_TAIL}\n\n${text}`;
      submit({ quick: key });
    });
    els.writeActs.append(b);
  }
  const writeX = btn(icon.x, "Hide writing actions", () => { writeHidden = true; paintWriteActs(); els.input.focus(); }, "Hide");
  writeX.classList.add("icon-btn");
  els.writeActs.append(writeX);
  els.input.addEventListener("input", paintWriteActs);
  els.input.addEventListener("paste", (e) => {
    if ((e.clipboardData?.getData("text/plain") || "").trim().length >= WRITE_MIN_PASTE) writeOffered = true;
    setTimeout(paintWriteActs);
  });

  // The last reply's Rewrite menu: asks for a new version as a follow-up, Fast like the writing actions.
  const REPLY_ACTS = [
    ["shorter", "Shorter", "Make your last reply shorter."],
    ["friendlier", "Friendlier", "Rewrite your last reply to sound warmer and friendlier."],
    ["formal", "More formal", "Rewrite your last reply to sound more formal and professional."],
  ];
  function rewriteReplyButton() {
    const b = el("button", "act-label");
    b.type = "button";
    b.innerHTML = icon.edit;
    b.append(el("span", null, "Rewrite"));
    b.setAttribute("aria-haspopup", "listbox");
    b.setAttribute("aria-expanded", "false");
    createPillMenu(b, {
      heading: "Rewrite reply",
      options: REPLY_ACTS.map(([value, label]) => ({ value, label })),
      onSelect: (key) => {
        const chat = current, act = REPLY_ACTS.find((x) => x[0] === key);
        if (!chat || !act || chatBusy(chat)) return;
        dispatchMessage(chat, { id: uid(), text: act[2] + " Reply with only the new text.", files: [], quick: key });
      },
    });
    return b;
  }

  // ---------------------------------------------------------------- attachments
  els.file.addEventListener("change", () => { addFiles([...els.file.files]); els.file.value = ""; });
  els.input.addEventListener("paste", (e) => {
    const files = [...(e.clipboardData?.files || [])];
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  });
  let dragDepth = 0;
  addEventListener("dragenter", (e) => { if (mode === "chat" && e.dataTransfer?.types?.includes("Files")) { dragDepth++; els.drop.hidden = false; } });
  addEventListener("dragleave", () => { if (--dragDepth <= 0) { dragDepth = 0; els.drop.hidden = true; } });
  addEventListener("dragover", (e) => { if (mode === "chat" && e.dataTransfer?.types?.includes("Files")) e.preventDefault(); });
  addEventListener("drop", (e) => {
    dragDepth = 0; els.drop.hidden = true;
    if (mode !== "chat" || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    addFiles([...e.dataTransfer.files]);
  });

  function kindOf(f) {
    if (f.type.startsWith("image/") || /\.(heic|heif|avif|webp|png|jpe?g|gif)$/i.test(f.name)) return "image";
    if (f.type.startsWith("video/") || /\.(mov|mp4|m4v|webm)$/i.test(f.name)) return "video";
    if (f.type.startsWith("audio/")) return "audio";
    return "document";
  }

  function addFiles(files) {
    for (const f of files) {
      const kind = kindOf(f);
      const a = { key: uid(), kind, name: f.name || (kind === "image" ? "Pasted image.jpg" : "file"), state: "uploading" };
      if (kind === "audio") { a.kind = "document"; a.state = "error"; a.error = "Audio isn't supported yet"; }
      pending.push(a);
      if (a.state === "uploading") process(a, f);
    }
    renderAttachments(); updateSend();
  }

  async function process(a, file) {
    // still in this composer (not removed, not left behind in another chat's): show it, and save it with the draft
    const done = (patch) => { Object.assign(a, patch); if (pending.includes(a)) { renderAttachments(); updateSend(); saveDraft(); } };
    try {
      if (a.kind === "image") {
        let blob = null;
        try { blob = await downscale(file, 1536); } catch {}
        if (blob) { a.preview = URL.createObjectURL(blob); renderAttachments(); }
        const info = await window.Api.upload(blob || file, a.name);
        if (!pending.includes(a)) return;
        done({ state: "ready", file: info });
      } else if (a.kind === "video") {
        a.progress = "Reading video…"; renderAttachments();
        const { frames, duration } = await sampleFrames(file);
        a.duration = duration;
        a.preview = URL.createObjectURL(frames[0].blob); renderAttachments();
        const out = [];
        for (const [i, fr] of frames.entries()) {
          if (!pending.includes(a)) return;
          a.progress = `Uploading frame ${i + 1} of ${frames.length}`; renderAttachments();
          const info = await window.Api.upload(fr.blob, `${a.name} @${fr.t.toFixed(1)}s.jpg`, { "X-Video-Frame": String(fr.t) });
          out.push({ id: info.id, t: fr.t });
        }
        done({ state: "ready", frames: out });
      } else {
        const info = await window.Api.upload(file, a.name);
        done({ state: "ready", file: info });
      }
    } catch (e) {
      done({ state: "error", error: e.message || "Couldn't upload this file" });
    }
  }

  async function downscale(file, max) {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement("canvas");
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("encode failed"))), "image/jpeg", 0.86));
  }

  // The model can't take video, so it gets still frames spread over the clip.
  async function sampleFrames(file) {
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.muted = true; v.playsInline = true; v.preload = "auto"; v.src = url;
    const wait = (ev, ms = 15000) => new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error("This video couldn't be read in the browser")), ms);
      v.addEventListener(ev, () => { clearTimeout(t); res(); }, { once: true });
      v.addEventListener("error", () => { clearTimeout(t); rej(new Error("This video format can't be read in the browser")); }, { once: true });
    });
    try {
      await wait("loadeddata");
      const duration = v.duration;
      if (!isFinite(duration) || duration <= 0) throw new Error("This video has no length");
      // about one frame per second for short clips, one per ~8 s for long ones, 8 at most
      const n = Math.min(8, Math.max(Math.min(4, Math.ceil(duration)), Math.ceil(duration / 8)));
      const times = n === 1 ? [Math.min(0.5, duration / 2)] : Array.from({ length: n }, (_, i) => +(duration * (i + 0.5) / n).toFixed(2));
      const side = 896, k = Math.min(1, side / Math.max(v.videoWidth, v.videoHeight));
      const c = document.createElement("canvas");
      c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
      const ctx = c.getContext("2d");
      const frames = [];
      for (const t of times) {
        v.currentTime = t;
        await wait("seeked");
        ctx.drawImage(v, 0, 0, c.width, c.height);
        const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.82));
        if (blob) frames.push({ blob, t });
      }
      if (!frames.length) throw new Error("No frames could be read from this video");
      return { frames, duration };
    } finally { URL.revokeObjectURL(url); }
  }

  function renderAttachments() {
    els.attachments.hidden = !pending.length;
    els.attachments.replaceChildren(...pending.map((a) => window.Media.attachmentChip(a, () => {
      if (a.preview) URL.revokeObjectURL(a.preview);
      pending = pending.filter((x) => x !== a);
      renderAttachments(); updateSend(); saveDraft();
    })));
  }

  // ================================================================ drawer
  // On a phone the drawer slides in over a page that is pushed aside, with the scrim fading in step. One number,
  // progress 0 (closed) .. 1 (open), places all four layers (the drawer, the strip, the page, the scrim). While a
  // finger drags, JS writes it every frame (drawerPaint, inline `translate` / `opacity`). Everything else (a tap,
  // Escape, a release, a reversal mid-way) hands the layers to native Web Animations on those same properties.
  // Each layer gets the spring (Anim.spring: critically damped, sampled into frames) as plain keyframes, one per
  // sample with easing "linear" and no effect easing. A CSS linear(...) easing with points would keep WebKit
  // (iPhone Home Screen app) from running the animation on the compositor; plain keyframes let it, so the move
  // stays smooth while a streamed reply keeps the main thread busy. A new move starts from the current computed
  // position (no jump); a finger on a moving drawer reads that position, cancels the animations and goes on
  // dragging. The `.open` class and `scrim.hidden` change at once (the logical state); the inline values only
  // exist while it moves, then the class styles in app.css hold the rest position (also `translate`).
  const drawerNarrow = matchMedia("(max-width: 860px)");
  const drawerPage = [$(".topbar"), $(".main"), els.scrim];
  let drawerShown = null;   // while a finger drags (or just after): the progress; null otherwise
  let drawerAnims = null;   // the running native animations
  const drawerWidth = () => els.drawer.getBoundingClientRect().width || 1;
  function drawerPaint(shown, w) {
    drawerShown = shown;
    els.drawer.style.translate = `${(shown - 1) * w}px 0`;
    for (const el of drawerPage) el.style.translate = `${shown * w}px 0`;
    els.scrim.style.opacity = shown;
  }
  // The progress right now (null at rest), read from where the page layer is drawn.
  function drawerNow() {
    if (!drawerAnims) return drawerShown;
    const t = getComputedStyle($(".main")).translate;
    const x = !t || t === "none" ? 0 : parseFloat(t) || 0;
    return Math.min(1, Math.max(0, x / drawerWidth()));
  }
  function drawerStopAnims() {
    const list = drawerAnims;
    drawerAnims = null;
    if (list) for (const a of list) { try { a.cancel(); } catch (e) { /* gone */ } }
  }
  function drawerRest() {
    drawerStopAnims(); drawerShown = null;
    els.drawer.style.translate = "";
    for (const el of drawerPage) el.style.translate = "";
    els.scrim.style.opacity = ""; els.scrim.style.pointerEvents = "";
  }
  // The spring from 0 to 1 as { ms, frames } (Anim.spring, cached there). The duration follows the distance left
  // and the speed of the release (progress per second towards the target), so a short hop is quick and a flick
  // carries on.
  function drawerSpring(distance, speed, open) {
    const full = open ? .34 : .28;
    let vd = Math.min(full, Math.max(.16, full * Math.sqrt(Math.max(distance, .05))));
    if (speed > 0) vd = Math.min(vd, Math.max(.16, 1.6 * distance / speed));
    vd = Math.round(vd * 100) / 100;
    return Anim.spring({ visualDuration: vd, bounce: 0 });
  }
  // velocity: progress per second (positive towards open)
  function drawerGo(open, { from = null, velocity = 0 } = {}) {
    const wasOpen = els.drawer.classList.contains("open");
    els.drawer.classList.toggle("open", open);
    els.scrim.hidden = !open;
    const start = from ?? drawerNow() ?? (wasOpen ? 1 : 0);
    const moves = drawerNarrow.matches && getComputedStyle(els.drawer).display !== "none" && typeof Anim?.spring === "function" && els.drawer.animate && !Anim.reduced();
    if (!moves || (from == null && drawerShown == null && !drawerAnims && wasOpen === open)) { drawerRest(); return; }
    drawerStopAnims();
    const w = drawerWidth(), to = open ? 1 : 0;
    drawerPaint(start, w);
    drawerShown = null;
    els.scrim.style.pointerEvents = open ? "" : "none";   // a closing drawer's scrim takes no taps
    const t = drawerSpring(Math.abs(to - start), Math.max(0, velocity * (open ? 1 : -1)), open);
    const opts = { duration: t.ms, fill: "both" };
    // one keyframe per spring sample: the value at progress p (clamped to 0..1) between start and to
    const keys = (fn) => t.frames.map(([offset, p]) => {
      const s = start + (to - start) * Math.min(1, Math.max(0, p));
      return { offset, ...fn(s), easing: "linear" };
    });
    const list = [els.drawer.animate(keys((s) => ({ translate: `${(s - 1) * w}px 0` })), opts)];
    for (const el of drawerPage) list.push(el.animate(keys((s) => ({ translate: `${s * w}px 0` })), opts));
    list.push(els.scrim.animate(keys((s) => ({ opacity: s })), opts));
    drawerAnims = list;
    list[0].onfinish = () => { if (drawerAnims === list) drawerRest(); };
  }
  function openDrawer() {
    const was = els.drawer.classList.contains("open");
    drawerGo(true);
    // the open chat (or session) in sight, not under the foot of a long list
    if (!was) els.drawer.querySelector(".chat-item.active")?.scrollIntoView({ block: "nearest" });
  }
  function closeDrawer() { drawerGo(false); }
  $("#openDrawer").onclick = openDrawer;
  $("#closeDrawer").onclick = closeDrawer;
  els.scrim.onclick = closeDrawer;

  // Swipe right on the main view to reveal the sidebar, or left on the sidebar or dimmed page
  // to close it. Leave browser edge navigation and gestures on interactive controls alone.
  (function sidebarSwipe() {
    const narrow = matchMedia("(max-width: 860px)");
    const EDGE = 28;
    const HOLD_MS = 350;   // a press held this long before it moves is a text selection, not a swipe
    let g = null;   // the gesture in progress
    let dragFrame = 0;
    const usable = () => narrow.matches && getComputedStyle(els.drawer).display !== "none"
      && !document.querySelector("dialog[open], .img-lightbox:not([hidden])");
    // a sideways drag that something under the finger takes for itself: a row that scrolls sideways,
    // or anything that handles its own drags (touch-action without pan-x: sliders, drag handles, frames)
    const ownsSideways = (el) => {
      for (let n = el, main = $(".main"); n && n !== main; n = n.parentElement) {
        const cs = getComputedStyle(n);
        if (/^(auto|scroll)$/.test(cs.overflowX) && n.scrollWidth > n.clientWidth + 1) return true;
        const ta = cs.touchAction;
        if (ta && ta !== "auto" && ta !== "manipulation" && !ta.includes("pan-x") && !ta.includes("pan-right")) return true;
      }
      return false;
    };
    addEventListener("touchstart", (e) => {
      g = null;
      if (e.touches.length !== 1 || !usable()) return;
      const t = e.touches[0], open = els.drawer.classList.contains("open");
      // a finger on a drawer that is still moving catches it where it is
      const moving = drawerNow();
      if (moving != null) {
        drawerStopAnims();
        const w = drawerWidth();
        drawerPaint(moving, w);
        g = { x0: t.clientX, y0: t.clientY, open: moving > .5, base: moving, grab: true, dx: 0, t0: e.timeStamp, live: false, w };
        return;
      }
      if (!open && (!$(".main").contains(e.target)
          || e.target.closest("button, a, input, textarea, select, [contenteditable], [role=slider], .scroll-x, pre, table, .lay-frame")
          || ownsSideways(e.target)
          || (!window.nav?.standalone && t.clientX <= EDGE))) return;
      if (open && !els.drawer.contains(e.target) && e.target !== els.scrim) return;
      g = { x0: t.clientX, y0: t.clientY, open, dx: 0, t0: e.timeStamp, live: false };
    }, { passive: true });
    addEventListener("touchmove", (e) => {
      if (!g) return;
      const t = e.touches[0], dx = t.clientX - g.x0, dy = t.clientY - g.y0;
      if (!g.live) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        // held before it moved: the user is selecting text (long press, then drag), so leave the touch alone
        if (!g.grab && e.timeStamp - g.t0 > HOLD_MS) { g = null; return; }
        // vertical first, or the wrong way: it's a scroll, not ours
        if (Math.abs(dy) > Math.abs(dx) || (!g.grab && (g.open ? dx > 0 : dx < 0))) { if (g.grab) drawerGo(els.drawer.classList.contains("open")); g = null; return; }
        g.live = true; g.w = drawerWidth();
        els.scrim.hidden = false;
      }
      e.preventDefault();
      g.dx = dx;
      const base = g.base ?? (g.open ? 1 : 0);
      const shown = Math.min(1, Math.max(0, base + dx / g.w));
      g.shown = shown;
      if (!dragFrame) dragFrame = requestAnimationFrame(() => {
        dragFrame = 0;
        if (g?.live) drawerPaint(g.shown, g.w);
      });
    }, { passive: false });
    const end = (e) => {
      if (!g) return;
      const gg = g; g = null;
      cancelAnimationFrame(dragFrame); dragFrame = 0;
      if (!gg.live) { if (gg.grab) drawerGo(els.drawer.classList.contains("open")); return; }   // a tap on a caught drawer: let it go on
      const v = gg.dx / Math.max(1, e.timeStamp - gg.t0);   // px per ms
      const open = e.type === "touchcancel" ? gg.open
        : gg.open ? !(v < -0.4 || gg.shown < 0.6) : (v > 0.4 || gg.shown > 0.4);
      drawerGo(open, { from: gg.shown ?? gg.base ?? (gg.open ? 1 : 0), velocity: v * 1000 / gg.w });
      // put the keyboard away only once the sidebar has settled: dropping it mid-drag resizes the
      // whole app (see fitViewport) under the finger
      if (open && document.activeElement?.matches?.("input, textarea, [contenteditable]"))
        setTimeout(() => { if (els.drawer.classList.contains("open")) document.activeElement?.blur?.(); }, 240);
    };
    addEventListener("touchend", end);
    addEventListener("touchcancel", end);
  })();
  $("#newChatTop").onclick = () => { if (mode === "code" && window.CodeView) { window.CodeView.newSession(); return; } setMode("chat"); newChat(); };
  $("#newChatSide").onclick = () => { if (location.hash.startsWith("#image") || location.hash.startsWith("#settings")) nav(""); newChat(); };
  els.search.addEventListener("input", renderList);
  msgSearch = window.MsgSearch?.create({ scope: "chat", input: els.search, onChange: renderList });
  addEventListener("keydown", (e) => {
    const K = window.ShielKeys;
    if (e.key === "Escape") {
      if (K?.shouldIgnore(e)) return;   // the terminal's Esc is the shell's; an open dialog owns its own
      const hadDrawer = els.drawer.classList.contains("open");
      closeDrawer();
      if (!e.defaultPrevented && !hadDrawer && !document.querySelector("dialog[open], .ctx-menu, .pop:not([hidden]), .edit-box")) {
        // (Code keeps a hidden .slash-menu.pop in the page)
        // Esc stops the reply that is running in the open mode (Code: window.CodeView, code.js)
        if (mode === "chat" && chatBusy(current)) { e.preventDefault(); stop(lastMsg(current)); }
        else if (mode === "code" && window.CodeView?.isBusy?.()) { e.preventDefault(); window.CodeView.stop(); }
      }
      return;
    }
    if (K ? (!K.shouldIgnore(e) && K.chord(e, "o", { shift: true })) : ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "o")) {
      e.preventDefault();
      window.ShielActions?.newPrimary?.();
    }
  });

  // ================================================================ start
  window.ChatApp = {
    async deleteAll() {
      await window.Api.deleteAllChats();
      list = []; docs.clear(); saveCache();
      wipeDrafts();
      newChat();
    },
    wipeDrafts,   // signing out (settings.js): this device keeps no one's drafts
    refresh: refreshList,
    chats: () => list.map((c) => ({ ...c })),   // read-only copy of the sidebar list, for the command palette (palette.js)
  };

  async function start() {
    loadQueues();
    loadDrafts();
    applyDisplay();
    paintControls();
    // instant first paint from the local copy
    const cache = window.Api.readCache();
    list = Array.isArray(cache.list) ? cache.list : [];
    for (const [id, d] of Object.entries(cache.docs || {})) docs.set(id, d);
    renderList();
    route();
    if (!draftSlot) loadDraft(current?.id || "new");   // route() opened no chat: the new-chat composer's draft
    if (!current) renderThread();
    else updateGreeting();
    updateBusy(); autosize();

    window.Api.onSettings(() => { applyDisplay(); paintControls(); renderList(); updateGreeting(); updateSend(); });
    window.Activity?.on(() => { if (!els.chatList.querySelector(".rename")) renderList(); });   // not mid-rename
    // every minute while the model answers; every 3 s until it does, so "Starting…" clears as soon as it is up
    const pollConfig = async () => { await refreshConfig(); setTimeout(pollConfig, modelOnline === true ? 60000 : 3000); };
    pollConfig();
    try { await window.Api.loadSettings(); followMode(current); }
    catch (e) { if (e.signedOut) noteSignedOut(); }

    // chats that only existed in this browser move to the account, once
    try {
      const n = await window.Api.importLocalChats();
      if (n) toast(`Moved ${n} chat${n === 1 ? "" : "s"} from this browser to your account.`);
    } catch (e) { console.warn("import", e); }

    await refreshList();
    if (current?.id && current.rev !== undefined && !current._loaded) openChat(current.id);
    else if (current) followAll(current);
    setInterval(() => { if (document.visibilityState === "visible") refreshList(); }, 60000);
  }
  start();
})();
