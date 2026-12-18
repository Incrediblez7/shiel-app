// The Archive page (the button under Connectors in the sidebar, route #archive): chats and Code sessions you
// put away, newest first, in groups by the day they were archived, each group with its count. It is a full
// page: it takes the place of the chat / Code / Image work area and the right-hand panel; the sidebar stays.
// Two layouts, saved in this browser: a grid (a card with a taste of the chat, the default) and a list
// (one row each), like a Notion database. Filters: All / Chats / Code, and, with more than one profile,
// the profile whose chats to show (Code sessions have no profile, so picking one shows chats only). Restore brings an item back to the sidebar; Delete removes it for good.
// Select rows with ⌘/Ctrl-click or Shift-click, or right-click for the menu. Styles: archive.css.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const ICON = {
    restore: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 1 0 2.6-5.9M4 4.5v4h4"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
    back: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
    search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg>',
    list: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
    grid: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5"/><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5"/><rect x="13.5" y="13.5" width="6.5" height="6.5" rx="1.5"/></svg>',
    chat: '<svg viewBox="0 0 24 24"><path d="M5 6.5A2.5 2.5 0 017.5 4h9A2.5 2.5 0 0119 6.5v6a2.5 2.5 0 01-2.5 2.5H11l-4 3.5V15a2.5 2.5 0 01-2-2.4z"/></svg>',
    code: '<svg viewBox="0 0 24 24"><path d="M9 7l-5 5 5 5M15 7l5 5-5 5"/></svg>',
  };

  let root = null, built = false, listEl, searchEl, noteEl, filterEl, profEl, viewEl, countEl, sel = null;
  const fine = matchMedia("(hover: hover) and (pointer: fine)");   // a mouse: ⌘/Shift-click selection is there
  let code = [];            // archived Code sessions, from the server
  let codeOk = false;       // Code mode answered: show its filter
  let digest = {};          // archived chats: {id: {turns, snippet}}
  let filter = "all";       // all | chat | code
  let profile = "";         // "" (every profile) or a profile id: chats in that profile only
  let layout = "grid";      // grid | list
  try { if (localStorage.getItem("shiel.archiveView") === "list") layout = "list"; } catch {}
  let busy = false, shown = false;

  async function api(method, path, body) {
    const init = { method, cache: "no-store", headers: {} };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
    // Code sessions live where Code runs: on the desktop's local service when that is selected.
    const r = await fetch(window.CodeRoute?.path(path) || path, init);
    let data = null;
    try { data = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(data?.error || `The server returned ${r.status}.`), { status: r.status });
    return data;
  }
  const toast = (t, o) => window.appShell?.toast?.(t, o);
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

  // ---------------------------------------------------------------- grouping by day archived
  function groupOf(at, now = new Date()) {
    const d = new Date(at), start = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((start(now) - start(d)) / 864e5);
    if (days <= 0) return ["0", "Today"];
    if (days === 1) return ["1", "Yesterday"];
    if (days < 7) return ["2", "Previous 7 days"];
    if (days < 30) return ["3", "Previous 30 days"];
    const label = d.toLocaleDateString(UI_LANG, { month: "long", year: d.getFullYear() === now.getFullYear() ? undefined : "numeric" });
    return [`4-${String(9999 - d.getFullYear()).padStart(4, "0")}${String(99 - d.getMonth()).padStart(2, "0")}`, label];
  }
  const dateOf = (at) => new Date(at).toLocaleDateString(UI_LANG, { month: "short", day: "numeric", year: new Date(at).getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  const folder = (p) => String(p || "").split("/").filter(Boolean).pop() || "";

  const allEntries = () => [
    ...(window.ChatList?.archived() || []).map((c) => ({ kind: "chat", id: c.id, title: c.title || "New chat", at: c.archived,
      profile: window.ChatList.profileOf?.(c) || "",
      turns: digest[c.id]?.turns, snippet: digest[c.id]?.snippet || "", where: "" })),
    ...code.map((s) => ({ kind: "code", id: s.id, title: s.title || "New session", at: s.archived, project: s.project,
      snippet: "", where: folder(s.project) })),
  ];
  function entries() {
    const q = searchEl?.value.trim().toLowerCase() || "";
    return allEntries()
      .filter((e) => filter === "all" || e.kind === filter)
      .filter((e) => !profile || (e.kind === "chat" && e.profile === profile))
      .filter((e) => !q || e.title.toLowerCase().includes(q) || e.snippet.toLowerCase().includes(q) || e.where.toLowerCase().includes(q)
        || (e.kind === "chat" ? "chat" : "code").includes(q))
      .sort((a, b) => b.at - a.at);
  }
  const keyOf = (e) => `${e.kind}:${e.id}`;
  const find = (key) => allEntries().find((e) => keyOf(e) === key);

  // ---------------------------------------------------------------- actions
  async function restore(keys) {
    const es = keys.map(find).filter(Boolean);
    if (!es.length || busy) return;
    busy = true;
    try {
      const chats = es.filter((e) => e.kind === "chat").map((e) => e.id), sess = es.filter((e) => e.kind === "code");
      if (chats.length) await window.ChatList.setArchived(chats, false);
      await Promise.all(sess.map((e) => api("PUT", `/api/code/sessions/${encodeURIComponent(e.id)}/meta`, { archived: 0 })));
      code = code.filter((s) => !sess.some((e) => e.id === s.id));
      if (sess.length) dispatchEvent(new Event("archive:code"));
      toast(es.length === 1 ? "Restored to your sidebar." : `Restored ${es.length} items to your sidebar.`);
    } catch (e) { toast(e.message, { error: true }); }
    busy = false;
    sel.clear();
    dispatchEvent(new Event("archive:changed"));
    paint();
  }

  async function remove(keys) {
    const es = keys.map(find).filter(Boolean);
    if (!es.length || busy) return;
    const what = es.length === 1 ? `“${es[0].title}”` : plural(es.length, "archived item");
    const kinds = new Set(es.map((e) => e.kind));
    const tail = kinds.has("code") ? " Code session history is deleted too; modified files stay as they are." : "";
    if (!await Dialog.confirm(`Delete ${what}? This can't be undone.${tail}`, { title: "Delete", ok: "Delete", danger: true })) return;
    busy = true;
    try {
      const chats = es.filter((e) => e.kind === "chat").map((e) => e.id), sess = es.filter((e) => e.kind === "code");
      if (chats.length) await window.ChatList.remove(chats);
      for (const e of sess) {
        await api("DELETE", `/api/code/sessions/${encodeURIComponent(e.id)}?project=${encodeURIComponent(e.project || "")}`);
        code = code.filter((s) => s.id !== e.id);
      }
    } catch (e) { toast(e.message, { error: true }); }
    busy = false;
    sel.clear();
    if (es.some((e) => e.kind === "code")) dispatchEvent(new Event("archive:code"));
    dispatchEvent(new Event("archive:changed"));
    paint();
  }

  function menu(keys, at) {
    const n = keys.length;
    ContextMenu.show(at, [
      n > 1 ? { heading: `${n} selected` } : null,
      { label: n > 1 ? `Restore ${n} items` : "Restore", key: "R", icon: ICON.restore, run: () => restore(keys) },
      { separator: true },
      { label: n > 1 ? `Delete ${n} items` : "Delete", key: "D", danger: true, icon: ICON.trash, run: () => remove(keys) },
    ], { label: "Archived item" });
  }

  // ---------------------------------------------------------------- page
  function paint() {
    if (!built) return;
    const es = entries(), total = allEntries().length;
    const keep = listEl.scrollTop;
    listEl.replaceChildren();
    listEl.dataset.layout = layout;
    const groups = new Map();
    for (const e of es) {
      const [k, label] = groupOf(e.at);
      if (!groups.has(k)) groups.set(k, { label, items: [] });
      groups.get(k).items.push(e);
    }
    for (const k of [...groups.keys()].sort()) {
      const g = groups.get(k);
      const sec = el("section", "arch-group");
      const h = el("h2", "arch-group-h");
      h.append(el("span", "arch-group-name", g.label), el("span", "arch-count", String(g.items.length)));
      const body = el("div", "arch-items");
      for (const e of g.items) body.append(layout === "grid" ? card(e) : row(e));
      sec.append(h, body);
      listEl.append(sec);
    }
    if (!es.length) {
      const q = searchEl.value.trim();
      listEl.append(el("p", "arch-none", total && (q || filter !== "all" || profile) ? "Nothing archived matches."
        : "Nothing archived yet. Right-click a chat and choose Archive to put it away without deleting it."));
    }
    filterEl.hidden = !codeOk;
    for (const b of filterEl.children) b.setAttribute("aria-checked", String(b.dataset.v === filter));
    paintProfiles();
    for (const b of viewEl.children) b.setAttribute("aria-checked", String(b.dataset.v === layout));
    countEl.textContent = String(total);
    countEl.hidden = !total;
    noteEl.textContent = es.length ? (es.length === total ? plural(total, "item") : `${es.length} of ${total}`) + (fine.matches ? ". Select several with ⌘-click or Shift-click." : "") : "";
    sel.paint();
    listEl.scrollTop = keep;
  }

  // the profile buttons, next to the layout switch: only with more than one profile, and not while showing
  // Code sessions (they have none). Picking a profile shows that profile's chats.
  function paintProfiles() {
    const ps = window.ChatList?.profiles?.() || [];
    if (profile && !ps.some((p) => p.id === profile)) profile = "";
    profEl.hidden = ps.length < 2 || filter === "code";
    if (profEl.hidden) return;
    const sig = ps.map((p) => p.id + "\t" + p.name).join("\n");
    if (profEl.dataset.sig !== sig) {
      profEl.replaceChildren();
      seg(profEl, [["", "All profiles"], ...ps.map((p) => [p.id, p.name])], "Profile", (v) => {
        profile = v; if (v) filter = "chat"; sel.clear(); paint();
      });
      profEl.dataset.sig = sig;
    }
    for (const b of profEl.children) b.setAttribute("aria-checked", String(b.dataset.v === profile));
  }

  function actions(e) {
    const tools = el("span", "arch-tools");
    for (const [icon, label, fn] of [[ICON.restore, "Restore", () => restore([keyOf(e)])], [ICON.trash, "Delete", () => remove([keyOf(e)])]]) {
      const b = el("button", "arch-act"); b.type = "button"; b.innerHTML = icon; b.dataset.tooltip = label; b.setAttribute("aria-label", `${label} "${e.title}"`);
      b.addEventListener("click", (ev) => { ev.preventDefault(); ev.stopPropagation(); fn(); });
      tools.append(b);
    }
    return tools;
  }
  function link(e) {
    const a = el("a", "arch-link", e.title);
    a.href = e.kind === "chat" ? "#c=" + e.id : "#code=" + e.id;
    return a;
  }
  const kindTag = (e) => { const t = el("span", `tag arch-kind arch-kind-${e.kind}`); t.insertAdjacentHTML("beforeend", e.kind === "chat" ? ICON.chat : ICON.code); t.append(e.kind === "chat" ? "Chat" : "Code"); return t; };
  const turnsText = (e) => (e.turns ? plural(e.turns, "message") : "");

  // list: title and a line of its words on the left, then what it is, how long, when; the tools get a column of their own
  function row(e) {
    const r = el("div", "arch-item arch-row");
    r.dataset.id = keyOf(e);
    const main = el("div", "arch-main");
    main.append(link(e));
    const sub = e.snippet || e.where;
    if (sub) main.append(el("span", "arch-snip", sub));
    const meta = el("span", "arch-meta");
    meta.append(kindTag(e));
    const facts = [e.kind === "code" ? e.where : turnsText(e), dateOf(e.at)].filter(Boolean);
    r.append(main, meta, el("span", "arch-when", facts.join(" · ")), actions(e));
    return r;
  }

  // grid: a card; what it is (a colored tag) on top, then its title and words; the footer holds when and the tools
  function card(e) {
    const c = el("div", "arch-item arch-card");
    c.dataset.id = keyOf(e);
    const t = el("h3", "arch-card-title"); t.append(link(e));
    c.append(kindTag(e), t);
    const snip = e.snippet || (e.kind === "code" ? e.where && `Code session in ${e.where}` : "");
    c.append(el("p", "arch-card-snip" + (snip ? "" : " empty"), snip || "No messages yet."));
    const foot = el("div", "arch-card-foot");
    const facts = el("span", "arch-card-facts");
    facts.append(el("span", "arch-when", [e.kind === "code" ? "" : turnsText(e), dateOf(e.at)].filter(Boolean).join(" · ")));
    foot.append(facts, actions(e));
    c.append(foot);
    return c;
  }

  function seg(parent, items, label, onPick) {
    parent.setAttribute("role", "radiogroup"); parent.setAttribute("aria-label", label);
    for (const [v, t, icon] of items) {
      const b = el("button", null, icon ? null : t); b.type = "button"; b.dataset.v = v; b.setAttribute("role", "radio");
      if (icon) { b.innerHTML = icon; b.dataset.tooltip = t; b.setAttribute("aria-label", t); }
      b.addEventListener("click", () => onPick(v));
      parent.append(b);
    }
  }

  function build() {
    root = document.getElementById("view-archive");
    if (!root) return;
    const page = el("div", "arch-page");
    page.setAttribute("aria-labelledby", "archTitle");
    page.setAttribute("role", "region");

    const head = el("header", "arch-head");
    const back = el("a", "icon-btn arch-back"); back.href = "#"; back.setAttribute("aria-label", "Back"); back.dataset.tooltip = "Back"; back.innerHTML = ICON.back;
    back.addEventListener("click", (ev) => { ev.preventDefault(); close(); });
    const h1 = el("h1", "arch-title", "Archive"); h1.id = "archTitle";
    countEl = el("span", "arch-count arch-total");
    head.append(back, h1, countEl);

    const bar = el("div", "arch-bar");
    const sw = el("label", "arch-search");
    sw.insertAdjacentHTML("beforeend", ICON.search);
    searchEl = el("input"); searchEl.type = "search"; searchEl.placeholder = "Search archive"; searchEl.autocomplete = "off";
    searchEl.setAttribute("aria-label", "Search archive");
    searchEl.addEventListener("input", paint);
    sw.append(searchEl);
    filterEl = el("div", "segmented arch-filter");
    seg(filterEl, [["all", "All"], ["chat", "Chats"], ["code", "Code"]], "Show", (v) => { filter = v; if (v !== "chat") profile = ""; paint(); });
    profEl = el("div", "segmented arch-profiles");
    profEl.hidden = true;
    viewEl = el("div", "segmented arch-view");
    seg(viewEl, [["list", "List view", ICON.list], ["grid", "Grid view", ICON.grid]], "Layout", (v) => {
      layout = v; try { localStorage.setItem("shiel.archiveView", v); } catch {}
      sel.clear(); paint();
    });
    const end = el("div", "arch-bar-end");   // the profile buttons and the layout switch share a row, at its end
    end.append(profEl, viewEl);
    bar.append(sw, filterEl, end);

    listEl = el("div", "arch-body");
    noteEl = el("p", "arch-note");
    noteEl.setAttribute("role", "status");
    page.append(head, bar, listEl, noteEl);
    root.replaceChildren(page);

    sel = RowSelect.create({ container: listEl, row: ".arch-item", onMenu: menu });
    listEl.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const keys = sel.ids();
      if (e.target.closest("input") || !keys.length) return;
      if (e.key.toLowerCase() === "r") { e.preventDefault(); restore(keys); }
      else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); remove(keys); }
    });
    addEventListener("keydown", (e) => {
      if (e.key === "Escape" && shown && !sel.size && !document.querySelector("dialog[open], .ctx-menu") && !e.defaultPrevented) close();
    });
    built = true;
  }

  async function loadCode() {
    try {
      const r = await api("GET", "/api/code/sessions?project=all");
      codeOk = true;
      code = (r.sessions || []).filter((s) => s.archived > 0);
    } catch { codeOk = false; code = []; }
  }
  async function loadDigest() {
    try { digest = (await api("GET", "/api/archive/chats")).chats || {}; } catch { digest = {}; }
  }

  // called by app.js when the route is #archive / leaves it
  async function show() {
    if (!built) build();
    if (!built) return;
    shown = true;
    searchEl.value = ""; filter = "all"; profile = "";
    paint();
    addEventListener("archive:changed", paint);
    // what the server has now, then the Code sessions (only if Code mode answers)
    await Promise.all([window.ChatList?.refresh?.(), loadCode(), loadDigest()]);
    if (shown) paint();
  }
  function hide() {
    if (!shown) return;
    shown = false;
    sel?.clear();
    removeEventListener("archive:changed", paint);
  }
  function open() { window.appShell?.closeDrawer?.(); window.nav("archive"); }
  function close() { window.nav.back(""); }

  document.getElementById("archiveBtn")?.addEventListener("click", open);
  window.Archive = { open, close, show, hide };
  if (location.hash === "#archive") show();    // loaded straight onto the page: the router ran before this file did
})();
