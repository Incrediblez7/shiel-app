// Command palette and shortcut sheet (window.Palette).
//
//   Cmd/Ctrl+K   open the palette (again, or Esc, closes it)
//   ?            open it on the Keyboard shortcuts view, when focus is not in a field
//   Palette.open() / Palette.shortcuts() / Palette.close()
//   Palette.registerProvider(fn[, { replaceDefault }])
//                  fn(query, { signal }) -> Promise<[{ title, snippet, meta, run }]>: matches inside message text,
//                  listed under "Messages" below the local matches. Called 120 ms after typing stops, from 2
//                  characters; a stale call is aborted through the signal. The default provider asks /api/search
//                  (chats, and Code sessions where Code is available); the desktop app registers its offline
//                  index with replaceDefault. Returns a function that removes the provider again.
//
// One native <dialog class="dlg dlg-pick palette"> (the repo picker's card, dialog.css), opened and closed
// through Anim.openDialog / closeDialog. Focus stays in the search field; Arrow Up/Down move the highlighted row
// (a combobox: aria-activedescendant), Enter runs it, Esc and a click on the backdrop close, and focus returns to
// where it was. Rows act on click, never on a press.
//
// The palette never intercepts a key when another dialog is open, when the key was already handled
// (defaultPrevented), or in the xterm terminal where the key belongs to the shell (ShielKeys, shortcuts.js). It reads data from existing globals, nothing is fetched here
// except through them:
//   window.ChatApp.chats()          the chat list (app.js)
//   window.CodeView.snapshot()      { sessions, projects } as Code has them now; CodeView.load() fetches them first when
//                                   Code was never opened (code.js)
// Actions go through the app's own entry points: hash routes (window.nav), appShell.setMode, SidePanel.toggle,
// the sidebar and new-chat buttons, Api.setSettings for the theme.
//
// Phones: no shortcut key and no button, on purpose (there is no obvious home for one); the palette is
// reachable wherever a keyboard is.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  if (window.Palette) return;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");
  const MOD = MAC ? "⌘" : "Ctrl";
  const SHIFT = MAC ? "⇧" : "Shift";
  const ALT = MAC ? "⌥" : "Alt";
  const BACK = MAC ? "⌫" : "Backspace";
  const coarse = () => matchMedia("(pointer: coarse)").matches;
  const wide = () => matchMedia("(min-width: 861px)").matches;

  // ---------------------------------------------------------------- the shortcuts that exist
  // Every row below was checked against a keydown handler: sidepanel.js (Cmd+B, Cmd+.), app.js (Cmd+Shift+O, Esc,
  // composer keys), image.js (Cmd+Enter), archive.js (R, Delete), connectors.js and code.js (the "/" menu).
  // The rows marked "sibling" ship in other branches of the UX launch-readiness work (Code Esc to stop, Cmd+Shift+O
  // for a new Code session, Cmd+Enter / Cmd+Backspace to answer an approval, "@" file mentions); list them here so
  // the sheet is complete once those merge.
  const desktop = () => document.body.classList.contains("shiel-desktop");
  const shortcuts = () => {
    const sets = [
    { group: "Everywhere", rows: [
      { keys: [MOD, "K"], what: "Command palette" },
      { keys: ["?"], what: "Keyboard shortcuts" },
      { keys: [MOD, "B"], what: "Show or hide the sidebar" },
      { keys: [MOD, "."], what: "Show or hide the side panel" },
      { keys: [MOD, SHIFT, "O"], what: "New chat" },
      { keys: ["Esc"], what: "Close a menu, dialog or page" },
    ] },
    { group: "Chat", rows: [
      { keys: ["Enter"], what: "Send" },
      { keys: [SHIFT, "Enter"], what: "New line" },
      { keys: [MOD, "Enter"], what: "Send now, interrupting a running reply" },
      { keys: [ALT, "Enter"], what: "Queue for after the reply" },
      { keys: [ALT, SHIFT, "Enter"], what: "Steer the running reply" },
      { keys: ["↑"], what: "Edit the last queued message (empty box)" },
      { keys: ["Esc"], what: "Stop the reply" },
      { keys: ["/"], what: "Commands and skills" },
    ] },
    { group: "Code", rows: [
      { keys: ["Enter"], what: "Send, or queue while it works" },
      { keys: [SHIFT, "Enter"], what: "New line" },
      { keys: ["/"], what: "Commands" },
      { keys: ["@"], what: "Mention a file", sibling: true },
      { keys: ["Esc"], what: "Stop the running turn", sibling: true },
      { keys: [MOD, SHIFT, "O"], what: "New session", sibling: true },
      { keys: [MOD, "Enter"], what: "Approve the pending request", sibling: true },
      { keys: [MOD, BACK], what: "Reject the pending request", sibling: true },
    ] },
    { group: "Image", rows: [
      { keys: [MOD, "Enter"], what: "Generate" },
    ] },
    { group: "Archive", rows: [
      { keys: ["R"], what: "Restore the selected items" },
      { keys: ["Delete"], what: "Delete the selected items" },
    ] },
  ];
    const g = (name) => sets.find((x) => x.group === name);
    if (desktop()) {
      g("Everywhere").rows.splice(4, 0,
        { keys: [MOD, "N"], what: "New chat, or new Code session in Code" },
        { keys: [MOD, ","], what: "Open Settings" },
        { keys: [MOD, "1–3"], what: "Switch between Chat, Image and Code" },
        { keys: [MOD, SHIFT, "S"], what: "Sync now" },
        { keys: [MOD, SHIFT, "Space"], what: "Show Shiel from any app" });
      if (window.FindBar) g("Everywhere").rows.splice(4, 0, { keys: [MOD, "F"], what: "Find in conversation" });
    }
    g("Image").rows.push({ keys: ["←", "→"], what: "Previous or next image in the viewer" });
    sets.splice(sets.length - 1, 0, { group: "Vault note", rows: [{ keys: [MOD, "S"], what: "Save the note while editing" }] });
    return sets;
  };

  // ---------------------------------------------------------------- fuzzy filter
  // Every word of the query must match: as a run inside the text (best), or as letters in order.
  // Returns a score (higher is better) or -1.
  function scoreWord(w, t) {
    const at = t.indexOf(w);
    if (at >= 0) return 100 - Math.min(at, 60) + (at === 0 || /[\s\-_/.]/.test(t[at - 1]) ? 40 : 0);
    let i = 0, run = 0, best = 0, score = 0;
    for (let j = 0; j < t.length && i < w.length; j++) {
      if (t[j] === w[i]) { i++; run++; best = Math.max(best, run); score += 1 + (j === 0 || /[\s\-_/.]/.test(t[j - 1]) ? 3 : 0); }
      else run = 0;
    }
    return i === w.length ? score + best * 2 : -1;
  }
  function fuzzy(q, text) {
    if (!q) return 0;
    const t = String(text || "").toLowerCase();
    let total = 0;
    for (const w of q.toLowerCase().split(/\s+/).filter(Boolean)) {
      const s = scoreWord(w, t);
      if (s < 0) return -1;
      total += s;
    }
    return total;
  }

  const ago = (v) => {
    const t = typeof v === "number" ? v : Date.parse(v);
    if (!t) return "";
    const m = Math.floor((Date.now() - t) / 6e4);
    if (m < 1) return "now";
    if (m < 60) return `${m}m ago`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h ago`;
    const d = Math.floor(h / 24);
    return d < 31 ? `${d}d ago` : new Date(t).toLocaleDateString(UI_LANG, { month: "short", day: "numeric", year: d > 330 ? "numeric" : undefined });
  };
  const baseName = (p) => String(p || "").split("/").filter(Boolean).pop() || String(p || "");

  // ---------------------------------------------------------------- what the palette offers
  const modeAvailable = (m) => {
    const b = document.querySelector(`.modes [data-mode="${m}"]`);
    return !!b && !b.hidden && !b.closest("[hidden]");
  };
  const go = (route) => window.nav?.(route);
  const key = (...k) => k;

  function actions() {
    const mode = window.appShell?.mode;
    const out = [];
    const add = (label, run, o = {}) => out.push({ section: "Actions", label, run, ...o });
    add("New chat", () => document.getElementById("newChatSide")?.click(), { keys: key(MOD, SHIFT, "O"), words: "compose start" });
    if (modeAvailable("code")) add("New Code session", () => { window.appShell?.setMode?.("code"); window.CodeView?.newSession?.(); }, { words: "coding agent start" });
    for (const [m, label] of [["chat", "Chat"], ["image", "Image"], ["code", "Code"]])
      if (m !== mode && (m === "chat" || modeAvailable(m))) add(`Switch to ${label}`, () => window.appShell?.setMode?.(m), { words: "mode go open" });
    add("Show or hide sidebar", () => { if (wide()) document.getElementById("sidebarToggle")?.click(); else window.appShell?.openDrawer?.(); }, { keys: key(MOD, "B"), words: "toggle drawer chats list" });
    const panelOk = () => { const t = document.getElementById("panelToggle"); return (t && t.getAttribute("aria-hidden") !== "true") || document.getElementById("panelInfo")?.offsetParent; };
    if (panelOk()) add("Show or hide side panel", () => window.SidePanel?.toggle?.(), { keys: key(MOD, "."), words: "toggle inspector details" });
    add("Open Connectors", () => go("connectors"), { words: "apps tools mcp skills integrations" });
    add("Open Archive", () => go("archive"), { words: "archived restore" });
    add("Open Memory graph", () => go("memory"), { words: "remember profile" });
    add("Open Settings", () => go("settings"), { words: "preferences account options" });
    const dark = document.documentElement.dataset.resolvedTheme === "dark";
    add(dark ? "Switch to light theme" : "Switch to dark theme", () => {
      const api = window.Api;
      api?.setSettings?.({ display: { ...(api.settings?.display || {}), theme: dark ? "light" : "dark" } });
    }, { words: "appearance color mode night" });
    add("Keyboard shortcuts", () => showShortcuts(), { keys: key("?"), words: "keys help hotkeys", keepOpen: true });
    return out;
  }

  function chatItems() {
    const list = (window.ChatApp?.chats?.() || []).filter((c) => !(c.archived > 0))
      .sort((a, b) => (b.updated || b.created || 0) - (a.updated || a.created || 0));
    return list.map((c) => ({ section: "Recent chats", label: c.title || "New chat", meta: ago(c.updated || c.created), run: () => { go("c=" + c.id); } }));
  }

  function codeItems(snap) {
    const byPath = new Map((snap.projects || []).map((p) => [p.path, p]));
    const repoName = (path) => { const p = byPath.get(path); return p?.repo || p?.name || baseName(path); };
    const sessions = (snap.sessions || []).filter((s) => !(s.archived > 0))
      .sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0))
      .map((s) => ({ section: "Recent Code sessions", label: s.title || "New session", meta: [repoName(s.project), ago(s.updatedAt)].filter(Boolean).join(" · "),
                     run: () => { window.appShell?.setMode?.("code"); window.CodeView?.open?.(s.id); } }));
    const repos = (snap.projects || []).map((p) => ({ section: "Repositories", label: `New session in ${p.repo || p.name || baseName(p.path)}`, meta: p.repo && p.name && p.name !== p.repo ? p.name : "",
                                                      words: p.path, run: () => { window.appShell?.setMode?.("code"); window.CodeView?.newSession?.(p.path); } }));
    return { sessions, repos };
  }

  // ---------------------------------------------------------------- the dialog
  let dlg = null, head = null, input = null, list = null, titleEl = null, back = null, keysView = null, foot = null;
  let items = [], active = -1, view = "list", prev = null, closing = false, snap = { sessions: [], projects: [] }, uid = 0;

  // ---------------------------------------------------------------- message search providers
  const MSG_DELAY = 120, MSG_MIN = 2, MSG_CAP = 8;
  const providers = [];                       // { fn, isDefault }
  let msgRows = [], msgFor = "", msgBusy = false, msgTimer = 0, msgCtl = null, msgSeq = 0;

  function registerProvider(fn, { replaceDefault = false } = {}) {
    if (typeof fn !== "function") return () => {};
    if (replaceDefault) for (let i = providers.length - 1; i >= 0; i--) if (providers[i].isDefault) providers.splice(i, 1);
    const entry = { fn, isDefault: false };
    providers.push(entry);
    return () => { const i = providers.indexOf(entry); if (i >= 0) providers.splice(i, 1); };
  }

  // the hit's words in an accent wash: text and <mark> nodes, one line that starts just before the first hit
  function highlight(text, query) {
    const words = [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
    const frag = document.createDocumentFragment();
    text = String(text || "");
    if (!words.length) { frag.append(text); return frag; }
    const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
    const first = text.search(re);
    if (first > 12) text = "…" + text.slice(first - 12);
    let at = 0, m;
    re.lastIndex = 0;
    while ((m = re.exec(text))) {
      if (!m[0]) { re.lastIndex++; continue; }
      if (m.index > at) frag.append(text.slice(at, m.index));
      frag.append(el("mark", null, m[0]));
      at = m.index + m[0].length;
    }
    if (at < text.length) frag.append(text.slice(at));
    return frag;
  }

  // GET /api/search, as msgsearch.js does for the sidebar: chats, and Code sessions where Code is allowed
  async function webProvider(q, { signal }) {
    const ask = async (scope) => {
      const r = await window.Api.req("GET", `/api/search?scope=${scope}&limit=${MSG_CAP}&q=${encodeURIComponent(q)}`, undefined, { signal });
      return Array.isArray(r?.results) ? r.results : [];
    };
    const [chats, code] = await Promise.all([ask("chat").catch((e) => { if (signal.aborted) throw e; return []; }),
      modeAvailable("code") ? ask("code").catch((e) => { if (signal.aborted) throw e; return []; }) : []]);
    return [...chats, ...code].sort((a, b) => (b.updated || 0) - (a.updated || 0)).map((r) => ({
      title: r.title || (r.kind === "code" ? "Session" : "Chat"),
      snippet: r.snippet || "",
      meta: [r.kind === "code" ? baseName(r.project) : "", ago(r.updated)].filter(Boolean).join(" · "),
      run: () => { if (r.kind === "code") window.appShell?.setMode?.("code"); go((r.kind === "code" ? "code=" : "c=") + r.id); },
    }));
  }
  providers.push({ fn: webProvider, isDefault: true });

  function resetMessages() {
    clearTimeout(msgTimer); msgTimer = 0;
    msgSeq++; msgCtl?.abort(); msgCtl = null; msgBusy = false;
  }

  // typing: keep the last answer on screen until the next one arrives; under 2 characters there is none
  function askMessages() {
    resetMessages();
    const q = input.value.trim();
    if (q.length < MSG_MIN || !providers.length) {
      msgRows = []; msgFor = "";
      return;
    }
    msgBusy = true;
    const mine = msgSeq;
    msgTimer = setTimeout(async () => {
      msgTimer = 0;
      const ctl = msgCtl = new AbortController();
      const lists = await Promise.all(providers.map(async (p) => {
        try { const r = await p.fn(q, { signal: ctl.signal }); return Array.isArray(r) ? r : []; } catch { return []; }
      }));
      if (mine !== msgSeq || ctl.signal.aborted || !dlg?.open || input.value.trim() !== q) return;
      msgBusy = false;
      msgRows = lists.flat().filter((r) => r && typeof r.run === "function").slice(0, MSG_CAP);
      msgFor = q;
      paint(true);
    }, MSG_DELAY);
  }

  function build() {
    dlg = el("dialog", "dlg dlg-pick palette");
    dlg.setAttribute("aria-label", "Command palette");
    const card = el("div", "dlg-card pal-card");

    head = el("div", "pal-head");
    back = el("button", "btn-quiet small", "Back"); back.type = "button"; back.hidden = true;
    back.onclick = () => showList();
    titleEl = el("h2", "dlg-title pal-title"); titleEl.hidden = true;
    head.append(back, titleEl);

    const label = el("label", "field pal-field");
    input = el("input"); input.type = "text"; input.placeholder = "Search chats, sessions and actions";
    input.autocomplete = "off"; input.autocapitalize = "off"; input.spellcheck = false;
    input.setAttribute("role", "combobox"); input.setAttribute("aria-expanded", "true"); input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-label", "Search chats, sessions and actions");
    label.append(input);

    list = el("ul", "dlg-list pal-list"); list.id = "palList"; list.setAttribute("role", "listbox"); list.setAttribute("aria-label", "Results");
    input.setAttribute("aria-controls", list.id);

    keysView = el("div", "pal-keys-view"); keysView.hidden = true; keysView.tabIndex = -1;
    foot = el("p", "pal-foot");
    foot.append(...keycaps(["↑", "↓"]), " move ", ...keycaps(["Enter"]), " open ", ...keycaps(["Esc"]), " close");

    card.append(head, label, list, keysView, foot);
    dlg.append(card);

    input.addEventListener("input", () => { askMessages(); paint(); });
    dlg.addEventListener("keydown", onKey);
    dlg.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
    window.Dialog?.backdrop(dlg, () => close());
    list.addEventListener("click", (e) => {
      const li = e.target.closest?.(".pal-item"); if (!li) return;
      run(items[Number(li.dataset.i)]);
    });
    list.addEventListener("mousemove", (e) => {
      const li = e.target.closest?.(".pal-item");
      if (li && Number(li.dataset.i) !== active) setActive(Number(li.dataset.i), false);
    });
  }

  function keycaps(keys) { return keys.map((k) => { const c = el("kbd", "pal-key", k); return c; }); }

  function onKey(e) {
    if (e.isComposing) return;
    // Cmd/Ctrl+K again puts it away
    if (window.ShielKeys.chord(e, "k")) { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (view !== "list") return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!items.length) return;
      const n = items.length;
      setActive(active < 0 ? (e.key === "ArrowDown" ? 0 : n - 1) : (active + (e.key === "ArrowDown" ? 1 : n - 1)) % n, true);
    } else if (e.key === "Home" && document.activeElement === input && !input.value) { e.preventDefault(); setActive(0, true); }
    else if (e.key === "Enter") { e.preventDefault(); if (items[active]) run(items[active]); }
  }

  function setActive(i, scroll) {
    const rows = list.querySelectorAll(".pal-item");
    rows[active]?.setAttribute("aria-selected", "false");
    active = i;
    const row = rows[i];
    if (!row) { input.removeAttribute("aria-activedescendant"); return; }
    row.setAttribute("aria-selected", "true");
    input.setAttribute("aria-activedescendant", row.id);
    if (scroll) row.scrollIntoView({ block: "nearest" });
  }

  // nothing typed: the latest chats and sessions first, then every action; typing: the section with the best match first
  const CAP = { "Recent chats": 4, "Recent Code sessions": 3, "Repositories": 3, "Actions": 20 };
  function paint(keep = false) {
    const q = input.value.trim();
    const pool = [...actions(), ...chatItems()];
    const code = codeItems(snap);
    pool.push(...code.sessions, ...code.repos);
    const bySection = new Map();
    for (const it of pool) {
      const s = fuzzy(q, `${it.label} ${it.meta || ""} ${it.words || ""}`);
      if (s < 0) continue;
      if (!bySection.has(it.section)) bySection.set(it.section, []);
      bySection.get(it.section).push({ ...it, score: s });
    }
    let order = Object.keys(CAP);
    if (q) {
      for (const rows of bySection.values()) rows.sort((a, b) => b.score - a.score);
      order = order.filter((n) => bySection.has(n)).sort((a, b) => bySection.get(b)[0].score - bySection.get(a)[0].score);
    }
    const keepKey = keep && items[active] ? `${items[active].section}|${items[active].label}|${items[active].meta || ""}` : "";
    items = [];
    const nodes = [];
    for (const section of order) {
      const all = bySection.get(section);
      if (!all) continue;
      const rows = all.slice(0, q ? 8 : CAP[section]);
      const h = el("li", "pal-section", section); h.setAttribute("role", "presentation");
      nodes.push(h);
      for (const it of rows) {
        const i = items.length;
        const li = el("li", "pal-item"); li.id = `palItem${i}`; li.dataset.i = String(i); li.setAttribute("role", "option"); li.setAttribute("aria-selected", "false");
        const main = el("span", "pal-item-main");
        main.append(el("span", "dlg-item-name", it.label));
        if (it.meta) main.append(el("span", "pal-item-meta", it.meta));
        li.append(main);
        if (it.keys) { const k = el("span", "pal-item-keys"); k.setAttribute("aria-hidden", "true"); k.append(...keycaps(it.keys)); li.append(k); }
        items.push(it);
        nodes.push(li);
      }
    }
    // matches inside message text come last: the provider's rows, then a quiet "Searching…" while one is on its way
    if (q.length >= MSG_MIN && (msgRows.length || msgBusy)) {
      const h = el("li", "pal-section", "Messages"); h.setAttribute("role", "presentation");
      nodes.push(h);
      for (const r of msgRows) {
        const i = items.length;
        const li = el("li", "pal-item"); li.id = `palItem${i}`; li.dataset.i = String(i); li.setAttribute("role", "option"); li.setAttribute("aria-selected", "false");
        const main = el("span", "pal-item-main pal-hit");
        const top = el("span", "pal-hit-top");
        top.append(el("span", "dlg-item-name", r.title || "Untitled"));
        if (r.meta) top.append(el("span", "pal-item-meta", r.meta));
        main.append(top);
        if (r.snippet) { const sn = el("span", "msg-hit-snippet"); sn.append(highlight(r.snippet, msgFor || q)); main.append(sn); }
        li.append(main);
        items.push({ section: "Messages", label: r.title || "", meta: r.meta || "", run: r.run });
        nodes.push(li);
      }
      if (!msgRows.length) { const e = el("li", "pal-empty", "Searching…"); e.setAttribute("role", "presentation"); nodes.push(e); }
    }
    if (!items.length && !(q.length >= MSG_MIN && msgBusy)) { const e = el("li", "pal-empty", q ? `Nothing matches “${q}”` : "Nothing to show"); e.setAttribute("role", "presentation"); nodes.push(e); }
    list.replaceChildren(...nodes);
    // a late answer must not yank the highlight away from the row the arrow keys had reached
    const was = keepKey ? items.findIndex((x) => `${x.section}|${x.label}|${x.meta || ""}` === keepKey) : -1;
    active = -1;
    input.removeAttribute("aria-activedescendant");
    if (items.length) setActive(was >= 0 ? was : 0, was >= 0);
    if (was < 0) list.scrollTop = 0;
  }

  function showList() {
    view = "list";
    head.hidden = true; back.hidden = true; titleEl.hidden = true; keysView.hidden = true;
    input.parentElement.hidden = false; list.hidden = false; foot.hidden = false;
    paint();
    if (!coarse()) input.focus();
  }

  function showShortcuts(direct) {
    view = "keys";
    titleEl.textContent = "Keyboard shortcuts";
    head.hidden = false; titleEl.hidden = false; back.hidden = !!direct;
    input.parentElement.hidden = true; list.hidden = true; foot.hidden = true; keysView.hidden = false;
    const groups = shortcuts().map((g) => {
      const sec = el("section", "pal-keys-group");
      const h = el("h3", "pal-keys-head", g.group);
      const dl = el("dl", "pal-keys");
      for (const r of g.rows) {
        const dt = el("dt", "pal-keys-what", r.what);
        const dd = el("dd", "pal-keys-keys");
        dd.append(...keycaps(r.keys));
        dl.append(dt, dd);
      }
      sec.append(h, dl);
      return sec;
    });
    keysView.replaceChildren(...groups);
    keysView.scrollTop = 0;
    if (dlg?.open) keysView.focus({ preventScroll: true });
  }

  async function run(it) {
    if (!it) return;
    if (it.keepOpen) { it.run(); return; }
    close();
    // the menu goes first so focus is back where it was before the action moves it
    await closed;
    try { it.run(); } catch (e) { console.warn("palette action", e); }
  }

  let closed = Promise.resolve();
  function open(opts = {}) {
    if (dlg?.open && !closing) { if (opts.keys) showShortcuts(true); return; }
    if (!dlg) build();
    closing = false;
    prev = document.activeElement;
    input.value = "";
    snap = { sessions: [], projects: [] };
    resetMessages(); msgRows = []; msgFor = "";
    document.body.append(dlg);
    if (opts.keys) showShortcuts(true); else showList();
    if (window.Anim) { Anim.guardDialog(dlg, "modal"); Anim.openDialog(dlg, "modal"); } else dlg.showModal();
    if (opts.keys) keysView.focus({ preventScroll: true });
    else if (!coarse()) input.focus(); else { dlg.tabIndex = -1; dlg.focus(); }
    // Code's sessions and repositories: what is already loaded now, the rest when it arrives
    const cv = window.CodeView;
    if (cv?.snapshot && modeAvailable("code")) {
      snap = cv.snapshot();
      cv.load().then((s) => { if (dlg.open && view === "list" && !closing) { snap = s; paint(); } }).catch(() => {});
    }
  }

  function close() {
    if (!dlg || !dlg.open || closing) return closed;
    closing = true;
    resetMessages();
    try { prev?.focus?.({ preventScroll: true }); } catch {}
    closed = (window.Anim ? Anim.closeDialog(dlg, "modal") : Promise.resolve(dlg.close())).then(() => { dlg.remove(); closing = false; });
    return closed;
  }

  function showShortcutsFromOutside() { open({ keys: true }); }

  // ---------------------------------------------------------------- opening keys
  const editable = (t) => !!t?.closest?.("input, textarea, select, [contenteditable=''], [contenteditable='true']");
  addEventListener("keydown", (e) => {
    const K = window.ShielKeys;
    if (K.shouldIgnore(e, { allowInModal: true })) return;   // composing, handled, or the terminal's own keys
    const other = document.querySelector("dialog[open]");
    if (other && other !== dlg) return;
    if (K.chord(e, "k")) {
      e.preventDefault();
      if (dlg?.open) close(); else open();
    } else if (e.key === "?" && !e.metaKey && !e.ctrlKey && !e.altKey && !other && !editable(e.target)) {
      e.preventDefault();
      showShortcutsFromOutside();
    }
  });

  window.Palette = { open: () => open(), shortcuts: () => open({ keys: true }), close: () => close(), registerProvider, get isOpen() { return !!dlg?.open; } };
})();
