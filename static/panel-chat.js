// Side panel, Chat mode: "Overview". What the open chat is carrying into its next reply: how full the
// model's window is, token usage, the settings, memories, documents and skills it loaded.
// Read-only. Data: GET /api/chat-context (see the contract in the worker brief); it is refetched
// when the open chat, its profile or its running state changes (app.js's "shiel:chatstate" event
// {id, profile, busy}), so a finished reply refreshes the numbers. Its "Privacy" section (rows from privacy.js)
// sits after the context window and repaints on the "shiel:privacy" event.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const C = window.PanelCommon;
  const { el, isNum, fmtN, full, fmtChars, clampPct, fmtPct, cap, section, row, num, chip, empty, meter, collapsible } = C;
  const EFFORT = { none: "Off", off: "Off", low: "Low", medium: "Medium", high: "High", xhigh: "Max", max: "Max" };

  // ---------------------------------------------------------------- state
  const S = {
    body: null, active: false,
    chat: { id: null, profile: null, busy: false },
    data: null, error: null, loaded: false,
    seq: 0, ctrl: null, timer: 0,
    allMem: false,
  };

  // ---------------------------------------------------------------- sections
  // the plain meter, used until the server sends a breakdown
  function contextMeter(d) {
    const u = d.usage || {};
    const last = isNum(u.last_prompt) ? u.last_prompt : null;
    const win = isNum(u.context_window) && u.context_window > 0 ? u.context_window : null;
    if (last == null || last <= 0) {
      return section("Context window", null,
        win ? empty(`Nothing sent yet. This chat can use up to ${fmtN(win)} tokens.`) : empty("Nothing sent yet in this chat."));
    }
    if (!win) {
      const r = el("div", "sp-rows");
      r.append(row("Last prompt", num(last, `${fmtN(last)} tokens`)));
      return section("Context window", null, r);
    }
    const pct = clampPct(isNum(u.context_pct) ? u.context_pct : (last / win) * 100);
    const line = el("div", "pc-meter-line");
    const left = el("span", "pc-num", `${fmtN(last)} of ${fmtN(win)}`);
    left.title = `${full(last)} of ${full(win)} tokens`;
    line.append(left, el("span", "pc-num pc-pct" + (pct > 80 ? " pc-sig" : ""), fmtPct(pct)));
    const note = pct > 80 ? el("p", "pc-note pc-sig", "Close to full. Earlier messages will be summarized to make room.") : null;
    return section("Context window", null, line, meter(pct, "Context window used"), note);
  }
  function contextWindow(d) {
    const diagram = C.contextDiagram(d.breakdown, d.usage?.context_window);
    const sec = diagram ? section("Context window", null, diagram) : contextMeter(d);
    if (d.chat) sec.append(...compacting(d));
    return sec;
  }
  // when this chat's earlier messages were (or will be) folded into a summary, and a way to do it now:
  // the button puts "/compact " in the message box, where a few words after it say what to keep
  function compacting(d) {
    const c = d.compact, out = [];
    const t = c && isNum(c.at) ? new Date(c.at).toLocaleString(UI_LANG, { dateStyle: "medium", timeStyle: "short" }) : "";
    if (c) out.push(el("p", "pc-note", `Earlier messages ${c.auto ? "were summarized automatically" : "summarized"}${t ? ` on ${t}` : ""}`
      + (isNum(c.before) && isNum(c.after) ? ` (${fmtN(c.before)} → ${fmtN(c.after)} tokens).` : ".")));
    else if (isNum(d.auto_compact_at)) out.push(el("p", "pc-note", `Earlier messages are summarized automatically past ${fmtN(d.auto_compact_at)} tokens.`));
    const b = el("button", "sp-more", "Compact now");
    b.type = "button";
    b.disabled = !!S.chat.busy;
    b.onclick = () => {
      const input = document.getElementById("input");
      if (!input) return;
      if (!input.value.trim()) { input.value = "/compact "; input.dispatchEvent(new Event("input", { bubbles: true })); }
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    };
    out.push(b);
    return out;
  }

  function tokenUsage(d) {
    const u = d.usage;
    if (!u || !(isNum(u.calls) && u.calls > 0) && !isNum(u.prompt) && !isNum(u.completion)) {
      return section("Token usage", null, empty(d.chat ? "No replies in this chat yet." : "Send a message to see usage."));
    }
    return section("Token usage", null, C.stackBar(u), C.usageRows(u, "Model calls"));
  }

  function settingsLoaded(d) {
    const p = d.profile, s = d.settings || {};
    const rows = el("div", "sp-rows");
    if (p) {
      rows.append(row("Profile", p.name || p.id || "–", { chip: p.unfiltered ? chip("Unfiltered", "signal") : null }));
      const len = (label, n, has) => row(label, n > 0 || has ? fmtChars(n) : "None", { muted: !(n > 0 || has) });
      rows.append(len("Instructions", p.instructions_chars, p.has_instructions),
        len("About you", p.about_chars), len("Notes", p.notes_chars));
    }
    if (s.model) rows.append(row("Model", s.model));
    if (s.mode) rows.append(row("Answers", cap(String(s.mode))));
    if (s.thinking != null) rows.append(row("Thinking", EFFORT[String(s.thinking).toLowerCase()] || cap(String(s.thinking))));
    if (s.web != null) rows.append(row("Web search", s.web ? "On" : "Off", { muted: !s.web }));
    if (s.memory != null) {
      rows.append(row("Memory", s.memory ? "On" : "Off", { muted: !s.memory }));
      if (s.memory && s.review) rows.append(row("Remembering", "Asks first"));
    }
    if (!rows.childNodes.length) return section("Settings loaded", null, empty("Nothing to show yet."));
    return section("Settings loaded", null, rows);
  }

  function memories(d) {
    const m = d.memories;
    const sec = (count, ...kids) => collapsible("memories", "Memories", count, kids, { open: false });
    if (!m || m.enabled === false) return sec(null, empty("Memory is off, so nothing is remembered between chats."));
    const items = Array.isArray(m.items) ? m.items.filter((x) => x && x.text) : [];
    const count = isNum(m.count) ? m.count : items.length;
    const kids = [];
    if (m.stale) {
      const c = chip("Updated since this chat started", "signal");
      c.title = (isNum(m.frozen_at) ? `This chat has the memories as of ${new Date(m.frozen_at).toLocaleString()}. ` : "")
        + "Memories changed since; use them now in this chat to pick up the new ones.";
      const w = el("div", "pc-chips"); w.append(c); w.style.marginBottom = "var(--s2)";
      kids.push(w);
    }
    if (!count || !items.length) {
      kids.push(empty(count ? `${count} remembered, none shown.` : "Nothing remembered yet."));
      return sec(count || null, ...kids);
    }
    const LIMIT = 4;
    const open = S.allMem;
    const list = el("ul", "sp-list" + (open ? " pc-open" : ""));
    for (const it of (open ? items : items.slice(0, LIMIT))) {
      const li = el("li", "sp-item");
      const body = el("span", "pc-item-body");
      const t = el("span", "pc-t pc-clamp", it.text);
      t.title = it.text;
      body.append(t);
      li.append(body);
      list.append(li);
    }
    kids.push(list);
    if (items.length > LIMIT) {
      const more = el("button", "sp-more", open ? "Show fewer" : `Show all ${count}`);
      more.type = "button";
      more.setAttribute("aria-expanded", String(open));
      more.onclick = () => { S.allMem = !S.allMem; paint(); };
      kids.push(more);
    }
    if (isNum(m.chars) && m.chars > 0) kids.push(el("p", "pc-note", `${fmtChars(m.chars)} added to every reply`));
    return sec(count, ...kids);
  }

  function knowledge(d) {
    const docs = Array.isArray(d.knowledge) ? d.knowledge.filter(Boolean) : [];
    const sec = (count, ...kids) => collapsible("knowledge", "Knowledge", count, kids, { open: false });
    if (!docs.length) return sec(null, empty("No documents loaded."));
    const kids = [];
    for (const [src, label] of [["profile", "Profile"], ["chat", "This chat"]]) {
      const group = docs.filter((x) => (x.source === "chat" ? "chat" : "profile") === src);
      if (!group.length) continue;
      if (docs.some((x) => (x.source === "chat" ? "chat" : "profile") !== src)) kids.push(el("div", "pc-sub", label));
      const list = el("ul", "sp-list");
      for (const k of group) {
        const li = el("li", "sp-item");
        const body = el("span", "pc-item-body");
        const t = el("span", "pc-t", k.name || "Untitled");
        t.title = k.name || "";
        const meta = el("span", "pc-m");
        const partly = k.truncated && isNum(k.shown_chars) && isNum(k.chars) && k.shown_chars < k.chars;
        meta.append(el("span", "pc-num", partly ? `${fmtN(k.shown_chars)} of ${fmtChars(k.chars)}` : fmtChars(k.chars)));
        if (k.truncated) { const c = chip("Partly shown", "signal"); c.title = "Only the start of this document fits in the context window."; meta.append(c); }
        body.append(t, meta);
        li.append(body);
        list.append(li);
      }
      kids.push(list);
    }
    return sec(docs.length, ...kids);
  }

  const KIND = { skill: "Skills", app: "Apps", connector: "Apps", tool: "Tools", mcp: "Apps" };
  function skills(d) {
    const sk = Array.isArray(d.skills) ? d.skills.filter((x) => x && x.name) : [];
    if (!sk.length) return section("Skills & apps", null, empty("None loaded."));
    const groups = new Map();
    for (const x of sk) {
      const g = KIND[String(x.kind || "").toLowerCase()] || (x.kind ? cap(String(x.kind)) : "Skills");
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(x);
    }
    const kids = [];
    for (const [g, xs] of groups) {
      if (groups.size > 1) kids.push(el("div", "pc-sub", g));
      const w = el("div", "pc-chips");
      for (const x of xs) { const c = chip(x.name); if (x.kind) c.title = cap(String(x.kind)); w.append(c); }
      kids.push(w);
    }
    return section("Skills & apps", sk.length, ...kids);
  }

  // ---------------------------------------------------------------- up next (routines.js)
  // Reminders due in the next 24 hours, then the open to-dos with checkboxes and an Add field. Not about this
  // chat: the same list on every chat. Built once and kept, so a repaint doesn't lose what's being typed.
  const U = { box: null, list: null, input: null, reminders: [], todos: null, error: "", seq: 0 };
  function upNextBox() {
    const R = window.Routines;
    if (!R) return null;
    if (!U.box) {
      U.list = el("div", "pc-upnext");
      const form = el("form", "pc-todo-add");
      U.input = el("input", "input"); U.input.type = "text"; U.input.maxLength = 200; U.input.placeholder = "Add a to-do";
      U.input.setAttribute("aria-label", "New to-do");
      const add = el("button", "btn-quiet small", "Add"); add.type = "submit";
      form.append(U.input, add);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const text = U.input.value.trim();
        if (!text) return;
        add.disabled = true;
        try { await R.todos.add(text); U.input.value = ""; }
        catch (err) { U.error = err.message; paintUpNext(); }
        finally { add.disabled = false; U.input.focus(); }
      });
      U.box = section("Up next", null, U.list, form);
      paintUpNext();
      R.todos.on(() => loadUpNext());
      R.on((d) => { setReminders(d); paintUpNext(); });
    }
    return U.box;
  }
  function setReminders(d) {
    const R = window.Routines, now = Date.now();
    U.reminders = ((d && d.reminders) || []).filter((r) => r.enabled && R.toMs(r.upcoming?.[0] ?? r.next_at) != null)
      .map((r) => ({ r, at: R.toMs(r.upcoming?.[0] ?? r.next_at) })).filter((x) => x.at - now < 864e5)
      .sort((a, b) => a.at - b.at);
  }
  function paintUpNext() {
    const R = window.Routines;
    if (!U.list || !R) return;
    const out = [];
    if (U.error) { const p = el("p", "pc-error", U.error); p.setAttribute("role", "status"); out.push(p); }
    if (U.reminders.length) {
      const ul = el("ul", "sp-list");
      for (const { r, at } of U.reminders) {
        const li = el("li", "sp-item");
        li.append(el("span", null, r.title || "Reminder"), el("span", null, R.soon(at, r.tz)));
        ul.append(li);
      }
      out.push(ul);
    }
    const todos = U.todos || [];
    if (todos.length) {
      const ul = el("ul", "pc-todos");
      for (const t of todos) {
        const li = el("li");
        const lab = el("label", "pc-check");
        const box = el("input"); box.type = "checkbox";
        box.addEventListener("change", async () => {
          box.disabled = true;
          try { await R.todos.set(t.id, box.checked); }
          catch (e) { box.checked = !box.checked; box.disabled = false; U.error = e.message; paintUpNext(); }
        });
        lab.append(box, el("span", null, t.text));
        li.append(lab);
        ul.append(li);
      }
      out.push(ul);
    }
    if (!U.reminders.length && !todos.length && U.todos) out.push(empty("No reminders in the next 24 hours and nothing on your to-do list."));
    if (!U.todos && !U.error) out.push(empty("Loading…"));
    U.list.replaceChildren(...out);
  }
  async function loadUpNext() {
    const R = window.Routines;
    if (!R || !S.active) return;
    const n = ++U.seq;
    try {
      const [d, t] = await Promise.all([R.load(true), R.todos.list()]);
      if (n !== U.seq) return;
      setReminders(d);
      U.todos = (t && t.open) || [];
      U.error = "";
    } catch (e) {
      if (n !== U.seq) return;
      U.error = e.signedOut ? "You've been signed out." : "Couldn't load reminders and to-dos.";
    }
    paintUpNext();
  }

  // ---------------------------------------------------------------- paint
  function paint() {
    if (!S.body) return;
    const out = [];
    if (S.error) {
      const p = el("p", "pc-error", S.error); p.setAttribute("role", "status");
      out.push(p);
    }
    if (!S.data) {
      if (!S.error) out.push(empty(S.loaded ? "Nothing to show yet." : "Loading context…"));
    } else {
      const d = S.data;
      const fns = [contextWindow, () => C.privacySection("chat"), tokenUsage, (x) => C.toolsSection(x.tools), (x) => C.connectorsSection(x.connectors),
        settingsLoaded, skills, memories, knowledge];
      for (const f of fns) {
        try { const n = f(d); if (n) out.push(n); } catch (e) { console.error("panel-chat", e); }
      }
    }
    if (!S.data) { const pv = C.privacySection("chat"); if (pv) out.push(pv); }
    const up = upNextBox();
    if (up) out.push(up);
    // Up next is kept between repaints: put the cursor back if it was typing there
    const typing = up && up.contains(document.activeElement) ? document.activeElement : null;
    const sel = typing && typeof typing.selectionStart === "number" ? [typing.selectionStart, typing.selectionEnd] : null;
    S.body.replaceChildren(...out);
    if (typing?.isConnected) { typing.focus({ preventScroll: true }); if (sel) typing.setSelectionRange(...sel); }
  }

  // ---------------------------------------------------------------- loading
  async function load() {
    if (!S.active || !window.Api) return;
    const seq = ++S.seq;
    S.ctrl?.abort();
    const ctrl = S.ctrl = new AbortController();
    const q = (withChat) => {
      const p = new URLSearchParams();
      if (withChat && S.chat.id) p.set("chat", S.chat.id);
      if (S.chat.profile) p.set("profile", S.chat.profile);
      const s = p.toString();
      return "/api/chat-context" + (s ? "?" + s : "");
    };
    try {
      let data;
      try { data = await window.Api.req("GET", q(true), undefined, { signal: ctrl.signal }); }
      catch (e) {
        // a chat the server hasn't stored yet: show the profile's side of things
        if (e.status === 404 && S.chat.id) data = await window.Api.req("GET", q(false), undefined, { signal: ctrl.signal });
        else throw e;
      }
      if (seq !== S.seq) return;
      S.data = data && typeof data === "object" ? data : null; S.error = null; S.loaded = true;
    } catch (e) {
      if (e.name === "AbortError" || seq !== S.seq) return;
      S.error = e.signedOut ? "You've been signed out." : "Couldn't load the context. It will try again when the chat changes.";
      S.loaded = true;
    }
    paint();
  }
  function schedule(ms = 400) {
    clearTimeout(S.timer);
    if (!S.active) return;
    S.timer = setTimeout(load, ms);
  }

  addEventListener("shiel:chatstate", (e) => {
    const d = e.detail || {};
    const changedChat = d.id !== S.chat.id || d.profile !== S.chat.profile;
    S.chat = { id: d.id || null, profile: d.profile || null, busy: !!d.busy };
    if (changedChat) { S.data = null; S.error = null; S.allMem = false; if (S.active) paint(); }
    schedule(400);
  });

  // what stays here and what goes outside changed: swap that one section in place
  addEventListener("shiel:privacy", () => { if (S.active) C.repaintPrivacy(S.body, "chat"); });

  // ---------------------------------------------------------------- register
  const provider = {
    title: "Overview",
    mount(body) { S.body = body; body.classList.add("pc-chat"); paint(); },
    show() {
      S.active = true;
      const cur = window.appShell?.chatState?.();
      if (cur && (cur.id !== S.chat.id || cur.profile !== S.chat.profile)) { S.chat = { id: cur.id || null, profile: cur.profile || null, busy: !!cur.busy }; S.data = null; }
      paint();
      load();
      loadUpNext();
    },
    hide() { S.active = false; clearTimeout(S.timer); S.ctrl?.abort(); S.seq++; },
    refresh() { schedule(0); },
  };
  function register() { window.SidePanel.register("chat", provider); }
  if (window.SidePanel) register();
  else addEventListener("DOMContentLoaded", () => window.SidePanel?.register && register(), { once: true });
})();
