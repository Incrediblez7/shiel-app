// Privacy indicator: what stays on this computer and what goes outside, for the open chat or Code session.
// One icon button (#privacyTop) sits in the top strip, just before #newChatTop, in Chat and Code (hidden without
// shifting the strip in Image mode and on full pages such as Settings: privacy.css). Its icon is a lock (here), a
// globe (outside) or a question mark (unknown) for the summary, and its scope follows the mode. Pressing it opens a
// small popover under it (a bottom sheet on a phone) that lists, in plain words:
//   Chat   Model, Web search, Connectors
//   Code   Agent, Model, Web search, Connectors, Sandbox
// The Details panel (panel-chat.js, panel-code.js) shows the same rows in its own "Privacy" section, built by
// Privacy.renderRows(scope) so the markup lives here only; panels repaint it on the "shiel:privacy" event.
// Each line says "Stays here", "Goes outside" or "Unknown". Unknown is shown when the page can't tell.
//
// Where the facts come from (all already in the page; nothing new on the server):
//   model      GET /api/models (the model's engine; "external" is another server Shiel can't place; `remote` marks
//              a connected provider's model, which goes outside and names `provider`) and the open
//              chat's model from the cached chat (app.js), else the account's default
//   web search the Search switch (Api.settings.defaults.web)
//   connectors Connectors.data.servers that are switched on; each one runs on this computer (a local program),
//              stays on your network (a private address) or goes outside (anything else)
//   Code       GET /api/code/sessions/<id>/environment for the agent, and "shiel:codestate" for the sandbox
//
//   window.Privacy = { facts(scope), renderRows(scope), foot, refresh(), mount() }
//   window event "shiel:privacy" (no detail): the facts may have changed; repaint any mounted rows
//
// Touch: acts on click only, closes on a click outside, Esc or the sheet's scrim; the list keeps its own scroll
// (privacy.css); a phone sheet follows a downward drag (sheetdrag.js).
(() => {
  "use strict";
  if (window.Privacy) return;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const SVG = {
    lock: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 017 0v2.5"/></svg>',
    globe: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>',
    help: '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.5a2.5 2.5 0 114.2 1.8c-.8.7-1.8 1.1-1.8 2.3M12 16.8v.01"/></svg>',
  };
  const TAG = { here: "Stays here", outside: "Goes outside", unknown: "Unknown" };
  const LABEL = { here: "On this computer", outside: "Uses the internet", unknown: "Privacy" };
  const FOOT = "Stays here means it never leaves this computer. Goes outside means it is sent over the internet.";
  const ICON = { here: SVG.lock, outside: SVG.globe, unknown: SVG.help };

  // ---------------------------------------------------------------- what the page knows
  const settings = () => window.Api?.settings || null;
  const isLocalPage = () => document.body.classList.contains("shiel-desktop") || ["localhost", "127.0.0.1", "::1", "[::1]"].includes(location.hostname);
  const thisMachine = () => (isLocalPage() ? "This computer" : "The computer running Shiel");
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;

  let models = null, modelsAt = 0, modelsBusy = null;        // GET /api/models
  let connectorsOk = false;                                    // Connectors.load() has answered
  const envBySid = new Map();                                  // Code session id -> { agent, label, model }
  let code = { sid: null, project: "", protection: null };    // the last "shiel:codestate"

  function loadModels(force) {
    if (modelsBusy) return modelsBusy;
    if (!force && models && Date.now() - modelsAt < 60000) return Promise.resolve();
    modelsBusy = window.Api.req("GET", "/api/models")
      .then((d) => { models = d && Array.isArray(d.models) ? d : null; modelsAt = Date.now(); })
      .catch(() => { models = null; })
      .finally(() => { modelsBusy = null; });
    return modelsBusy;
  }
  function loadConnectors() {
    if (!window.Connectors?.load) return Promise.resolve();
    return window.Connectors.load().then((d) => { connectorsOk = !!d && Array.isArray(d.servers); }).catch(() => { connectorsOk = false; });
  }
  function loadEnv(sid, project) {
    if (!sid || !window.Api) return Promise.resolve();
    const url = `/api/code/sessions/${encodeURIComponent(sid)}/environment?project=${encodeURIComponent(project || "")}`;
    return window.Api.req("GET", window.CodeRoute?.path(url) || url)
      .then((d) => { if (d?.session) envBySid.set(sid, { agent: d.session.agent || "", label: d.session.label || "", model: d.session.model || "" }); })
      .catch(() => {});
  }

  // where one connector runs
  function connectorWhere(s) {
    if (s.transport === "stdio" || s.stdio) return "here";
    let host = "";
    try { host = new URL(s.url).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return "unknown"; }
    if (!host) return "unknown";
    if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)) return "here";
    return "outside";   // a private network address is still another computer
  }
  function connectorNote(s) {
    if (s.transport === "stdio" || s.stdio) return "Runs on this computer";
    let host = "";
    try { host = new URL(s.url).hostname.replace(/^\[|\]$/g, "").toLowerCase(); } catch { return ""; }
    if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.endsWith(".local") || (host.includes(":") && /^(fe80|f[cd])/.test(host))) return "On your network";
    return "";
  }
  function connectorRow() {
    if (!connectorsOk) return { key: "connectors", label: "Connectors", value: "Unknown", state: "unknown", note: "Couldn't check which are switched on" };
    const on = (window.Connectors.data.servers || []).filter((s) => s && s.enabled);
    if (!on.length) return { key: "connectors", label: "Connectors", value: "None", state: "here", note: "" };
    const items = on.map((s) => ({ name: s.title || s.id || "Connector", state: connectorWhere(s), note: connectorNote(s) }));
    const state = items.some((i) => i.state === "outside") ? "outside" : items.some((i) => i.state === "unknown") ? "unknown" : "here";
    return { key: "connectors", label: "Connectors", value: plural(on.length, "connector") + " on", state, items,
      note: state === "outside" ? "What they need from your messages goes to them" : "" };
  }
  function webRow(scope) {
    if (scope === "code") return { key: "web", label: "Web search", value: "Available", state: "outside", note: "Searches and page reads go to the internet" };
    const s = settings();
    if (!s) return { key: "web", label: "Web search", value: "Unknown", state: "unknown", note: "" };
    return s.defaults?.web === false
      ? { key: "web", label: "Web search", value: "Off", state: "here", note: "" }
      : { key: "web", label: "Web search", value: "On", state: "outside", note: "Searches go to the internet" };
  }

  // Chat's model: the open chat's own, else the account's default, else the server's default
  function chatModel() {
    if (!models) return { key: "model", label: "Model", value: "Unknown", state: "unknown", note: "Couldn't check where it runs" };
    const id = window.appShell?.chatState?.().id;
    const own = id ? window.Api.readCache().docs?.[id]?.model : "";
    const want = [own, settings()?.defaults?.model, models.default];
    const m = want.map((w) => models.models.find((x) => x.id === w)).find(Boolean) || models.models[0];
    if (!m) return { key: "model", label: "Model", value: "Unknown", state: "unknown", note: "" };
    // a model from a connected provider (Admin > System > Providers) is another company's server, by name
    if (m.remote) return { key: "model", label: "Model", value: m.provider || "Its provider", state: "outside",
      note: `${m.name || m.id}: your messages are sent to ${m.provider || "the provider"}` };
    if (m.engine === "external") return { key: "model", label: "Model", value: "Another server", state: "unknown", note: "Shiel can't tell if it runs on this computer" };
    return { key: "model", label: "Model", value: thisMachine(), state: "here", note: m.name || "" };
  }

  // Code: which agent, and so where the model is
  const LOCAL_AGENTS = new Set(["native", "qwen", "qwen-acp", "opencode"]);
  function codeRows() {
    const env = envBySid.get(code.sid) || null;
    const name = env?.agent || (!code.sid ? localStorage.getItem("code.agent") || "" : "");
    const label = env?.label || "";
    const rows = [];
    rows.push({ key: "agent", label: "Agent", value: label || name || "Set when the session starts", state: null, note: "" });
    if (name === "claude") rows.push({ key: "model", label: "Model", value: "Anthropic", state: "outside", note: "Claude Code sends your prompts and the code it reads to Anthropic" });
    else if (LOCAL_AGENTS.has(name)) rows.push({ key: "model", label: "Model", value: thisMachine(), state: "here", note: env?.model || "" });
    else rows.push({ key: "model", label: "Model", value: "Unknown", state: "unknown", note: name ? "Shiel can't tell where this agent's model runs" : "" });
    rows.push(webRow("code"), connectorRow());
    const pr = code.protection;
    if (code.sid && pr) rows.push({ key: "sandbox", label: "Sandbox", value: pr.on ? "Protected" : "Not protected", state: null,
      note: pr.on ? "Commands run in a sandbox that limits what they can reach" : "Only approval prompts limit what this agent can reach" });
    else if (!code.sid) rows.push({ key: "sandbox", label: "Sandbox", value: "Set when the session starts", state: null, note: "" });
    return rows;
  }

  function facts(scope) {
    const rows = scope === "code" ? codeRows() : [chatModel(), webRow("chat"), connectorRow()];
    const states = rows.map((r) => r.state).filter(Boolean);
    const summary = states.includes("outside") ? "outside" : states.includes("unknown") ? "unknown" : "here";
    return { title: scope === "code" ? "Privacy for this session" : "Privacy for this chat", rows, summary };
  }

  // ---------------------------------------------------------------- the strip button
  const pills = new Set();   // { btn, scope } (scope is read when used: the strip button follows the mode)
  function makePill(btn) {
    const rec = { btn, get scope() { return document.body.dataset.mode === "code" ? "code" : "chat"; } };
    pills.add(rec);
    btn.addEventListener("click", (e) => { e.preventDefault(); toggle(rec); });
    paint(rec);
    return rec;
  }
  function paint(rec) {
    const sum = facts(rec.scope).summary;
    const key = rec.scope + sum;
    if (rec.btn.dataset.state === sum && rec.btn.dataset.paint === key) return;
    rec.btn.dataset.state = sum;
    rec.btn.dataset.paint = key;
    rec.btn.innerHTML = ICON[sum];
    rec.btn.setAttribute("aria-label", "Privacy: " + LABEL[sum]);
  }
  function paintAll() {
    for (const r of [...pills]) { if (!r.btn.isConnected) { pills.delete(r); if (cur?.rec === r) closePop(); continue; } paint(r); }
    if (cur) render();
    dispatchEvent(new CustomEvent("shiel:privacy"));
  }

  // ---------------------------------------------------------------- the popover
  let cur = null;   // { rec, pop, scrim, off, undrag }
  function rowEl(r) {
    const row = el("div", "pv-row");
    const top = el("div", "pv-top");
    const text = el("div", "pv-text");
    text.append(el("span", "pv-label", r.label), el("span", "pv-value", r.value));
    top.append(text);
    if (r.state) top.append(el("span", "pv-tag " + r.state, TAG[r.state]));
    row.append(top);
    if (r.items) {
      const ul = el("ul", "pv-list");
      for (const i of r.items.slice(0, 6)) {
        const li = el("li", "pv-item");
        li.append(el("span", "pv-item-name", i.name));
        li.append(el("span", "pv-item-where " + i.state, i.note || TAG[i.state]));
        ul.append(li);
      }
      if (r.items.length > 6) ul.append(el("li", "pv-item pv-more", `and ${plural(r.items.length - 6, "more")}`));
      row.append(ul);
    }
    if (r.note) row.append(el("p", "pv-note", r.note));
    return row;
  }
  // the rows for one scope as a fragment (the popover and the Details panel both use it)
  function renderRows(scope) {
    const frag = document.createDocumentFragment();
    frag.append(...facts(scope).rows.map(rowEl));
    return frag;
  }
  function render() {
    if (!cur) return;
    const f = facts(cur.rec.scope);
    const body = cur.pop.querySelector(".pv-body");
    body.replaceChildren(renderRows(cur.rec.scope));
    cur.pop.querySelector(".pv-head").textContent = f.title;
    place();
  }
  function place() {
    if (!cur || cur.scrim) { if (cur) cur.pop.style.maxHeight = ""; return; }
    const { pop, rec } = cur;
    const r = rec.btn.getBoundingClientRect();
    const pad = 8, gap = 6;
    const vh = Math.min(innerHeight, window.visualViewport ? visualViewport.offsetTop + visualViewport.height : innerHeight);
    const above = r.top - pad - gap, below = vh - r.bottom - pad - gap;
    pop.style.maxHeight = "";
    const natural = pop.offsetHeight;
    const up = above >= natural || above >= below;
    const room = Math.max(160, up ? above : below);
    if (natural > room) pop.style.maxHeight = Math.round(room) + "px";
    const w = pop.offsetWidth, h = pop.offsetHeight;
    pop.style.top = Math.round(up ? Math.max(pad, r.top - h - gap) : Math.min(vh - h - pad, r.bottom + gap)) + "px";
    // the strip button sits at the right: line the popover's right edge up with the button's
    pop.style.left = Math.round(Math.max(pad, Math.min(r.right - w, innerWidth - w - pad))) + "px";
    window.Anim?.origin(pop, r, { up });
  }

  function toggle(rec) { if (cur?.rec === rec) closePop({ restoreFocus: true }); else openPop(rec); }
  function openPop(rec) {
    closePop();
    const phone = matchMedia("(max-width: 860px)").matches;
    const pop = el("div", "pop pill-menu pv-pop" + (phone ? " pill-sheet" : ""));
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Privacy");
    pop.tabIndex = -1;
    const head = el("div", "pill-menu-head pv-head");
    pop.append(head, el("div", "pv-body"));
    pop.append(el("p", "pv-foot", FOOT));
    let scrim = null;
    if (phone) { scrim = el("div", "pill-scrim"); scrim.addEventListener("click", () => closePop()); document.body.append(scrim); }
    document.body.append(pop);
    cur = { rec, pop, scrim, off: null, undrag: null };
    rec.btn.setAttribute("aria-expanded", "true");
    render();
    if (window.Anim) { Anim.enter(pop, phone ? "sheet" : "pop"); if (scrim) Anim.enter(scrim, "scrim"); }
    if (scrim && window.SheetDrag) cur.undrag = SheetDrag.attach(pop, { scrim, handle: ".pv-head", dismiss: (velocity, fromY) => closePop({ velocity, fromY }) });

    const w0 = innerWidth;
    const onClick = (e) => { if (!pop.contains(e.target) && !rec.btn.contains(e.target) && e.target !== scrim) closePop(); };
    const onKey = (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePop({ restoreFocus: true }); }
      else if (e.key === "Tab") closePop();
    };
    // a streaming reply scrolls and a phone keyboard resizes the window: the popover follows its pill, and closes
    // only when the window turns or the pill leaves the screen
    const follow = () => {
      if (!cur || cur.pop !== pop || scrim) return;
      const r = rec.btn.getBoundingClientRect();
      if (!r.width || r.bottom < 0 || r.top > innerHeight) closePop(); else place();
    };
    const onScroll = (e) => { if (!pop.contains(e.target)) follow(); };
    const onResize = () => { if (innerWidth !== w0) closePop(); else follow(); };
    addEventListener("click", onClick, true);
    addEventListener("keydown", onKey, true);
    addEventListener("scroll", onScroll, true);
    addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", follow);
    cur.off = () => {
      removeEventListener("click", onClick, true); removeEventListener("keydown", onKey, true);
      removeEventListener("scroll", onScroll, true); removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", follow);
    };
    if (!matchMedia("(pointer: coarse)").matches) pop.focus({ preventScroll: true });
    // fresh answers fill in as they arrive
    const sid = code.sid, project = code.project, scope = rec.scope;
    Promise.all([loadModels(true), loadConnectors(), scope === "code" ? loadEnv(sid, project) : null]).then(paintAll);
  }
  function closePop({ restoreFocus = false, velocity, fromY } = {}) {
    if (!cur) return;
    const { pop, scrim, off, undrag, rec } = cur;
    cur = null;
    off(); undrag?.();
    rec.btn.setAttribute("aria-expanded", "false");
    if (window.Anim) {
      Anim.leave(pop, scrim ? "sheet" : "pop", { then: () => pop.remove(), velocity, fromY });
      if (scrim) Anim.leave(scrim, "scrim", { then: () => scrim.remove(), velocity, fromY });
    } else { pop.remove(); scrim?.remove(); }
    if (restoreFocus && rec.btn.isConnected) rec.btn.focus({ preventScroll: true });
  }

  // ---------------------------------------------------------------- mounting
  function mount() {
    const btn = document.getElementById("privacyTop");
    if (btn && ![...pills].some((r) => r.btn === btn)) makePill(btn);
    paintAll();
  }

  window.Privacy = { facts, renderRows, foot: FOOT, refresh: paintAll, mount };

  addEventListener("shiel:codestate", (e) => {
    const d = e.detail || {};
    const changed = d.sid !== code.sid;
    code = { sid: d.sid || null, project: d.project || "", protection: d.protection || null };
    if (changed && code.sid && !envBySid.has(code.sid)) loadEnv(code.sid, code.project).then(paintAll);
    paintAll();
  });
  addEventListener("shiel:chatstate", () => paintAll());
  addEventListener("modechange", () => { closePop(); paintAll(); });
  addEventListener("hashchange", () => { loadConnectors().then(paintAll); });
  window.Api?.onSettings(() => paintAll());

  mount();
  loadModels().then(paintAll);
  loadConnectors().then(paintAll);
})();
