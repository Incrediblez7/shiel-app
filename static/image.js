// Image mode: the installed image models (WAI-Illustrious SDXL, FLUX.2 klein, Krea 2 Turbo, drop-in checkpoints) through the
// server's render queue. Each model keeps its own settings (settings.image.per_model).
// Create (model, prompt, settings, LoRAs, live preview, queue) · Gallery · LoRAs (installed + Civitai).
// Also provides window.renderImageStep(step) so chat shows the model's generate_image calls inline.
(() => {
  "use strict";
  const root = document.getElementById("view-image");
  if (!root) return;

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
  const $ = (s, r = root) => r.querySelector(s);
  const toast = (t, o) => window.appShell?.toast ? window.appShell.toast(t, o) : console.log(t);
  async function api(method, path, body) {
    const init = { method, cache: "no-store", headers: {} };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
    let r;
    try { r = await fetch(path, init); } catch { throw new Error("Couldn't reach the server. Check your connection and try again."); }
    if (r.status === 401) {
      dispatchEvent(new Event("shiel:signedout"));
      throw Object.assign(new Error("You've been signed out."), { status: 401, signedOut: true });
    }
    let data = null;
    try { data = await r.json(); } catch {}
    if (!r.ok) throw Object.assign(new Error(data?.error || `The server returned ${r.status}.`), { status: r.status, data });
    return data;
  }
  const fmtSecs = (s) => s < 60 ? `${Math.max(1, Math.round(s))} s` : `${Math.floor(s / 60)} min ${String(Math.round(s % 60)).padStart(2, "0")} s`;
  const fmtSize = (b) => b > 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.round(b / 1e6)} MB`;
  const loraLabel = (n) => n.replace(/\.safetensors$/, "");
  const clip = (t, n = 48) => (t.length > n ? t.slice(0, n - 1).trimEnd() + "…" : t);   // native dropdown lists don't truncate
  const ICON = {
    x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    dice: '<svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="3"/><circle cx="9" cy="9" r="1.2" fill="currentColor"/><circle cx="15" cy="15" r="1.2" fill="currentColor"/><circle cx="15" cy="9" r="1.2" fill="currentColor"/><circle cx="9" cy="15" r="1.2" fill="currentColor"/></svg>',
    down: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>',
    left: '<svg viewBox="0 0 24 24"><path d="M15 6l-6 6 6 6"/></svg>',
    right: '<svg viewBox="0 0 24 24"><path d="M9 6l6 6-6 6"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>',
    reuse: '<svg viewBox="0 0 24 24"><path d="M4 12a8 8 0 0113.7-5.6L20 8.5M20 4v4.5h-4.5M20 12a8 8 0 01-13.7 5.6L4 15.5M4 20v-4.5h4.5"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    minus: '<svg viewBox="0 0 24 24"><path d="M5 12h14"/></svg>',
    open: '<svg viewBox="0 0 24 24"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7"/></svg>',
    pin: '<svg viewBox="0 0 24 24"><path d="M12 17v4M8 3h8l-1 6 3 3v2H6v-2l3-3z"/></svg>',
    stop: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>',
    snip: '<svg viewBox="0 0 24 24"><path d="M7 4h10a1 1 0 011 1v15l-6-3.5L6 20V5a1 1 0 011-1z"/></svg>',
    neg: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M8.5 12h7"/></svg>',
  };
  const iconBtn = (svg, label, onclick, cls = "", tooltip = label) => h("button", { type: "button", class: "icon-btn " + cls, ...(tooltip ? { "data-tooltip": tooltip } : {}), "aria-label": label, html: svg, onclick });
  // a pill that reads on the black stage and in the lightbox
  const stageBtn = (label, onclick, svg, extra = {}) => h("button", { type: "button", class: "stage-btn", onclick, ...extra },
    svg ? h("span", { class: "stage-btn-ico", "aria-hidden": "true", html: svg }) : null, label);

  // ---------------------------------------------------------------- state
  let cfg = null;            // /api/image/config
  let pickedSize = false;    // the user changed the shape since the last picture: the stage previews it
  function sizePicked() { pickedSize = true; renderStage(); }
  let s = null;              // the user's image settings (synced as settings.image)
  let snap = { jobs: [], downloads: [], avg_step_s: 3.8 };
  let tab = "create";
  let gallery = { items: [], more: true, loaded: false, loading: false, total: 0, late: [] };
  let viewing = null;        // gallery item shown in the lightbox
  let lastStage = null;      // job shown on the stage
  let started = false;
  let ctl = {};              // the Create view's nodes (stage, queue, controls, fields), rebuilt by buildCreate

  const SYNC_KEYS = ["width", "height", "steps", "cfg", "sampler", "scheduler", "negative", "quality_tags", "sfw", "seed", "loras", "prompt", "count", "fixedSeed", "model", "per_model", "characters", "charLayout"];
  const PER_MODEL = ["width", "height", "steps", "cfg", "sampler", "scheduler", "negative", "quality_tags", "loras"];
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));
  // the model the settings are for, and the installed LoRAs that fit it
  const mdl = () => cfg.models?.find((m) => m.id === s?.model) || cfg.model;
  const fitLoras = () => cfg.loras.filter((l) => !mdl().lora_family || l.family === mdl().lora_family);
  function loadSettings() {
    const fromServer = window.Api?.settings?.image;
    let local = {};
    try { local = JSON.parse(localStorage.getItem("shiel.image.v1")) || {}; } catch {}
    // cfg.settings: the server's view of the current model's values (over its defaults)
    s = Object.assign({ prompt: "", count: 1, fixedSeed: false, characters: [], charLayout: "auto" }, cfg.defaults, local, fromServer || {}, cfg.settings || {});
    if (!cfg.models?.some((m) => m.id === s.model)) s.model = cfg.model.id;
    hook("configLoaded", cfg, s);
    cleanLoras();
    s.characters = cleanChars(s.characters);
    s.charLayout = s.charLayout === "custom" ? "custom" : "auto";
  }
  // character prompts: up to 4, account-wide (not per model); anything malformed is dropped or defaulted
  const MAX_CHARS = 4;
  const GENDERS = [["girl", "Girl"], ["boy", "Boy"], ["other", "Other"]];
  function cleanChars(a) {
    if (!Array.isArray(a)) return [];
    return a.filter((c) => c && typeof c === "object").slice(0, MAX_CHARS).map((c) => ({
      gender: GENDERS.some(([g]) => g === c.gender) ? c.gender : "girl",
      prompt: typeof c.prompt === "string" ? c.prompt : "",
      negative: typeof c.negative === "string" ? c.negative : "",
      enabled: c.enabled !== false,
      position: /^[tmb][lcr]$/.test(c.position) ? c.position : "auto",
    }));
  }
  // where a character is drawn: "auto" or a 3x3 cell, row t|m|b + column l|c|r. s.charLayout picks which one applies to
  // all characters: "auto" ignores the stored cells (they're kept for when the user comes back to Custom), "custom" uses them.
  const CELL_ORDER = ["tl", "tc", "tr", "ml", "mc", "mr", "bl", "bc", "br"];
  const CELL_NAMES = { tl: "top left", tc: "top middle", tr: "top right", ml: "middle left", mc: "center", mr: "middle right", bl: "bottom left", bc: "bottom middle", br: "bottom right" };
  // first Custom use: enabled characters start where Auto draws them, left to right (2 in the same column would
  // share it, so 4 go ml, tc, bc, mr); later additions take the first free cell from FREE_ORDER
  const SEED_CELLS = [[], ["mc"], ["ml", "mr"], ["ml", "mc", "mr"], ["ml", "tc", "bc", "mr"]];
  const FREE_ORDER = ["mc", "ml", "mr", "tc", "bc", "tl", "tr", "bl", "br"];
  const effChars = (chars) => (chars || []).map((c) => (s.charLayout === "custom" ? c : Object.assign({}, c, { position: "auto" })));
  const effPos = (c) => (s.charLayout === "custom" ? c.position : "auto");
  // custom mode: give every enabled character without a cell one (returns true when something changed)
  function ensurePlaced() {
    if (s.charLayout !== "custom") return false;
    const on = s.characters.filter((c) => c.enabled), todo = on.filter((c) => c.position === "auto");
    if (!todo.length) return false;
    if (todo.length === on.length) { on.forEach((c, i) => (c.position = SEED_CELLS[on.length][i])); return true; }
    const taken = new Set(on.map((c) => c.position));
    for (const c of todo) { c.position = FREE_ORDER.find((k) => !taken.has(k)) || "mc"; taken.add(c.position); }
    return true;
  }
  // mirrors the server's region_layout (shiel/image/imagegen.py): one box {x0,y0,x1,y1} (0..1) per character, in list order
  function regionLayout(chars) {
    const n = chars.length, COL = { l: 0.2, c: 0.5, r: 0.8 }, OV = 0.06;
    const cx = chars.map((c, i) => (c.position && c.position !== "auto" ? COL[c.position[1]] : (i + 0.5) / n));
    const groups = [];   // characters sharing a column centre split it vertically
    chars.forEach((c, i) => {
      const g = groups.find((x) => Math.abs(x.cx - cx[i]) < 1e-6);
      if (g) g.idx.push(i); else groups.push({ cx: cx[i], idx: [i] });
    });
    groups.sort((a, b) => a.cx - b.cx);
    const boxes = new Array(n);
    groups.forEach((g, k) => {
      const lo = k ? (groups[k - 1].cx + g.cx) / 2 - OV : 0, hi = k < groups.length - 1 ? (g.cx + groups[k + 1].cx) / 2 + OV : 1;
      const x0 = Math.max(0, lo), x1 = Math.min(1, hi);
      const rowOf = (i) => "tmb".indexOf(chars[i].position && chars[i].position !== "auto" ? chars[i].position[0] : "m");
      const idx = g.idx.slice().sort((a, b) => rowOf(a) - rowOf(b) || a - b);
      idx.forEach((i, j) => {
        if (idx.length > 1) boxes[i] = { x0, x1, y0: j / idx.length, y1: (j + 1) / idx.length };
        else { const r = rowOf(i); boxes[i] = { x0, x1, y0: r === 2 ? 0.35 : 0, y1: r === 0 ? 0.65 : 1 }; }
      });
    });
    return boxes;
  }
  // does the current prompt use regional placement? (>= 2 enabled characters or an explicit position)
  function regionalActive(chars) {
    const on = (chars || []).filter((c) => c.enabled !== false);
    return on.length >= 2 || on.some((c) => c.position && c.position !== "auto");
  }
  function cleanLoras() {
    if (!Array.isArray(s.loras)) s.loras = [];
    const have = new Set(fitLoras().map((l) => l.name));
    s.loras = s.loras.filter((l) => have.has(l.name));
  }
  // another model: this one's values go to per_model, the other's come back (or its defaults)
  function switchModel(id, rebuild = true) {
    const m = cfg.models.find((x) => x.id === id);
    if (!m || id === s.model) return;
    const per = Object.assign({}, s.per_model || {});
    if (s.model) per[s.model] = pick(s, PER_MODEL);
    const mine = per[id] || {};
    delete per[id];
    Object.assign(s, pick(m.defaults, PER_MODEL), { loras: [] }, pick(mine, PER_MODEL), { model: id, per_model: per });
    cleanLoras();
    save();
    api("POST", "/api/image/warm", { model: id }).catch(() => {});
    setTimeout(() => checkEngine(), 900);   // after the settings have synced
    if (rebuild) { buildCreate(); if (tab === "loras") renderLoras(); }
  }
  // ---- extensions: a file listed in cfg.extensions (sent by the server only when it exists) is loaded once and
  // may add to the Create panel through window.ImageMode. Without one nothing below does anything.
  const hooks = {};   // settingsTop() -> node(s) above the settings groups; loraNote(lora) -> node | null; configLoaded(cfg, s)
  const hook = (name, ...a) => { try { return hooks[name]?.(...a); } catch (e) { console.error(e); } };
  // a fresh /api/image/config: keep the current model if the new config has it, else take that config's default
  async function reloadConfig() {
    const d = await api("GET", "/api/image/config");
    const prev = s.model;
    cfg = d;
    if (!cfg.models?.some((m) => m.id === prev)) {
      const m = cfg.models.find((x) => x.id === cfg.model.id) || cfg.model;
      const per = Object.assign({}, s.per_model || {});
      if (prev) per[prev] = pick(s, PER_MODEL);
      const mine = per[m.id] || {};
      delete per[m.id];
      Object.assign(s, pick(m.defaults || {}, PER_MODEL), { loras: [] }, pick(mine, PER_MODEL), { model: m.id, per_model: per });
    }
    hook("configLoaded", cfg, s);
    cleanLoras();
    save();
    buildCreate();
    if (tab === "loras") renderLoras();
  }
  function loadExtensions(list) {
    return Promise.all((Array.isArray(list) ? list : []).filter((f) => /^[\w.-]+\.(js|css)$/.test(f)).map((f) => new Promise((done) => {
      const css = f.endsWith(".css");
      const n = document.createElement(css ? "link" : "script");
      if (css) { n.rel = "stylesheet"; n.href = f; } else n.src = f;
      n.onload = n.onerror = () => done();
      document.head.append(n);
    })));
  }
  window.ImageMode = {
    h, api, toast, ICON, hooks, SYNC_KEYS, PER_MODEL, pick, save, reloadConfig,
    get cfg() { return cfg; }, get s() { return s; },
    rebuild() { buildCreate(); if (tab === "loras") renderLoras(); },
  };

  let saveT = null;
  function save() {
    const out = {};
    for (const k of SYNC_KEYS) out[k] = s[k];
    try { localStorage.setItem("shiel.image.v1", JSON.stringify(out)); } catch {}
    clearTimeout(saveT);
    saveT = setTimeout(() => { try { window.Api?.setSettings?.({ image: out }); } catch {} }, 600);
  }

  // ---------------------------------------------------------------- layout
  root.innerHTML = "";
  // the section switch sits on the ground, first in the view: under the strip, in the centre column
  const tabs = h("nav", { class: "img-tabs segmented on-ground", "aria-label": "Image sections" },
    ["create", "gallery", "loras", "snippets"].map((t) => h("button", { type: "button", "data-tab": t, onclick: () => go(t) },
      { create: "Create", gallery: "Gallery", loras: "LoRAs", snippets: "Snippets" }[t])));
  const barMeta = h("p", { class: "img-bar-meta", hidden: true });
  const createEl = h("div", { class: "img-create", "data-panel": "create" });
  const galleryEl = h("div", { class: "img-gallery", "data-panel": "gallery", hidden: true });
  const lorasEl = h("div", { class: "img-loras", "data-panel": "loras", hidden: true });
  const snippetsEl = h("div", { class: "img-snippets", "data-panel": "snippets", hidden: true });
  const lightbox = h("div", { class: "img-lightbox", hidden: true, role: "dialog", "aria-modal": "true", "aria-label": "Image" });
  const bar = h("div", { class: "img-bar" }, tabs, barMeta);
  const shell = h("div", { class: "img-shell" }, bar, createEl, galleryEl, lorasEl, snippetsEl);
  root.append(shell, lightbox);
  createEl.append(h("p", { class: "img-loading", text: "Loading image settings…" }));
  document.body.dataset.imgSection = tab;   // the shell reads it before Image mode has loaded anything

  // ---------------------------------------------------------------- docking (wide screens)
  // On a wide screen Image mode uses the shell's slots like Chat and Code: the queue in the sidebar
  // (#drawerImage, in every section) and, in Create, the prompt, settings and Generate in the right panel (the
  // "image" side-panel provider below), leaving the stage alone in the middle. The section switch (.img-bar)
  // never moves: it is the first row of the view, under the strip. The same nodes move there and back (never
  // rebuilt), so references, handlers and live progress keep working. On a phone, and whenever a slot is
  // missing, they stay in the view: switch row, then the stage, queue, controls.
  const wide = matchMedia("(min-width: 861px)");
  let openStrip = null;   // the LoRA whose tray is open
  const scrubbedOnce = () => { try { return localStorage.getItem("shiel.image.loraScrubbed") === "1"; } catch { return false; } };
  let panelBody = null;                       // the side panel's container for Image, once it has mounted
  const panelNote = h("p", { class: "img-loading img-pane-note", text: "Loading image settings…" });
  const DOCK_SECTIONS = ["create"];           // sections whose controls live in the panel (the queue is docked in all of them)
  const byId = (id) => document.getElementById(id);

  function place() {
    const drawer = byId("drawerImage");
    const queueDocked = wide.matches && !!drawer;                                          // every section
    const ctlDocked = queueDocked && DOCK_SECTIONS.includes(tab) && !!panelBody;           // Create only
    const q = ctl.queue, c = ctl.controls;
    // a move drops focus: put it back
    const had = document.activeElement;
    const keep = had && had !== document.body && (q?.contains(had) || c?.contains(had)) ? had : null;
    if (queueDocked) { if (q && q.parentNode !== drawer) drawer.append(q); }
    else if (q && q.parentNode !== createEl) createEl.append(q);
    if (ctlDocked) { if (c && c.parentNode !== panelBody) panelBody.prepend(c); }
    else if (c && c.parentNode !== createEl) createEl.prepend(c);   // the original order inside Create: controls, stage, queue
    // .is-docked = the stacked fallback is off: the controls are in the panel and the queue in the sidebar
    createEl.classList.toggle("is-docked", queueDocked && ctlDocked);
    panelNote.hidden = !!c || !!panelNote.dataset.failed;
    if (keep && document.activeElement !== keep && keep.isConnected) keep.focus({ preventScroll: true });
  }
  wide.addEventListener("change", place);
  wide.addEventListener("change", () => renderActiveLoras());   // phones get drag strips, wider screens sliders
  wide.addEventListener("change", () => syncCharacters());      // phones get one-line strips, wider screens open rows

  const panelProvider = {
    title: "Image settings",
    mount(el) {
      panelBody = el;
      el.classList.add("img-pane");
      el.append(panelNote);
      place();
    },
    show() { place(); },
    hide() {},   // the nodes stay where they are: the shell hides and cross-fades their containers
  };
  let panelRegistered = false;
  function registerPanel() {
    if (panelRegistered || !window.SidePanel?.register) return;
    panelRegistered = true;
    window.SidePanel.register("image", panelProvider);
  }
  registerPanel();
  document.addEventListener("DOMContentLoaded", registerPanel, { once: true });
  addEventListener("load", registerPanel, { once: true });

  function go(t, sub) { nav("image" + (t === "create" ? "" : "/" + t) + (sub ? "/" + sub : "")); }

  function route() {
    const hsh = location.hash;
    if (!hsh.startsWith("#image")) return;
    const parts = hsh.slice(1).split("/");
    const t = ["gallery", "loras", "snippets", "view"].includes(parts[1]) ? parts[1] : "create";
    showTab(t === "view" ? "gallery" : t);
    if (t === "view" && parts[2]) openViewer(decodeURIComponent(parts[2]));
    else closeViewer(true);
  }

  function showTab(t) {
    tab = t;
    for (const b of tabs.querySelectorAll("button")) b.setAttribute("aria-current", String(b.dataset.tab === t));
    createEl.hidden = t !== "create"; galleryEl.hidden = t !== "gallery"; lorasEl.hidden = t !== "loras"; snippetsEl.hidden = t !== "snippets";
    barMeta.hidden = t !== "gallery";
    // the shell shows the Create panel (and the queue in the sidebar) by this
    document.body.dataset.imgSection = t;
    window.dispatchEvent(new CustomEvent("imagesection", { detail: { section: t } }));
    place();
    if (t === "gallery") { if (gallery.loaded) renderGallery(); else loadGallery(true); }   // images may have finished while away
    if (t === "loras") renderLoras();
    if (t === "snippets") renderSnippets();
  }
  // the Snippets tab is window.ImageSnippets' (image-snippets.js); "Add to prompt" lands in the main prompt
  function renderSnippets() {
    if (!cfg) return;
    if (!window.ImageSnippets?.render) {
      snippetsEl.replaceChildren(h("div", { class: "img-snippets-off" }, h("p", { text: "Snippets couldn't load." })));
      return;
    }
    window.ImageSnippets.render(snippetsEl, {
      style: mdl().prompt === "natural" ? "natural" : "tags",
      onUse: (text) => {
        go("create");
        ctl.showField?.("pos");
        selMemo.delete(ctl.prompt);   // append, not at an old caret
        insertSnippet(ctl.prompt, text);
        setTimeout(() => { if (tab === "create") ctl.prompt.focus({ preventScroll: true }); }, 60);
      },
    });
  }

  // ---------------------------------------------------------------- start (lazily, the first time Image mode opens)
  async function start() {
    if (started) return;
    started = true;
    delete panelNote.dataset.failed; panelNote.hidden = !!ctl.controls;
    try {
      cfg = await api("GET", "/api/image/config");
    } catch (e) {
      started = false;
      panelNote.dataset.failed = "1"; panelNote.hidden = true;   // the stage area says what went wrong
      createEl.innerHTML = "";
      if (/no image model is installed/i.test(e.message || "")) {
        createEl.append(h("div", { class: "img-empty" }, h("h2", { class: "title", text: "No image model yet" }),
          h("p", { text: "Image mode needs an image model on this computer. Run shiel setup (or open setup from Shiel Desktop) and choose one, then come back." }),
          h("button", { type: "button", class: "btn-ground", onclick: () => start() }, "Check again")));
        return;
      }
      createEl.append(h("div", { class: "img-empty img-failed" }, h("h2", { class: "title", text: "Image mode couldn't load" }), h("p", { text: e.message }),
        h("button", { type: "button", class: "btn-ground", onclick: () => start() }, "Try again")));
      return;
    }
    await loadExtensions(cfg.extensions);
    loadSettings();
    buildCreate();
    ensureStream();
    api("POST", "/api/image/warm", {}).catch(() => {});
    route();
  }
  window.addEventListener("modechange", (e) => {
    if (e.detail?.mode === "image") { start(); if (started && cfg) api("POST", "/api/image/warm", {}).catch(() => {}); }
  });
  addEventListener("hashchange", () => { if (location.hash.startsWith("#image")) { start(); route(); } });
  if (location.hash.startsWith("#image") || document.body.dataset.mode === "image") start();
  window.Api?.onSettings?.((st) => {
    // another device changed the image settings: take them unless the user is typing here
    if (!cfg || !s || !st?.image || document.activeElement?.closest?.("#view-image, .img-controls")) return;
    const before = JSON.stringify(s), model = s.model;
    Object.assign(s, st.image);
    s.characters = cleanChars(s.characters);
    s.charLayout = s.charLayout === "custom" ? "custom" : "auto";
    if (!cfg.models?.some((m) => m.id === s.model)) s.model = model;
    if (s.model !== model) buildCreate();
    else if (JSON.stringify(s) !== before) syncControls();
  });

  // ---------------------------------------------------------------- Create
  function buildCreate() {
    const scroller = panelBody?.closest(".sp-body"), scrolled = scroller?.scrollTop || 0;
    ctl.queue?.remove(); ctl.controls?.remove();   // they may be in the sidebar and the panel
    createEl.innerHTML = "";
    ctl = {};
    const m = mdl();
    const natural = m.prompt === "natural";
    // stage: the live preview / last image, always on black
    const stage = h("section", { class: "stage", "aria-label": "Current image" },
      h("div", { class: "stage-body" },
        h("div", { class: "stage-frame" },
          h("img", { class: "stage-img", alt: "", hidden: true }),
          h("div", { class: "stage-empty" },
            h("span", { class: "door live stage-door", "aria-hidden": "true" }),
            h("p", { class: "stage-hint", text: "Enter a prompt and click Generate. Live previews appear here as it renders." }),
            h("div", { class: "stage-offline", role: "note" },
              h("span", { class: "door off", "aria-hidden": "true" }),
              h("p", { class: "stage-offline-title", text: "Image engine unavailable" }),
              h("p", { class: "stage-offline-text", text: "New images can't start until it's running again. Your gallery and LoRAs work as usual." }),
              h("button", { type: "button", class: "btn-ground", onclick: (e) => checkEngine(e.currentTarget) }, h("span", { text: "Check again" })))),
          h("div", { class: "stage-bar", "aria-hidden": "true" }, h("span")))),
      h("div", { class: "stage-meta" },
        h("p", { class: "stage-status", role: "status" }),
        h("div", { class: "stage-actions" })));
    ctl.stage = stage;

    // prompt
    const prompt = h("textarea", { class: "img-prompt", rows: 2, "aria-label": "Prompt", spellcheck: natural ? "true" : "false",
      placeholder: natural ? "Describe the image you want to generate"
        : "1girl, café window, afternoon light, coffee cup, book" });
    // the prompt sits on the drafting table, right under the preview window
    stage.insertBefore(h("div", { class: "stage-prompt" }, prompt), stage.querySelector(".stage-meta"));
    prompt.value = s.prompt || "";
    prompt.addEventListener("input", () => { s.prompt = prompt.value; save(); updateGenerate(); });
    prompt.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); } });
    trackSelection(prompt);
    const countBtn = h("button", { type: "button", class: "pill menu-pill count", "aria-label": "How many images", "aria-haspopup": "listbox", "aria-expanded": "false",
      html: '<span class="menu-val">1 image</span><svg class="menu-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>' });
    const countMenu = window.appShell.pillMenu(countBtn, {
      heading: "Batch size",
      options: [1, 2, 3, 4, 6, 8].map((n) => ({ value: n, label: n === 1 ? "1 image" : `${n} images` })),
      value: s.count || 1,
      onSelect: (n) => { s.count = +n; save(); updateGenerate(); },
    });
    const genBtn = h("button", { type: "button", class: "btn primary gen", onclick: generate }, "Generate");
    const eta = h("p", { class: "gen-eta" });
    ctl.prompt = prompt; ctl.count = countMenu; ctl.gen = genBtn; ctl.eta = eta;

    // settings
    // shapes drawn to scale: the longest side of the largest size fills the box
    const maxSide = Math.max(...m.sizes.map(([, w, hh]) => Math.max(w, hh)));
    const sizeChips = h("div", { class: "shapes", role: "group", "aria-label": "Shape" },
      m.sizes.map(([name, w, hh]) => h("button", { type: "button", class: "shape-opt", "data-w": w, "data-h": hh, "data-name": name,
        "data-tooltip": `${name} · ${w}×${hh}`, "aria-label": `${name}, ${w} by ${hh}`, onclick: () => { s.width = w; s.height = hh; save(); syncControls(); sizePicked(); } },
        h("span", { class: "shape-box", "aria-hidden": "true" },
          h("span", { class: "shape", style: `width:${(100 * w / maxSide).toFixed(1)}%;height:${(100 * hh / maxSide).toFixed(1)}%` })))));
    const wIn = numInput("Width", 512, 2048, 64, () => s.width, (v) => { s.width = v; sizePicked(); });
    const hIn = numInput("Height", 512, 2048, 64, () => s.height, (v) => { s.height = v; sizePicked(); });
    const steps = slider("Steps", 1, m.max_steps || 60, 1, () => s.steps, (v) => (s.steps = v));
    const cfgS = slider("CFG", 1, m.max_cfg || 15, 0.5, () => s.cfg, (v) => { s.cfg = v; syncNegDim(); });
    const sampler = selectEl("Sampler", m.samplers || cfg.samplers, () => s.sampler, (v) => (s.sampler = v),
      (v) => samplerName(v) + (cost(v) > 1 ? ` (${cost(v)}× slower)` : ""));
    const scheduler = selectEl("Scheduler", cfg.schedulers, () => s.scheduler, (v) => (s.scheduler = v));
    const seedIn = h("input", { type: "number", class: "input num seed-in", min: 0, max: 4294967295, "aria-label": "Seed", inputmode: "numeric" });
    const seedFix = h("input", { type: "checkbox", class: "switch", "aria-label": "Use a fixed seed" });
    seedIn.addEventListener("change", () => { s.seed = Math.max(0, Math.floor(+seedIn.value || 0)); s.fixedSeed = true; save(); syncControls(); });
    seedFix.addEventListener("change", () => { s.fixedSeed = seedFix.checked; if (s.fixedSeed && (s.seed ?? -1) < 0) s.seed = rand(); save(); syncControls(); });
    const seedRow = h("div", { class: "fld seed" },
      h("div", { class: "fld-head" }, h("span", { class: "label", text: "Seed" }),
        h("label", { class: "seed-fix" }, h("span", { text: "Fixed" }), seedFix)),
      h("div", { class: "seed-line" }, seedIn,
        iconBtn(ICON.dice, "New random seed", () => { s.seed = rand(); s.fixedSeed = true; save(); syncControls(); }, "", "Random seed")));
    const neg = h("textarea", { class: "img-prompt img-neg", rows: 2, hidden: true, "aria-label": "Negative prompt", spellcheck: "false",
      placeholder: "What to keep out of the picture" });
    neg.value = s.negative || "";
    neg.addEventListener("input", () => { s.negative = neg.value; save(); syncNegSum(); });
    neg.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); } });
    trackSelection(neg);
    const qt = toggle("Add quality tags", `Appends “${cfg.quality_tags}”`, () => s.quality_tags, (v) => (s.quality_tags = v));
    const sfw = toggle("Filter explicit content", "Adds “nsfw” to the negative prompt", () => s.sfw, (v) => (s.sfw = v), "sfw-row");
    const reset = h("button", { type: "button", class: "link", onclick: () => {
      Object.assign(s, pick(m.defaults, PER_MODEL.filter((k) => k !== "loras")), { fixedSeed: false }); save(); syncControls(); toast(`Settings reset to ${m.name}’s defaults.`);
    } }, "Reset to defaults");
    // the negative prompt shares the prompt box under the preview: a Prompt / Negative switch picks the field
    const negNote = m.negative_needs_cfg ? "Used only when CFG is above 1." : "";
    const promptWrap = prompt.parentNode;
    const tabBtn = (key, label) => h("button", { type: "button", role: "tab", "data-k": key, text: label, onclick: () => showField(key) });
    const pTab = tabBtn("pos", "Prompt"), nTab = tabBtn("neg", "Negative");
    const hint = h("span", { class: "pm-hint" });
    const showField = (k) => {
      const isNeg = k === "neg";
      prompt.hidden = isNeg; neg.hidden = !isNeg;
      pTab.setAttribute("aria-selected", String(!isNeg)); nTab.setAttribute("aria-selected", String(isNeg));
      hint.textContent = isNeg ? negNote : "";
      (isNeg ? neg : prompt).focus({ preventScroll: true });
    };
    pTab.setAttribute("aria-selected", "true"); nTab.setAttribute("aria-selected", "false");
    promptWrap.prepend(h("div", { class: "pm-head" }, h("div", { class: "pm-tabs", role: "tablist", "aria-label": "Prompt field" }, pTab, nTab), hint));
    promptWrap.append(neg);
    const negWrap = promptWrap;   // .dim on it fades the negative field while CFG is 1
    ctl.negWrap = negWrap; ctl.negTab = nTab; ctl.showField = showField;
    // the snippet picker: for whichever of Prompt / Negative is showing
    const headSnip = snipBtn(() => (neg.hidden ? prompt : neg), () => (neg.hidden ? "prompt" : "negative"));
    promptWrap.querySelector(".pm-head").append(headSnip);
    promptWrap.classList.add("snip-host");
    const shapeName = h("span", { class: "fld-val" });
    ctl.sizeChips = sizeChips; ctl.wIn = wIn; ctl.hIn = hIn; ctl.steps = steps; ctl.cfgS = cfgS; ctl.shapeName = shapeName;
    ctl.sampler = sampler; ctl.scheduler = scheduler; ctl.seedIn = seedIn; ctl.seedFix = seedFix; ctl.neg = neg; ctl.qt = qt; ctl.sfw = sfw;

    const settings = section("settings", "Settings", matchMedia("(min-width: 861px)").matches,
      h("div", { class: "fld shape-fld" },
        h("div", { class: "fld-head" }, h("span", { class: "label", text: "Shape" }), shapeName),
        sizeChips,
        h("div", { class: "wh" }, wIn.el, h("span", { class: "times", "aria-hidden": "true", text: "×" }), hIn.el, h("span", { class: "mp" }))),
      h("div", { class: "fld-group" }, steps.el, cfgS.el),
      m.scheduler ? h("div", { class: "pair" }, sampler.el, scheduler.el) : sampler.el,
      seedRow,
      m.quality_tags || m.sfw_filter ? h("div", { class: "toggles" }, m.quality_tags ? qt.el : null, m.sfw_filter ? sfw.el : null) : null,
      h("div", { class: "reset-row" }, reset));
    ctl.settingsSum = settings.querySelector(".sum");
    ctl.mp = settings.querySelector(".mp");

    // LoRAs in use
    const loraList = h("div", { class: "lora-active" });
    const loraPick = h("select", { class: "lora-pick input", "aria-label": "Add a LoRA" });
    loraPick.addEventListener("change", () => {
      const name = loraPick.value; loraPick.value = "";
      if (!name || s.loras.some((l) => l.name === name)) return;
      const info = fitLoras().find((l) => l.name === name);
      s.loras.push({ name, weight: info?.weight ?? 1 });
      save(); renderActiveLoras();
    });
    const loras = section("loras", "LoRAs", true,
      h("div", { class: "lora-add" }, loraPick, h("button", { type: "button", class: "link", onclick: () => go("loras") }, "Browse LoRAs")), loraList);
    ctl.loraList = loraList; ctl.loraPick = loraPick; ctl.loraSum = loras.querySelector(".sum");

    // characters: up to 4 per-character prompts, above the model. Same shape as LoRAs: Add on top, then one flat row per
    // character (a one-line strip with a tray on phones), then Position.
    const charList = h("div", { class: "char-list" });
    const charAdd = h("button", { type: "button", class: "btn small char-add menu-pill", "aria-haspopup": "listbox", "aria-expanded": "false",
      html: `<span class="btn-ico" aria-hidden="true">${ICON.plus}</span>Add character<svg class="menu-chev" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6"/></svg>` });
    window.appShell.pillMenu(charAdd, { heading: "Add character", options: GENDERS.map(([value, label]) => ({ value, label })), value: "", onSelect: addCharacter });
    const characters = section("characters", "Characters", true, h("div", { class: "char-top" }, charAdd), charList, buildPlacement());
    ctl.charList = charList; ctl.charAdd = charAdd; ctl.charSum = characters.querySelector(".sum"); ctl.chars = [];
    charList.addEventListener("focusin", onCharFocus);

    // the model: a row that opens the list of installed models (just the row when there's only one)
    const modelLabel = h("span", { class: "row-val" }, h("span", { class: "img-model-name", text: m.name }),
      m.version ? h("span", { class: "model-ver", text: " " + m.version }) : null);
    let model;
    if ((cfg.models || []).length > 1) {
      const opts = h("div", { class: "model-list", role: "radiogroup", "aria-label": "Image model" },
        cfg.models.map((x) => h("button", { type: "button", class: "model-opt", role: "radio", "aria-checked": String(x.id === m.id),
          onclick: () => switchModel(x.id) },
          h("span", { class: "model-opt-text" },
            h("span", { class: "model-opt-top" }, h("span", { class: "img-model-name", text: x.name }),
              x.version ? h("span", { class: "model-ver", text: " " + x.version }) : null, h("span", { class: "tag", text: x.base })),
            x.about ? h("span", { class: "model-about", text: x.about }) : null,
            x.license ? h("span", { class: "model-about", text: x.license }) : null),
          h("span", { class: "radio", "aria-hidden": "true" }))));
      model = section("model", "Model", false, opts);
      const sum = model.querySelector(".sum");
      sum.replaceWith(h("span", { class: "sum model-sum" }, modelLabel, h("span", { class: "tag", text: m.base })));
    } else {
      model = h("div", { class: "sec-row model-row", title: [m.file, m.family && `${m.family} (${m.base})`].filter(Boolean).join("\n") },
        h("span", { class: "row-lbl", text: "Model" }), h("span", { class: "sum model-sum" }, modelLabel, h("span", { class: "tag", text: m.base })));
    }

    // queue
    const clearBtn = (label, body) => h("button", { type: "button", class: "btn small", onclick: () => api("POST", "/api/image/queue/clear", body).catch((e) => toast(e.message, { error: true })) }, label);
    const cancelWaiting = clearBtn("Cancel waiting", {}), clearFinished = clearBtn("Clear finished", { finished: true });
    const queue = h("section", { class: "queue", "aria-label": "Render queue" },
      h("div", { class: "queue-head" }, h("h2", { class: "queue-title", text: "Queue" }), h("span", { class: "queue-count" })),
      h("ol", { class: "queue-list" }),
      h("p", { class: "queue-empty", text: "Nothing waiting. Images you start here or in chat line up here." }),
      h("div", { class: "queue-tools" }, cancelWaiting, clearFinished));
    ctl.queue = queue; ctl.cancelWaiting = cancelWaiting; ctl.clearFinished = clearFinished;

    // the controls tile: prompt first, settings under it, Generate pinned to its foot
    const controls = h("section", { class: "img-controls", "aria-label": "Prompt and settings" },
      h("div", { class: "ctl-body" },
        hook("settingsTop"), characters, model, settings, loras),
      h("div", { class: "ctl-foot" },
        h("div", { class: "gen-row" }, h("span", { class: "count-wrap" }, countBtn), genBtn),
        eta));
    ctl.controls = controls;
    createEl.append(controls, stage, queue);
    place();
    syncControls();
    renderActiveLoras();
    renderQueue();
    renderStage();
    if (scroller && scrolled) scroller.scrollTop = scrolled;
  }

  const samplerName = (v) => ({ euler: "Euler", euler_ancestral: "Euler a", dpmpp_2m: "DPM++ 2M", dpmpp_2m_sde: "DPM++ 2M SDE",
    dpmpp_sde: "DPM++ SDE", dpmpp_3m_sde: "DPM++ 3M SDE", dpmpp_2s_ancestral: "DPM++ 2S a", uni_pc: "UniPC", ddim: "DDIM",
    heun: "Heun", lms: "LMS", lcm: "LCM", dpm_2: "DPM2", dpm_2_ancestral: "DPM2 a", er_sde: "ER-SDE" }[v] || v);
  const rand = () => Math.floor(Math.random() * 4294967295);

  function numInput(label, min, max, step, get, set) {
    const i = h("input", { type: "number", class: "input num", min, max, step, "aria-label": label, inputmode: "numeric" });
    i.addEventListener("change", () => { let v = Math.round((+i.value || min) / step) * step; v = Math.min(max, Math.max(min, v)); set(v); save(); syncControls(); });
    return { el: i, sync: () => { i.value = get(); } };
  }
  function slider(label, min, max, step, get, set) {
    const r = h("input", { type: "range", min, max, step, "aria-label": label });
    const n = h("input", { type: "number", min, max, step, class: "input num", "aria-label": label, inputmode: "decimal" });
    const apply = (v) => { v = Math.min(max, Math.max(min, +v)); if (Number.isNaN(v)) return; set(v); save(); r.value = v; n.value = v; updateGenerate(); };
    r.addEventListener("input", () => apply(r.value));
    n.addEventListener("change", () => apply(n.value));
    return { el: h("div", { class: "slider-row" }, h("span", { class: "label", text: label }), r, n), sync: () => { r.value = get(); n.value = get(); } };
  }
  function selectEl(label, opts, get, set, name = (v) => v) {
    const sel = h("select", { class: "input", "aria-label": label }, opts.map((o) => h("option", { value: o }, name(o))));
    sel.addEventListener("change", () => { set(sel.value); save(); updateGenerate(); });
    return { el: h("label", { class: "fld" }, h("span", { class: "label", text: label }), sel), sync: () => { sel.value = get(); } };
  }
  function toggle(label, hint, get, set, cls = "") {
    const c = h("input", { type: "checkbox", class: "switch" });
    const row = h("label", { class: "switch-row img-toggle " + cls },
      h("span", { class: "switch-text" }, h("span", { class: "toggle-name", text: label }), h("span", { class: "field-hint", text: hint })), c);
    const mark = () => row.classList.toggle("off", !c.checked);
    c.addEventListener("change", () => { set(c.checked); save(); mark(); });
    return { el: row, sync: () => { c.checked = !!get(); mark(); } };
  }

  // a collapsible group of the controls tile; remembers whether it was open. A click on its summary springs the
  // height (Disclose, delegated); opening from code (a restore, a rebuild) stays instant.
  window.Disclose?.register(".img-controls .setup-sec");
  function section(key, title, openByDefault, ...body) {
    let open = openByDefault;
    try { const v = localStorage.getItem(`shiel.image.open.${key}`); if (v != null) open = v === "1"; } catch {}
    const d = h("details", { class: `setup-sec sec-${key}`, open: open || null },
      h("summary", {}, h("span", { class: "sec-row" },
        h("span", { class: "row-lbl", text: title }), h("span", { class: "sum" }),
        h("span", { class: "chev", "aria-hidden": "true", html: ICON.right }))),
      h("div", { class: "sec-body" }, ...body));
    d.addEventListener("toggle", () => { try { localStorage.setItem(`shiel.image.open.${key}`, d.open ? "1" : "0"); } catch {} });
    return d;
  }

  // negatives only run when CFG is above 1 on step-distilled models: fade the fields that won't be used
  function syncNegDim() {
    const dim = !!mdl().negative_needs_cfg && s.cfg <= 1;
    ctl.negWrap?.classList.toggle("dim", dim);
    ctl.charList?.classList.toggle("dim-neg", dim);
  }

  // ---- snippets: insert text into a prompt field
  const selMemo = new WeakMap();   // textarea -> [start, end] of its last selection (it loses it when the picker opens)
  function trackSelection(ta) {
    const keep = () => selMemo.set(ta, [ta.selectionStart, ta.selectionEnd]);
    for (const ev of ["select", "keyup", "click", "blur"]) ta.addEventListener(ev, keep);
  }
  // at the remembered caret (else the end), joined with ", " for tag models and a space for sentence models
  function insertSnippet(ta, text) {
    const natural = mdl().prompt === "natural";
    text = String(text || "").trim();
    if (natural) text = text.replace(/\s+$/, ""); else text = text.replace(/[\s,]+$/, "");
    if (!text || !ta) return;
    const val = ta.value, m = selMemo.get(ta);
    const a = m ? Math.min(m[0], val.length) : val.length, b = m ? Math.min(m[1], val.length) : val.length;
    const trimEnd = natural ? /\s+$/ : /[\s,]+$/, trimStart = natural ? /^\s+/ : /^[\s,]+/;
    const before = val.slice(0, a).replace(trimEnd, ""), after = val.slice(b).replace(trimStart, "");
    const sep = natural ? " " : ", ";
    const head = before + (before ? sep : "") + text + (after ? sep : "");
    ta.value = head + after;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(head.length, head.length);
    selMemo.set(ta, [head.length, head.length]);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  }
  // the small bookmark button on a prompt field; hidden until window.ImageSnippets exists
  function snipBtn(getTa, getField) {
    const b = iconBtn(ICON.snip, "Insert a snippet", () => {
      const ta = getTa();
      window.ImageSnippets?.picker(b, { field: getField(), current: () => ta.value, onPick: (text) => insertSnippet(ta, text) });
    }, "snip-btn", "Snippets");
    b.hidden = !window.ImageSnippets;
    if (b.hidden) addEventListener("load", () => { b.hidden = !window.ImageSnippets; }, { once: true });
    return b;
  }

  // ---- characters
  const negOpen = new WeakSet();   // characters whose (empty) negative field was opened (memory only)
  let openChar = null;             // phones: the character whose tray is open
  let charUid = 0;
  const cellOf = (key) => CELL_NAMES[key] || "auto";
  const genderName = (g) => GENDERS.find(([x]) => x === g)?.[1] || "Other";
  function charCountText() {
    const n = s.characters.length, on = s.characters.filter((c) => c.enabled).length;
    return !n ? "None" : on === n ? `${n} on` : `${on} of ${n} on`;
  }
  // Phones: Create is one scrolling column with Generate stuck to its foot, and on iOS the app shrinks to the part above
  // the keyboard (app.js) and undoes the page scroll iOS uses to show a field. So a character field that gets focus
  // is scrolled into view here, inside that column and above Generate, now and again as the keyboard settles.
  // Focus from code uses preventScroll so iOS doesn't push the whole page first.
  function focusField(ta) {
    if (!ta) return;
    ta.focus({ preventScroll: true });
    revealField(ta);
  }
  function revealField(ta) {
    if (wide.matches || document.activeElement !== ta) return;
    const sc = ta.closest(".img-create");
    if (!sc) return;
    const box = sc.getBoundingClientRect(), r = ta.getBoundingClientRect();
    const foot = sc.querySelector(".ctl-foot")?.getBoundingClientRect();
    const top = box.top + 8, bottom = Math.min(box.bottom, foot && foot.top > box.top ? foot.top : box.bottom) - 8;
    const room = Math.max(0, bottom - top);
    // the top of the field, and as much of it as fits
    const want = r.top < top ? r.top - top : r.bottom > bottom ? Math.min(r.bottom - bottom, r.top - top) : 0;
    if (Math.abs(want) < 1 || !room) return;
    sc.scrollTop += want;
  }
  let revealT = 0;
  function onCharFocus(e) {
    const ta = e.target;
    if (!ta.matches?.(".char-text") || wide.matches) return;
    clearTimeout(revealT);
    // after the keyboard has come up and app.js has resized the app (its animation is ~300 ms)
    const again = (n) => { revealField(ta); if (n) revealT = setTimeout(() => again(n - 1), 180); };
    requestAnimationFrame(() => again(3));
  }
  window.visualViewport?.addEventListener("resize", () => {
    const a = document.activeElement;
    if (a?.matches?.(".char-text")) { clearTimeout(revealT); revealT = setTimeout(() => revealField(a), 350); }
  });
  // character prompts grow with their text (up to the CSS max-height, then scroll)
  function growField(ta) {
    if (!ta.offsetParent) return;
    ta.style.height = "auto";
    ta.style.height = ta.scrollHeight + (ta.offsetHeight - ta.clientHeight) + "px";
  }
  function addCharacter(gender) {
    if (s.characters.length >= MAX_CHARS) return;
    const c = { gender: GENDERS.some(([g]) => g === gender) ? gender : "girl", prompt: "", negative: "", enabled: true, position: "auto" };
    s.characters.push(c);
    openChar = c;
    save(); syncCharacters(); updateGenerate();
    focusField(ctl.chars[s.characters.length - 1]?.prompt);
  }
  function removeCharacter(i) {
    if (ctl.laySel === s.characters[i]) ctl.laySel = null;
    if (openChar === s.characters[i]) openChar = null;
    s.characters.splice(i, 1);
    save(); syncCharacters(); updateGenerate();
    // keep focus in the list: the row now at this place, else Add
    (ctl.chars[Math.min(i, ctl.chars.length - 1)]?.home || ctl.charAdd).focus();
  }
  // row nodes are rebuilt only when the number of characters or the layout (rows / phone strips) changes;
  // otherwise values are updated in place
  function syncCharacters() {
    if (!ctl.charList) return;
    const n = s.characters.length, strips = !wide.matches;
    if (ensurePlaced()) save();
    if (ctl.chars.length !== n || ctl.charStrips !== strips) {
      ctl.charStrips = strips;
      ctl.charList.replaceChildren();
      ctl.chars = s.characters.map((_, i) => buildCharRow(i, strips));
      ctl.charList.append(...ctl.chars.map((c) => c.el));
      ctl.charList.classList.toggle("strips", strips);
    }
    if (!s.characters.includes(openChar)) openChar = null;
    const natural = mdl().prompt === "natural", custom = s.charLayout === "custom";
    s.characters.forEach((c, i) => {
      const k = ctl.chars[i];
      if (document.activeElement !== k.prompt) k.prompt.value = c.prompt;
      if (document.activeElement !== k.neg) k.neg.value = c.negative;
      k.prompt.placeholder = natural ? "A tall woman with red hair in a green coat" : "long hair, red dress, smiling";
      k.prompt.spellcheck = natural;
      k.on.checked = c.enabled;
      k.el.classList.toggle("off", !c.enabled);
      k.sync();
    });
    ctl.charAdd.disabled = n >= MAX_CHARS;
    const on = s.characters.filter((c) => c.enabled);
    ctl.charHint.hidden = !on.length || !(on.length >= 2 || custom);
    ctl.charHint.textContent = mdl().regional ? "Describe the interaction in the main prompt and each character's details here." : "This model places characters by prompt only.";
    ctl.charSum.textContent = charCountText();
    ctl.charList.classList.toggle("lay", custom);
    ctl.charPlace.hidden = !n;
    for (const b of ctl.charMode.children) b.setAttribute("aria-pressed", String(b.dataset.mode === s.charLayout));
    ctl.charLay.hidden = !custom || !on.length;
    if (custom && on.length) renderLayout();
  }
  // One character. Its gender is picked when it's added (Add character) and only named here. Wide screens: a head line
  // (C1 while Custom is on, gender, then Negative, Remove and on/off as icons) over the prompt. Phones: a one-line strip
  // (gender + the start of the prompt) and its switch; a tap opens the tray with the fields, and the same icons join the
  // strip while it's open.
  function buildCharRow(i, strip) {
    const label = `Character ${i + 1}`, cur = () => s.characters[i], uid = ++charUid;
    const on = h("input", { type: "checkbox", class: "switch", "aria-label": `Use character ${i + 1}` });
    on.addEventListener("change", () => { cur().enabled = on.checked; save(); syncCharacters(); updateGenerate(); });
    const field = (cls, aria, ph, key, snipField) => {
      const ta = h("textarea", { class: "input char-text " + cls, rows: 1, "aria-label": `${label} ${aria}`, placeholder: ph, spellcheck: "false" });
      ta.addEventListener("input", () => { cur()[key] = ta.value; save(); updateGenerate(); growField(ta); if (strip) { sync(); revealField(ta); } });
      ta.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); generate(); } });
      trackSelection(ta);
      const wrap = h("div", { class: "char-field snip-host " + cls + "-f" }, key === "negative" ? h("span", { class: "char-flabel", "aria-hidden": "true", text: "Negative" }) : null,
        ta, snipBtn(() => ta, () => snipField));
      return [ta, wrap];
    };
    const [prompt, promptF] = field("char-prompt", "prompt", "", "prompt", "character");
    const [neg, negF] = field("char-neg", "negative prompt", "What to keep off this character", "negative", "negative");
    // the negative field shows when it has text or was opened; the Negative icon opens it (and hides while it's open)
    const negBtn = iconBtn(ICON.neg, `Add negative prompt to character ${i + 1}`, () => { negOpen.add(cur()); sync(); focusField(neg); }, "char-ico char-negbtn", "Add negative");
    negBtn.setAttribute("aria-controls", `char-neg-${uid}`); negBtn.setAttribute("aria-expanded", "false");
    neg.id = `char-neg-${uid}`;
    neg.addEventListener("blur", () => { if (!neg.value.trim() && negOpen.has(cur())) { negOpen.delete(cur()); setTimeout(sync); } });
    const remove = iconBtn(ICON.trash, `Remove character ${i + 1}`, () => removeCharacter(i), "char-ico char-x", "Remove");
    const acts = h("div", { class: "char-acts" }, negBtn, remove);
    let el, home, bar, preview, tray, headName;
    if (strip) {
      preview = h("span", { class: "cs-text" });
      const name = h("span", { class: "cs-name" });
      bar = h("button", { type: "button", class: "cs-bar", "aria-expanded": "false", "aria-controls": `char-tray-${uid}` }, name, preview);
      bar.addEventListener("click", () => {
        const open = openChar !== cur();
        openChar = open ? cur() : null;
        ctl.animTray = true;   // a click: the trays spring open / shut
        try { for (const k of ctl.chars) k.sync(); } finally { ctl.animTray = false; }
        if (open) focusField(prompt);
      });
      tray = h("div", { class: "cs-tray", id: `char-tray-${uid}` }, promptF, negF);
      el = h("div", { class: "char-row cs", role: "group", "aria-label": label }, h("div", { class: "cs-line" }, bar, acts, on), tray);
      home = bar;
      bar.nameEl = name;
    } else {
      headName = h("span", { class: "char-name" });
      el = h("div", { class: "char-row", role: "group", "aria-label": label },
        h("div", { class: "char-head" }, h("span", { class: "char-label" }, h("span", { class: "char-num", text: `C${i + 1}` }), headName),
          h("span", { class: "grow" }), acts, on),
        promptF, negF);
      home = remove;
    }
    function sync() {
      const c = cur(); if (!c) return;
      const showNeg = !!c.negative.trim() || negOpen.has(c);
      negF.hidden = !showNeg; negBtn.hidden = showNeg; negBtn.setAttribute("aria-expanded", String(showNeg));
      if (!strip) headName.textContent = genderName(c.gender);
      if (strip) {
        const open = openChar === c;
        setTray(tray, open, ctl.animTray); acts.hidden = !open; bar.setAttribute("aria-expanded", String(open));
        bar.nameEl.textContent = (s.charLayout === "custom" ? `C${i + 1} ` : "") + genderName(c.gender);
        const t = c.prompt.trim();
        preview.textContent = t || "No prompt yet"; preview.classList.toggle("cs-empty", !t);   // not "empty": chat.css's global .empty is the full-view chat placeholder
        preview.hidden = open;   // the open tray shows the whole prompt
        bar.setAttribute("aria-label", `${label}, ${genderName(c.gender)}${c.enabled ? "" : ", off"}: ${t || "no prompt yet"}`);
      }
      requestAnimationFrame(() => { growField(prompt); growField(neg); });
    }
    return { el, home, prompt, neg, on, sync };
  }

  // ---- Position: Auto, or Custom (one 3x3 grid for all characters)
  const LAY_MSG = (c, i) => `C${i + 1}, ${c.gender}, ${cellOf(c.position)}`;
  function setMode(mode) {
    if (s.charLayout === mode) return;
    s.charLayout = mode; ctl.laySel = null;
    save(); syncCharacters(); updateGenerate();
  }
  function moveChar(c, cell, announce = true) {
    if (!/^[tmb][lcr]$/.test(cell) || c.position === cell) return;
    c.position = cell;
    save(); syncCharacters(); updateGenerate();
    const i = s.characters.indexOf(c);
    if (announce) ctl.layLive.textContent = `C${i + 1} moved to ${cellOf(cell)}`;
  }
  function selectChip(c) {
    ctl.laySel = ctl.laySel === c ? null : c;
    ctl.layFocus = c; renderLayout();
  }
  // the frame: image aspect ratio, 3x3 cells, a faint box per character (what regionLayout gives the server), chips on top
  // The grid is rebuilt on every change, so the chip that had focus (or ctl.layFocus) gets it back: focus must stay in
  // the controls or a settings echo from the server would overwrite the change (see Api.onSettings below).
  function renderLayout() {
    const frame = ctl.layFrame, on = s.characters.filter((c) => c.enabled);
    if (ctl.laySel && !on.includes(ctl.laySel)) ctl.laySel = null;
    const focusC = ctl.layFocus || ctl.layChips?.get(document.activeElement); ctl.layFocus = null;
    frame.style.setProperty("--lay-w", s.width); frame.style.setProperty("--lay-h", s.height);
    const boxes = h("div", { class: "lay-boxes", "aria-hidden": "true" });
    regionLayout(on).forEach((b, k) => boxes.append(h("div", { class: "lay-box" + (on[k] === ctl.laySel ? " sel" : ""),
      style: `left:${b.x0 * 100}%;top:${b.y0 * 100}%;width:${(b.x1 - b.x0) * 100}%;height:${(b.y1 - b.y0) * 100}%` })));
    const cells = h("div", { class: "lay-cells" });
    const chips = new Map();
    for (const key of CELL_ORDER) {
      const cell = h("div", { class: "lay-cell", "data-cell": key, "aria-hidden": "true" });
      cell.addEventListener("click", (e) => { if (e.target === cell && ctl.laySel) { const c = ctl.laySel; ctl.laySel = null; ctl.layFocus = c; moveChar(c, key); } });
      cells.append(cell);
    }
    on.forEach((c) => {
      const i = s.characters.indexOf(c), sel = ctl.laySel === c;
      const chip = h("button", { type: "button", class: "lay-chip" + (sel ? " sel" : ""), "aria-pressed": String(sel), "aria-label": LAY_MSG(c, i), text: `C${i + 1}` });
      chip.addEventListener("click", () => selectChip(c));
      chip.addEventListener("keydown", (e) => chipKey(e, c));
      chip.addEventListener("pointerdown", (e) => chipDrag(e, chip, c));
      cells.children[CELL_ORDER.indexOf(c.position)]?.append(chip);
      chips.set(chip, c);
    });
    ctl.layChips = chips;
    frame.replaceChildren(boxes, cells);
    ctl.layHelp.textContent = ctl.laySel ? `C${s.characters.indexOf(ctl.laySel) + 1} selected. Tap a cell, or use the arrow keys.` : "Tap a character, then a cell. Or drag.";
    if (focusC) [...chips].find(([, c]) => c === focusC)?.[0].focus({ preventScroll: true });
  }
  // with a chip selected: arrows move it one cell, Escape lets go
  function chipKey(e, c) {
    if (e.key === "Escape" && ctl.laySel) { e.preventDefault(); e.stopPropagation(); ctl.laySel = null; ctl.layFocus = c; renderLayout(); return; }
    if (ctl.laySel !== c) return;
    const d = { ArrowLeft: [0, -1], ArrowRight: [0, 1], ArrowUp: [-1, 0], ArrowDown: [1, 0] }[e.key];
    if (!d) return;
    e.preventDefault();
    const k = CELL_ORDER.indexOf(c.position), r = Math.max(0, Math.min(2, Math.floor(k / 3) + d[0])), col = Math.max(0, Math.min(2, (k % 3) + d[1]));
    if (CELL_ORDER[r * 3 + col] === c.position) return;
    ctl.layFocus = c; moveChar(c, CELL_ORDER[r * 3 + col]);
  }
  // pointer drag (mouse, touch, pen): the chip follows the pointer, the cell under it lights up, drop moves it (the grid is rebuilt
  // afterwards, so the click that follows a drag lands on a detached chip)
  function chipDrag(e, chip, c) {
    if (e.button > 0) return;
    const x0 = e.clientX, y0 = e.clientY;
    let moved = false, hot = null;
    const cellAt = (ev) => document.elementsFromPoint(ev.clientX, ev.clientY).find((el) => el.classList.contains("lay-cell"));
    chip.setPointerCapture(e.pointerId);
    const move = (ev) => {
      if (!moved && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 6) return;
      moved = true; chip.classList.add("drag");
      chip.style.transform = `translate(${ev.clientX - x0}px, ${ev.clientY - y0}px)`;
      const cell = cellAt(ev);
      if (cell !== hot) { hot?.classList.remove("hot"); hot = cell || null; hot?.classList.add("hot"); }
    };
    const end = (ev) => {
      chip.removeEventListener("pointermove", move); chip.removeEventListener("pointerup", end); chip.removeEventListener("pointercancel", end);
      hot?.classList.remove("hot");
      if (!moved) return;
      chip.classList.remove("drag"); chip.style.transform = "";
      const cell = ev.type === "pointerup" ? cellAt(ev) : null;
      ctl.laySel = null; ctl.layFocus = c;
      if (cell && cell.dataset.cell !== c.position) moveChar(c, cell.dataset.cell); else renderLayout();
    };
    chip.addEventListener("pointermove", move); chip.addEventListener("pointerup", end); chip.addEventListener("pointercancel", end);
  }
  // Position: Auto | Custom on one line; Custom shows the 3x3 frame right under it (no extra toggle to open it)
  function buildPlacement() {
    const mode = h("div", { class: "segmented char-mode", role: "group", "aria-label": "Character position" },
      [["auto", "Auto"], ["custom", "Custom"]].map(([m, text]) => h("button", { type: "button", "data-mode": m, "aria-pressed": "false", text, onclick: () => setMode(m) })));
    const frame = h("div", { class: "lay-frame" });
    const help = h("p", { class: "lay-help" });
    const live = h("p", { class: "sr-only", role: "status", "aria-live": "polite" });
    const hint = h("p", { class: "char-hint", hidden: true });
    const lay = h("div", { class: "char-lay", hidden: true }, frame, help);
    const place = h("div", { class: "char-place", hidden: true },
      h("div", { class: "char-place-row" }, h("span", { class: "label", text: "Position" }), mode), lay, hint, live);
    Object.assign(ctl, { charPlace: place, charMode: mode, charLay: lay, charHint: hint, layFrame: frame, layHelp: help, layLive: live, laySel: null });
    return place;
  }

  function syncNegSum() {
    ctl.negTab?.classList.toggle("has", !!(s.negative || "").trim());
  }

  function syncControls() {
    if (!ctl.prompt) return;
    if (document.activeElement !== ctl.prompt) ctl.prompt.value = s.prompt || "";
    if (document.activeElement !== ctl.neg) ctl.neg.value = s.negative || "";
    ctl.count.setValue(s.count || 1);
    for (const x of [ctl.wIn, ctl.hIn, ctl.steps, ctl.cfgS, ctl.sampler, ctl.scheduler, ctl.qt, ctl.sfw]) x.sync();
    let shape = "Custom";
    for (const b of ctl.sizeChips.children) {
      const on = +b.dataset.w === s.width && +b.dataset.h === s.height;
      b.setAttribute("aria-pressed", String(on));
      if (on) shape = b.dataset.name;
    }
    ctl.shapeName.textContent = shape;
    ctl.seedFix.checked = !!s.fixedSeed;
    ctl.seedIn.disabled = !s.fixedSeed;
    ctl.seedIn.value = s.fixedSeed && s.seed >= 0 ? s.seed : "";
    ctl.seedIn.placeholder = "Random";
    ctl.settingsSum.textContent = `${s.width}×${s.height} · ${s.steps} steps · CFG ${s.cfg}` + (mdl().kind === "flux2" ? "" : ` · ${samplerName(s.sampler)}`);
    syncNegDim();
    ctl.settingsSum.title = ctl.settingsSum.textContent;
    ctl.mp.textContent = `${((s.width * s.height) / 1e6).toFixed(1)} MP`;
    syncNegSum();
    renderActiveLoras();
    syncCharacters();
    updateGenerate();
  }

  function renderActiveLoras() {
    if (!ctl.loraList) return;
    ctl.loraList.innerHTML = "";
    const strips = !wide.matches;
    ctl.loraList.classList.toggle("strips", strips);
    for (const l of s.loras) {
      const info = fitLoras().find((x) => x.name === l.name) || {};
      const remove = () => { s.loras = s.loras.filter((x) => x !== l); if (openStrip === l.name) openStrip = null; save(); renderActiveLoras(); };
      const trig = (info.trigger_words || []).slice(0, 4).map((t) => h("button", { type: "button", class: "chip trig",
        "aria-label": `Add “${t}” to the prompt`, onclick: () => addToPrompt(t) }, h("span", { class: "trig-plus", "aria-hidden": "true", html: ICON.plus }), t));
      ctl.loraList.append(strips ? loraStrip(l, info, trig, remove) : loraRow(l, info, trig, remove));
      const note = hook("loraNote", info); if (note) ctl.loraList.append(note);
    }
    if (strips && s.loras.length && !scrubbedOnce())
      ctl.loraList.append(h("p", { class: "lora-hint", text: "Drag sideways to set the weight · tap for more" }));
    const fit = fitLoras(), fam = mdl().lora_label || "this model";
    // the picker above already says when there's nothing to add; only explain an empty list when it can't help
    if (!s.loras.length && !fit.length) ctl.loraList.append(h("p", { class: "lora-none", text: cfg.loras.length ? `None of your LoRAs are for ${fam}.` : "No LoRAs installed yet." }));
    ctl.loraList.hidden = !ctl.loraList.childElementCount;
    ctl.loraPick.innerHTML = "";
    ctl.loraPick.append(h("option", { value: "" }, fit.length ? "Add a LoRA…" : `No ${fam} LoRAs installed`));
    for (const l of fit) if (!s.loras.some((x) => x.name === l.name)) ctl.loraPick.append(h("option", { value: l.name, title: l.title || loraLabel(l.name) }, clip(l.title || loraLabel(l.name))));
    ctl.loraPick.disabled = !fit.length;
    ctl.loraSum.textContent = s.loras.length ? `${s.loras.length} in use` : fit.length ? "None" : "";
  }
  // wider screens: name · weight · remove on one line, the slider under it, then trigger words
  function loraRow(l, info, trig, remove) {
    const label = `${loraLabel(l.name)} weight`;
    const r = h("input", { type: "range", min: -2, max: 2, step: 0.05, value: l.weight, "aria-label": label });
    const n = h("input", { type: "number", class: "input num w", min: -2, max: 2, step: 0.05, value: (+l.weight).toFixed(2), "aria-label": label, inputmode: "decimal" });
    const apply = (v, from) => {
      v = Math.min(2, Math.max(-2, +v)); if (Number.isNaN(v)) return;
      l.weight = v; if (from !== r) r.value = v; if (from !== n) n.value = v.toFixed(2); save();
    };
    r.addEventListener("input", () => apply(r.value, r));
    n.addEventListener("change", () => apply(n.value, null));
    return h("div", { class: "lora-row" },
      h("span", { class: "lora-name", text: info.title || loraLabel(l.name), title: l.name }), n,
      iconBtn(ICON.x, `Remove ${loraLabel(l.name)}`, remove, "lora-x", "Remove"),
      r, trig.length ? h("div", { class: "trigs" }, trig) : null);
  }

  // Show or hide an inline tray (a character's prompt fields, a LoRA's steps). animate: a user's click, so the height
  // springs (Disclose); anything else (a re-sync, a rebuild) is instant. The state is logical: it flips at once while a
  // closing tray is still on screen, and a reversal continues from the current height.
  function setTray(tray, open, animate) {
    const D = window.Disclose, was = tray._open ?? !tray.hidden;
    tray._open = open;
    if (!D || !animate) { D?.cancel(tray); tray.hidden = !open; return; }
    if (was === open) return;
    if (open) { tray.hidden = false; D.open(tray); }
    else D.close(tray, () => { if (!tray._open) tray.hidden = true; });
  }

  // Phones: each LoRA is one bar that is its own slider. Its fill shows the weight on the -2…2 scale (the tick is 0);
  // drag sideways anywhere on it and the fill's edge follows the finger, catching at 0 and the LoRA's own default
  // weight. Vertical drags still scroll. A tap opens a tray with fine steps, reset and trigger words; remove is the × beside the bar.
  function loraStrip(l, info, trig, remove) {
    const name = info.title || loraLabel(l.name), def = info.weight ?? 1;
    const fmt = (v) => (v < 0 ? "−" : "") + Math.abs(v).toFixed(2);
    const val = h("span", { class: "ls-val" });
    const bar = h("button", { type: "button", class: "ls-bar", "aria-expanded": String(openStrip === l.name) },
      h("span", { class: "ls-fill", "aria-hidden": "true" }), h("span", { class: "ls-name", text: name }), val);
    const num = h("input", { type: "number", class: "input num", min: -2, max: 2, step: 0.05, inputmode: "decimal", "aria-label": `${name} weight` });
    const show = () => {
      bar.style.setProperty("--pos", `${(l.weight + 2) * 25}%`);
      val.textContent = fmt(l.weight);
      if (document.activeElement !== num) num.value = l.weight.toFixed(2);
      bar.setAttribute("aria-label", `${name}, weight ${l.weight.toFixed(2)}`);
    };
    const set = (v, commit) => {
      v = Math.round(Math.min(2, Math.max(-2, +v)) * 20) / 20;
      if (Number.isNaN(v)) return;
      l.weight = v; show(); if (commit) save();
    };
    num.addEventListener("change", () => { set(num.value, true); num.value = l.weight.toFixed(2); });
    const tray = h("div", { class: "ls-tray", hidden: openStrip !== l.name },
      h("div", { class: "ls-step" },
        iconBtn(ICON.minus, `Lower ${name} weight`, () => set(l.weight - 0.05, true), "", "Lower"),
        num,
        iconBtn(ICON.plus, `Raise ${name} weight`, () => set(l.weight + 0.05, true), "", "Raise"),
        h("span", { class: "grow" }),
        h("button", { type: "button", class: "btn-quiet small", onclick: () => set(def, true) }, "Reset")),
      trig.length ? h("div", { class: "trigs" }, trig) : null);

    let st = null, dragged = false;
    bar.addEventListener("pointerdown", (e) => {
      dragged = false;
      if (e.button > 0) return;
      st = { x: e.clientX, y: e.clientY, w0: l.weight, id: e.pointerId, live: false, w: bar.clientWidth || 1, det: null };
    });
    bar.addEventListener("pointermove", (e) => {
      if (!st || e.pointerId !== st.id) return;
      const dx = e.clientX - st.x, dy = e.clientY - st.y;
      if (!st.live) {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        if (Math.abs(dy) > Math.abs(dx)) { st = null; return; }   // a scroll, not ours
        st.live = true; bar.setPointerCapture?.(e.pointerId); bar.classList.add("scrub");
      }
      let v = st.w0 + (dx / st.w) * 4;
      const det = [0, def].find((d) => Math.abs(v - d) < 0.08);
      if (det != null) { v = det; if (st.det !== det) navigator.vibrate?.(4); }
      st.det = det ?? null;
      set(v);
    });
    const end = () => {
      if (st?.live) {
        dragged = true; bar.classList.remove("scrub"); save();
        if (!scrubbedOnce()) { try { localStorage.setItem("shiel.image.loraScrubbed", "1"); } catch {} ctl.loraList.querySelector(".lora-hint")?.remove(); }
      }
      st = null;
    };
    bar.addEventListener("pointerup", end);
    bar.addEventListener("pointercancel", end);
    bar.addEventListener("click", () => {
      if (dragged) { dragged = false; return; }
      const open = bar.getAttribute("aria-expanded") !== "true";
      for (const b of ctl.loraList.querySelectorAll('.ls-bar[aria-expanded="true"]')) { b.setAttribute("aria-expanded", "false"); setTray(b.closest(".ls").querySelector(".ls-tray"), false, true); }
      bar.setAttribute("aria-expanded", String(open)); setTray(tray, open, true);
      openStrip = open ? l.name : null;
    });
    bar.addEventListener("keydown", (e) => {
      const step = { ArrowLeft: -0.05, ArrowDown: -0.05, ArrowRight: 0.05, ArrowUp: 0.05 }[e.key];
      if (step) { e.preventDefault(); set(l.weight + step, true); }
    });
    show();
    return h("div", { class: "ls" },
      h("div", { class: "ls-head" }, bar, iconBtn(ICON.x, `Remove ${name}`, remove, "ls-x", "Remove")), tray);
  }
  function addToPrompt(t) {
    const cur = (s.prompt || "").trim();
    if (cur.toLowerCase().split(/\s*,\s*/).includes(t.toLowerCase())) return;
    s.prompt = cur ? `${t}, ${cur}` : t;
    ctl.prompt.value = s.prompt; save(); updateGenerate();
  }

  // estimated seconds for one image at the current settings
  const cost = (sampler) => cfg?.sampler_cost?.[sampler] || 1;
  const modelOf = (id) => cfg.models?.find((m) => m.id === id) || cfg.model;
  const stepS = (id) => snap.step_s?.[id] || modelOf(id)?.step_s || 3.8;     // per step at 1280²
  const overhead = (id) => modelOf(id)?.overhead_s ?? 2.5;
  // seconds per step of a queued/running job (the server sends it for its size and sampler)
  const jobStepS = (j) => j.step_s || stepS(j.model) * (j.cost || 1) * (j.width * j.height) / 1638400;
  function estimate(p) {
    const px = (p.width * p.height) / (1280 * 1280);
    let regional = 1;   // conservative estimate for the shared scene and each full-image region
    const on = effChars((p.characters || []).filter((c) => c.enabled !== false));
    if (mdl().regional && regionalActive(on)) {
      regional = 1 + on.length;
    }
    return p.steps * stepS(s.model) * px * cost(p.sampler) * regional + overhead(s.model);
  }
  function queueSeconds() {
    let t = 0;
    for (const j of snap.jobs) {
      if (j.status === "running") t += Math.max(0, (j.steps - j.step)) * jobStepS(j) + overhead(j.model);
      else if (j.status === "queued") t += j.steps * jobStepS(j) + overhead(j.model);
    }
    return t + (snap.others_s ?? (snap.others || 0) * 70);
  }
  function updateGenerate() {
    if (!ctl.gen) return;
    const n = +s.count || 1;
    ctl.gen.disabled = !(s.prompt || "").trim() && !s.characters.some((c) => c.enabled);
    ctl.gen.textContent = n > 1 ? `Generate ${n}` : "Generate";
    const one = estimate(s), wait = queueSeconds();
    const shortcut = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent) ? "⌘↵" : "Ctrl+Enter";
    ctl.eta.textContent = cfg.online === false ? "The image engine isn't reachable right now." : `About ${fmtSecs(one * n)}${n > 1 ? ` for ${n}` : ""}` + (wait > 1 ? `, after ${fmtSecs(wait)} of queued work` : "") +
      (matchMedia("(pointer: coarse)").matches ? "." : `. ${shortcut} to generate.`);
  }

  async function generate() {
    const prompt = (s.prompt || "").trim();
    const characters = s.characters.filter((c) => c.enabled).map((c) => ({ gender: c.gender, prompt: c.prompt.trim(), negative: c.negative.trim(), enabled: true, position: effPos(c) }));
    if (!prompt && !characters.length) { ctl.prompt.focus(); return; }
    const params = { model: s.model, prompt, width: s.width, height: s.height, steps: s.steps, cfg: s.cfg, sampler: s.sampler, scheduler: s.scheduler,
      negative: s.negative, quality_tags: s.quality_tags, sfw: s.sfw, seed: s.fixedSeed ? s.seed : -1, loras: s.loras, characters };
    ctl.gen.disabled = true;
    try {
      const r = await api("POST", "/api/image/jobs", { params, count: +s.count || 1 });
      if (!s.fixedSeed) s.lastSeed = r.seed;
    } catch (e) { toast(e.message, { error: true }); }
    finally { updateGenerate(); }
  }

  // ---------------------------------------------------------------- live state from the server
  let streamCtl = null;
  async function follow() {
    let failures = 0;
    for (;;) {
      let dog = null;
      try {
        streamCtl = new AbortController();
        const ctl = streamCtl;
        const pet = () => { clearTimeout(dog); dog = setTimeout(() => ctl.abort(), 40000); };  // server pings every 15 s
        pet();
        const r = await fetch("/api/image/stream", { cache: "no-store", signal: ctl.signal });
        if (r.status === 401) { clearTimeout(dog); dispatchEvent(new Event("shiel:signedout")); return; }
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const reader = r.body.getReader(), dec = new TextDecoder();
        let buf = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          pet();
          failures = 0;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const block = buf.slice(0, i); buf = buf.slice(i + 2);
            const line = block.split("\n").find((l) => l.startsWith("data:"));
            if (line) { try { onSnapshot(JSON.parse(line.slice(5))); } catch (e) { console.error(e); } }
          }
        }
      } catch {}
      clearTimeout(dog);
      failures++;
      await new Promise((res) => { const t = setTimeout(res, Math.min(1000 * 2 ** Math.min(failures, 4), 15000)); wake = () => { clearTimeout(t); res(); }; });
    }
  }
  let wake = () => {};
  // phones drop connections in the background without telling us: start a fresh stream on return
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { streamCtl?.abort(); wake(); } });

  const seenDone = new Set();
  function onSnapshot(d) {
    const prevDl = snap.downloads || [];
    snap = d;
    for (const j of d.jobs) {
      if (j.status === "done" && j.image && !seenDone.has(j.id)) {
        seenDone.add(j.id);
        if (gallery.loaded) { if (addFinished(j) && tab === "gallery") renderGallery(); }
        else if (gallery.loading) gallery.late.push(j);   // the page being fetched may be from before it was saved
      }
    }
    // a LoRA finished downloading: refresh the installed list
    const finishedDl = (d.downloads || []).some((x) => x.status === "done" && prevDl.some((p) => p.id === x.id && p.status === "downloading"));
    if (finishedDl) refreshLoras();
    renderQueue(); renderStage(); updateGenerate();
    if (tab === "loras") renderDownloads();
    gotSnapshot = true;
    if (tiles.size) paintTiles();
  }

  function renderStage() {
    if (!ctl.stage) return;
    const running = snap.jobs.find((j) => j.status === "running");
    const recent = [...snap.jobs].reverse().find((j) => j.status === "done" && j.image);
    if (running || snap.jobs.some((x) => x.status === "queued")) pickedSize = false;
    const j = pickedSize ? null : running || (lastStage && snap.jobs.find((x) => x.id === lastStage.id && x.status !== "queued")) || recent;
    const img = $(".stage-img", ctl.stage), empty = $(".stage-empty", ctl.stage), bar = $(".stage-bar span", ctl.stage);
    const status = $(".stage-status", ctl.stage), actions = $(".stage-actions", ctl.stage);
    const frame = $(".stage-frame", ctl.stage);
    // the status line: plain text, or the lit doorway and a sweeping label while Shiel is drawing
    const say = (t, live) => status.replaceChildren(...(live
      ? [h("span", { class: "door live sm", "aria-hidden": "true" }), h("span", { class: "live-text on-stage", text: t })]
      : t ? [t] : []));
    ctl.stage.classList.toggle("is-empty", !j);
    ctl.stage.classList.toggle("offline", !j && cfg.online === false);
    if (!j) {
      img.hidden = true; empty.hidden = false; bar.style.width = "0"; frame.classList.remove("live");
      frame.style.aspectRatio = `${s.width} / ${s.height}`; frame.style.setProperty("--fr", s.width / s.height);
      say("");
      status.classList.remove("error");
      actions.innerHTML = ""; lastStage = null;
      return;
    }
    frame.style.aspectRatio = `${j.width} / ${j.height}`; frame.style.setProperty("--fr", j.width / j.height);
    const changedJob = lastStage?.id !== j.id;
    lastStage = j;
    empty.hidden = !!(j.preview_n || j.image) ? true : false;
    if (j.status === "running") {
      frame.classList.add("live");
      if (j.preview_n && img.dataset.n !== `${j.id}:${j.preview_n}`) swapImg(img, `/api/image/jobs/${j.id}/preview?n=${j.preview_n}`, `${j.id}:${j.preview_n}`);
      else if (!j.preview_n && changedJob) { img.hidden = true; empty.hidden = false; }
      const frac = j.phase === "sampling" ? j.step / j.steps : j.phase === "decoding" || j.phase === "saving" ? 1 : 0;
      bar.style.width = `${(frac * 100).toFixed(1)}%`;
      const left = Math.max(0, j.steps - j.step) * jobStepS(j) + 2;
      say({
        waiting_gpu: "Waiting for GPU access…",
        waiting_engine: "Waiting for the image engine…",
        loading: "Loading the model…",
        sampling: `Step ${j.step} of ${j.steps} · about ${fmtSecs(left)} left`,
        decoding: "Finishing…", saving: "Saving…",
      }[j.phase] || "Starting…", true);
      actions.innerHTML = "";
      actions.append(stageBtn("Cancel", () => api("POST", `/api/image/jobs/${j.id}/cancel`, {}).catch((e) => toast(e.message, { error: true })), ICON.stop));
    } else {
      frame.classList.remove("live");
      bar.style.width = "0";
      if (j.status === "done" && j.image) {
        const key = `img:${j.image.id}`;
        if (img.dataset.n !== key) swapImg(img, `/api/image/files/${j.image.id}.png`, key);
        say([modelOf(j.model)?.name, `${j.width}×${j.height}`, `seed ${j.seed}`, j.finished && j.started ? fmtSecs(j.finished - j.started) : ""].filter(Boolean).join(" · "));
        actions.innerHTML = "";
        actions.append(
          stageBtn("Open", () => go("view", j.image.id), ICON.open),
          stageBtn("Keep seed", () => { s.seed = j.seed; s.fixedSeed = true; save(); syncControls(); toast(`Seed ${j.seed} kept.`); }, ICON.pin),
          h("a", { class: "stage-btn icon-only", href: `/api/image/files/${j.image.id}.png?download=1`, download: `${j.image.id}.png`, "data-tooltip": "Download", "aria-label": "Download" },
            h("span", { class: "stage-btn-ico", "aria-hidden": "true", html: ICON.down })));
      } else {
        say(j.status === "error" ? (j.error || "The image failed.") : "Canceled.");
        status.classList.toggle("error", j.status === "error");
        actions.innerHTML = "";
        if (!j.preview_n) { img.hidden = true; empty.hidden = false; }
        return;
      }
    }
    status.classList.remove("error");
  }

  function swapImg(img, src, key) {
    const pre = new Image();
    pre.onload = () => { img.src = src; img.dataset.n = key; img.hidden = false; $(".stage-empty", ctl.stage).hidden = true; };
    pre.src = src;
    img.dataset.n = key;  // don't request the same frame twice
  }

  // the engine was unreachable when the config loaded: look again (a GET, it starts nothing)
  async function checkEngine(btn) {
    if (btn) { btn.disabled = true; btn.lastChild.textContent = "Checking…"; }
    try { const d = await api("GET", "/api/image/config"); cfg.online = d.online; }
    catch (e) { toast(e.message, { error: true }); }
    if (btn?.isConnected) { btn.disabled = false; btn.lastChild.textContent = "Check again"; }
    if (cfg.online === false && btn) toast("Still not reachable.");
    renderStage(); updateGenerate();
  }

  function renderQueue() {
    if (!ctl.queue) return;
    const list = $(".queue-list", ctl.queue);
    const jobs = [...snap.jobs].reverse();
    list.innerHTML = "";
    ctl.queue.classList.toggle("is-empty", !jobs.length && !snap.others);
    const waiting = jobs.filter((j) => j.status === "queued").length, active = jobs.some((j) => j.status === "running");
    $(".queue-count", ctl.queue).textContent = waiting ? `${waiting} waiting` : active ? "Running" : "";
    ctl.cancelWaiting.hidden = !waiting;
    ctl.clearFinished.hidden = !jobs.some((j) => ["done", "error", "cancelled"].includes(j.status));
    if (snap.others) list.append(h("li", { class: "q other" }, h("span", { class: "q-text", text: `${snap.others} image${snap.others > 1 ? "s" : ""} from another account ahead in line` })));
    for (const j of jobs) {
      const thumb = j.image ? h("img", { src: `/api/image/files/${j.image.id}.webp`, alt: "", loading: "lazy" })
        : j.status === "running" && j.preview_n ? h("img", { src: `/api/image/jobs/${j.id}/preview?n=${j.preview_n}`, alt: "" })
        : h("span", { class: "q-ph", style: `aspect-ratio:${j.width}/${j.height};${j.width >= j.height ? "width" : "height"}:56%` });
      const state = {
        queued: `Waiting · #${j.position}`, running: j.phase === "sampling" ? `Step ${j.step}/${j.steps}` : "Starting",
        done: "Done", error: "Failed", cancelled: "Canceled",
      }[j.status];
      const stateText = j.status === "error" ? `Failed: ${j.error}` : `${state} · ${j.width}×${j.height}${j.source === "chat" ? " · from chat" : ""}`;
      const li = h("li", { class: `q ${j.status}` },
        h("button", { type: "button", class: "q-thumb", "aria-label": j.image ? "Open image" : "Image not ready", disabled: !j.image || null,
          onclick: () => j.image && go("view", j.image.id) }, thumb,
          j.status === "running" && j.steps ? h("span", { class: "q-bar", "aria-hidden": "true" },
            h("span", { style: `width:${(100 * (j.phase === "sampling" ? j.step / j.steps : j.phase === "decoding" || j.phase === "saving" ? 1 : 0)).toFixed(1)}%` })) : null),
        h("div", { class: "q-text" },
          h("p", { class: "q-prompt", text: j.prompt, title: j.prompt }),
          h("p", { class: "q-state" + (j.status === "error" ? " error" : ""), title: stateText },
            j.status === "running" ? h("span", { class: "door live sm", "aria-hidden": "true" }) : null, stateText)),
        j.status === "queued" || j.status === "running"
          ? iconBtn(ICON.x, "Cancel", () => api("POST", `/api/image/jobs/${j.id}/cancel`, {}).catch((e) => toast(e.message, { error: true })), "q-x")
          : null);
      list.append(li);
    }
  }

  // ---------------------------------------------------------------- Gallery
  function addFinished(j) {
    if (gallery.items.some((x) => x.id === j.image.id)) return false;
    gallery.items.unshift({ id: j.image.id, width: j.image.w, height: j.image.h, prompt: j.prompt, seed: j.seed, loras: j.loras, created: j.finished, _partial: true });
    gallery.total++;
    return true;
  }
  async function loadGallery(reset) {
    if (gallery.loading) return;
    gallery.loading = true; gallery.late = [];
    if (reset) { gallery.items = []; gallery.more = true; }
    try {
      const before = !reset && gallery.items.length ? gallery.items[gallery.items.length - 1].id : "";
      const d = await api("GET", `/api/image/gallery?limit=60${before ? "&before=" + encodeURIComponent(before) : ""}`);
      gallery.items.push(...d.items.filter((x) => !gallery.items.some((y) => y.id === x.id)));
      gallery.more = d.more; gallery.total = d.total; gallery.free = d.free_gb; gallery.loaded = true;
      if (reset) for (const j of gallery.late) addFinished(j);
    } catch (e) { toast(e.message, { error: true }); }
    gallery.loading = false; gallery.late = [];
    renderGallery();
    if (viewing && viewing._pending && lbOpen()) { delete viewing._pending; openViewer(viewing.id); }
  }

  function renderGallery() {
    galleryEl.innerHTML = "";
    barMeta.replaceChildren(gallery.loaded ? `${gallery.total} image${gallery.total === 1 ? "" : "s"}` : "Loading…",
      gallery.loaded && gallery.free != null ? h("span", { class: "img-bar-disk", text: ` · ${gallery.free} GB free on disk` }) : "");
    if (gallery.loaded && !gallery.items.length) {
      galleryEl.append(h("div", { class: "img-empty gal-empty" },
        h("p", { class: "gal-empty-line" }, "No images yet. ", h("span", { class: "dim", text: "Images generated here or in chat appear here." })),
        h("button", { type: "button", class: "btn-ground", onclick: () => go("create") }, "Create an image")));
      return;
    }
    // justified rows: every picture in a row shares one height and keeps its own shape
    const grid = h("div", { class: "gal-grid" });
    for (const it of gallery.items) {
      const meta = [it.model_name, it.width && `${it.width}×${it.height}`, it.source === "chat" ? "from chat" : ""].filter(Boolean).join(" · ");
      grid.append(h("button", { type: "button", class: "gal-item", style: `--ar:${(it.width / it.height).toFixed(4)}`,
        "aria-label": `Open: ${it.prompt}`, onclick: () => go("view", it.id) },
        h("img", { src: `/api/image/files/${it.id}.webp`, alt: "", loading: "lazy", decoding: "async" }),
        h("span", { class: "gal-cap", "aria-hidden": "true" },
          h("span", { class: "gal-prompt", text: it.prompt || "" }),
          meta ? h("span", { class: "gal-meta", text: meta }) : null)));
    }
    galleryEl.append(grid);
    if (gallery.more) galleryEl.append(h("div", { class: "gal-more" }, h("button", { type: "button", class: "btn-ground-quiet", onclick: (e) => { e.currentTarget.disabled = true; e.currentTarget.textContent = "Loading…"; loadGallery(false); } }, "Load more")));
  }

  async function openViewer(id) {
    let it = gallery.items.find((x) => x.id === id);
    if (!it || it._partial) {
      try { it = Object.assign(it || {}, await api("GET", `/api/image/gallery/${encodeURIComponent(id)}`)); delete it._partial; }
      catch (e) { toast(e.message, { error: true }); return; }
    }
    viewing = it;
    // already showing a picture: this is a step to a neighbour (the new picture slides in from its side);
    // closed or mid-exit: the black stage fades in and the picture scales in like a dialog card
    const stepping = lbOpen(), idx0 = gallery.items.findIndex((x) => x.id === id);
    const fromSide = idx0 >= 0 && lbIdx >= 0 && idx0 < lbIdx ? "left" : "right";
    lbIdx = idx0; lbLeaving = false;
    if (!gallery.loaded && !gallery.loading) { it._pending = true; loadGallery(true); }
    else delete it._pending;
    const idx = gallery.items.findIndex((x) => x.id === id);
    const prev = idx > 0 ? gallery.items[idx - 1] : null, next = idx >= 0 && idx < gallery.items.length - 1 ? gallery.items[idx + 1] : null;
    const itModel = cfg ? modelOf(it.model || "wai-illustrious-17") : null;   // the deep link can arrive before the config
    const rows = [["Model", it.model_name || itModel?.name || ""], ["Size", `${it.width}×${it.height}`], ["Steps", it.steps], ["CFG", it.cfg],
      ["Sampler", ["flux2", "krea2"].includes(it.scheduler) ? samplerName(it.sampler) : `${samplerName(it.sampler)} · ${it.scheduler}`],
      ["Seed", it.seed], ["Duration", it.duration ? fmtSecs(it.duration) : ""], ["Created", it.created ? new Date(it.created * 1000).toLocaleString() : ""]];
    // made with the explicit-content filter off: say so, in the attention colour
    const unfiltered = it.sfw === false && itModel?.sfw_filter;
    const copyBtn = h("button", { type: "button", class: "btn", onclick: async () => { await copyText(it.prompt); copyBtn.textContent = "Copied"; } }, "Copy prompt");
    // Share (iOS: the share sheet offers Save Image; a Home Screen app can't rely on a download link). The file is
    // fetched while the viewer opens so the tap can share at once, inside its user gesture.
    const shareBtn = canShareFiles() ? shareButton(it) : null;
    lightbox.innerHTML = "";
    lightbox.append(
      h("div", { class: "lb-scrim", onclick: () => closeViewer() }),
      h("div", { class: "lb-main" },
        h("figure", { class: "lb-figure" },
          h("img", { src: `/api/image/files/${it.id}.png`, alt: it.prompt || "", style: `aspect-ratio:${it.width}/${it.height}` })),
        prev ? iconBtn(ICON.left, "Previous image", () => go("view", prev.id), "lb-btn lb-prev", "Previous") : null,
        next ? iconBtn(ICON.right, "Next image", () => go("view", next.id), "lb-btn lb-next", "Next") : null,
        iconBtn(ICON.x, "Close", () => closeViewer(), "lb-btn lb-close")),
      h("aside", { class: "lb-info", "aria-label": "Image details" },
        h("button", { type: "button", class: "btn lb-details-toggle", "aria-expanded": "false", onclick: (e) => {
          const open = e.currentTarget.getAttribute("aria-expanded") !== "true";
          e.currentTarget.setAttribute("aria-expanded", String(open));
          e.currentTarget.closest(".lb-info").classList.toggle("is-open", open);
        } }, "Image details"),
        h("div", { class: "lb-details" },
        h("p", { class: "lb-prompt", text: it.prompt }),
        unfiltered ? h("p", { class: "lb-flags" }, h("span", { class: "tag", text: "Explicit filter off" })) : null,
        it.negative ? h("div", { class: "lb-block" }, h("p", { class: "label", text: "Negative prompt" }), h("p", { class: "lb-neg", text: it.negative })) : null,
        h("dl", { class: "lb-params" }, rows.filter((r) => r[1] !== "" && r[1] != null).map(([k, v]) => h("div", { class: "lb-param" }, h("dt", { text: k }), h("dd", { text: String(v) })))),
        h("div", { class: "lb-block" }, h("p", { class: "label", text: (it.loras || []).length > 1 ? "LoRAs" : "LoRA" }),
          (it.loras || []).length
            ? h("div", { class: "lb-loras" }, it.loras.map((l) => h("span", { class: "chip lb-lora", title: l.name },
              h("span", { class: "lb-lora-name", text: cfg?.loras?.find((x) => x.name === l.name)?.title || l.title || loraLabel(l.name) }), h("span", { class: "lb-lora-w", text: String(l.weight) }))))
            : h("p", { class: "lb-none", text: "None" })),
        h("div", { class: "lb-actions" },
          h("button", { type: "button", class: "btn primary lb-use", onclick: () => reuse(it, true) }, "Use these settings"),
          h("div", { class: "btn-row" },
            h("button", { type: "button", class: "btn", onclick: () => reuse(it, false) }, "Use prompt only"),
            copyBtn,
            h("a", { class: "btn", href: `/api/image/files/${it.id}.png?download=1`, download: `${it.id}.png` }, h("span", { html: ICON.down, class: "btn-ico", "aria-hidden": "true" }), "Download"),
            shareBtn,
            h("button", { type: "button", class: "btn danger", onclick: () => del(it) }, "Delete"))))));
    // a phone's lightbox lives in the shell and is absolutely placed: iOS tints the status bar from a fixed element at
    // the top edge and doesn't change it back (see .scrim in app.css)
    const host = matchMedia("(max-width: 860px)").matches ? document.querySelector(".shell") || root : root;
    if (lightbox.parentNode !== host) host.append(lightbox);
    lightbox.hidden = false;
    setupViewerGestures($(".lb-figure", lightbox), prev, next);
    if (window.Anim) {
      const fig = $(".lb-figure", lightbox);
      if (stepping) Anim.enter(fig, "slideX", { dir: fromSide });
      else { Anim.enter(lightbox, "fade"); Anim.enter(fig, "modal"); }   // mid-exit: both spring back from where they were
    }
    document.body.classList.add("img-lb-open");
    $(".lb-close", lightbox)?.focus({ preventScroll: true });
  }
  function canShareFiles() {
    try { return !!(navigator.share && navigator.canShare?.({ files: [new File([""], "image.png", { type: "image/png" })] })); } catch { return false; }
  }
  function shareButton(it) {
    let file = null, pending = null;
    const load = () => pending ||= fetch(`/api/image/files/${it.id}.png`).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); })
      .then((b) => (file = new File([b], `${it.id}.png`, { type: "image/png" })));
    load().catch(() => { pending = null; });
    return h("button", { type: "button", class: "btn lb-share", onclick: async () => {
      try {
        const f = file || await load();
        if (navigator.canShare?.({ files: [f] })) await navigator.share({ files: [f] });
      } catch (e) { pending = null; if (e?.name !== "AbortError") toast("Couldn’t share this image", { error: true }); }
    } }, "Share");
  }
  // Keep gesture state local to the displayed image so navigating resets its zoom.
  function setupViewerGestures(figure, prev, next) {
    const img = $("img", figure), pointers = new Map();
    let scale = 1, x = 0, y = 0, start = null, pinch = null, multi = false;
    function draw() {
      const maxX = Math.max(0, (img.offsetWidth * scale - figure.clientWidth) / 2);
      const maxY = Math.max(0, (img.offsetHeight * scale - figure.clientHeight) / 2);
      x = Math.max(-maxX, Math.min(maxX, x)); y = Math.max(-maxY, Math.min(maxY, y));
      img.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    }
    // zoom so the point (px, py) of the screen stays under the same point of the picture
    function zoom(value, px, py) {
      const next = Math.max(1, Math.min(5, value)), r = figure.getBoundingClientRect();
      const fx = (px ?? r.left + r.width / 2) - (r.left + r.width / 2), fy = (py ?? r.top + r.height / 2) - (r.top + r.height / 2);
      x = fx - (fx - x) * next / scale; y = fy - (fy - y) * next / scale; scale = next; draw();
    }
    function distance() { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); }
    function mid() { const [a, b] = [...pointers.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }; }
    // a pinch keeps the picture point that was between the fingers under them as they move and spread
    function pinchTo() {
      const r = figure.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, m = mid();
      const next = Math.max(1, Math.min(5, pinch.scale * distance() / pinch.distance)), k = next / pinch.scale;
      scale = next;
      x = (m.x - cx) - (pinch.mid.x - cx - pinch.x) * k; y = (m.y - cy) - (pinch.mid.y - cy - pinch.y) * k; draw();
    }
    let lastTap = null;
    function doubleTap(point) {
      const r = img.getBoundingClientRect();
      img.style.transition = matchMedia("(prefers-reduced-motion: reduce)").matches ? "" : "transform var(--dur-2) var(--ease)";
      setTimeout(() => { img.style.transition = ""; }, 260);
      if (scale > 1) { x = y = 0; zoom(1); } else if (point.x >= r.left && point.x <= r.right && point.y >= r.top && point.y <= r.bottom) zoom(2.5, point.x, point.y);
    }
    figure.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "mouse") return;
      figure.setPointerCapture(e.pointerId); pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 1) { start = { x: e.clientX, y: e.clientY, panX: x, panY: y }; multi = false; }
      if (pointers.size === 2) { pinch = { distance: distance(), scale, x, y, mid: mid() }; multi = true; }
    });
    figure.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2 && pinch?.distance) pinchTo();
      else if (pointers.size === 1 && start && scale > 1) { x = start.panX + e.clientX - start.x; y = start.panY + e.clientY - start.y; draw(); }
    });
    function end(e) {
      if (!pointers.has(e.pointerId)) return;
      const point = pointers.get(e.pointerId); pointers.delete(e.pointerId);
      if (!pointers.size && !multi && start && e.type === "pointerup") {
        const dx = point.x - start.x, dy = point.y - start.y;
        if (Math.hypot(dx, dy) < 10) {   // a tap: a second one within 300ms and 24px toggles fit / 2.5×
          const now = performance.now();
          if (lastTap && now - lastTap.t < 300 && Math.hypot(point.x - lastTap.x, point.y - lastTap.y) < 24) { lastTap = null; doubleTap(point); }
          else lastTap = { t: now, x: point.x, y: point.y };
        } else if (scale === 1 && Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          const target = dx < 0 ? next : prev;
          if (target) go("view", target.id);
        }
      }
      if (pointers.size === 1) { const p = [...pointers.values()][0]; start = { ...p, panX: x, panY: y }; }
      if (!pointers.size) { start = null; pinch = null; }
    }
    figure.addEventListener("pointerup", end); figure.addEventListener("pointercancel", end);
    figure.addEventListener("wheel", (e) => {
      if (e.ctrlKey) { e.preventDefault(); zoom(scale * Math.exp(-e.deltaY * .01), e.clientX, e.clientY); }
      else if (scale > 1) { e.preventDefault(); x -= e.deltaX; y -= e.deltaY; draw(); }
    }, { passive: false });
    // Safari exposes trackpad pinch through gesture events rather than ctrl-wheel.
    let gestureScale = 1;
    figure.addEventListener("gesturestart", (e) => { e.preventDefault(); gestureScale = scale; });
    figure.addEventListener("gesturechange", (e) => { e.preventDefault(); zoom(gestureScale * e.scale, e.clientX, e.clientY); });
    figure.addEventListener("gestureend", (e) => e.preventDefault());
  }
  // A picture opened from a link outside Image mode (one made in a chat) closes back to where it was
  // opened: an installed app has no Back button to get there.
  let viewFrom = null;
  addEventListener("hashchange", (e) => {
    const from = new URL(e.oldURL).hash;
    if (location.hash.startsWith("#image/view/") && !from.startsWith("#image")) viewFrom = from || "#";
  });
  let lbLeaving = false, lbIdx = -1;   // lbIdx: gallery position shown, for the slide direction
  function lbOpen() { return !lightbox.hidden && !lbLeaving; }
  function closeViewer(fromRoute) {
    if (!lbOpen()) return;
    viewing = null;
    // the picture fades out in place; hiding and emptying wait for it, everything else runs now
    const hide = () => { lightbox.hidden = true; lightbox.innerHTML = ""; lbLeaving = false; lbIdx = -1; lightbox.inert = false; };
    if (window.Anim) {
      lbLeaving = true;
      const fig = $(".lb-figure", lightbox);
      if (fig) Anim.leave(fig, "modal", { then() {} });
      Anim.leave(lightbox, "fade", { then: hide });
    } else hide();
    document.body.classList.remove("img-lb-open");
    const back = viewFrom; viewFrom = null;
    if (fromRoute) return;
    if (back) nav(back.replace(/^#/, "")); else go("gallery");
  }
  addEventListener("keydown", (e) => {
    if (!lbOpen()) return;
    if (e.key === "Escape") { e.preventDefault(); closeViewer(); }
    if (e.key === "ArrowLeft") $(".lb-prev", lightbox)?.click();
    if (e.key === "ArrowRight") $(".lb-next", lightbox)?.click();
  });
  function reuse(it, all) {
    s.prompt = it.prompt;
    s.characters = cleanChars(it.characters);   // part of the prompt; images from before characters have none
    s.charLayout = s.characters.some((c) => c.position !== "auto") ? "custom" : "auto";
    if (all) {
      const want = it.model || "wai-illustrious-17";   // images from before models could be chosen
      if (want !== s.model) {
        if (cfg.models?.some((m) => m.id === want)) switchModel(want, false);
        else toast(`${it.model_name || "That image’s model"} isn’t installed; using ${mdl().name} instead.`);
      }
      Object.assign(s, { width: it.width, height: it.height, steps: it.steps, cfg: it.cfg, sampler: it.sampler,
        negative: it.negative, quality_tags: it.quality_tags, sfw: it.sfw, seed: it.seed, fixedSeed: true },
        it.scheduler && !["flux2", "krea2"].includes(it.scheduler) ? { scheduler: it.scheduler } : {});
      const have = new Set(fitLoras().map((l) => l.name));
      s.loras = (it.loras || []).filter((l) => have.has(l.name));
      if ((it.loras || []).length > s.loras.length) toast("Some LoRAs from that image aren't installed anymore.");
    }
    save(); buildCreate(); go("create");
  }
  async function del(it) {
    if (!await Dialog.confirm("Delete this image? This can't be undone.", { ok: "Delete", danger: true })) return;
    try {
      await api("DELETE", `/api/image/gallery/${encodeURIComponent(it.id)}`);
      const i = gallery.items.findIndex((x) => x.id === it.id);
      const nextIt = gallery.items[i + 1] || gallery.items[i - 1];
      if (i >= 0) gallery.items.splice(i, 1);
      gallery.total = Math.max(0, gallery.total - 1);
      renderGallery();
      if (nextIt) go("view", nextIt.id); else closeViewer();
      toast("Image deleted.");
    } catch (e) { toast(e.message, { error: true }); }
  }
  async function copyText(t) {
    try { await navigator.clipboard.writeText(t); }
    catch { const ta = h("textarea"); ta.value = t; document.body.append(ta); ta.select(); document.execCommand("copy"); ta.remove(); }
  }

  // ---------------------------------------------------------------- LoRAs
  let civ = { q: "", items: null, loading: false, nsfw: false };
  async function refreshLoras() {
    try {
      const d = await api("GET", "/api/image/loras");
      cfg.loras = d.loras;
      renderActiveLoras();
      if (tab === "loras") renderLoras();
    } catch {}
  }

  function renderLoras() {
    if (!cfg) return;
    lorasEl.innerHTML = "";
    const src = h("input", { type: "text", class: "input civ-src", placeholder: "Paste a civitai.com link or model ID", "aria-label": "Civitai link or model ID" });
    const addBtn = h("button", { type: "submit", class: "btn primary" }, "Download");
    const addForm = h("form", { class: "civ-add", onsubmit: async (e) => {
      e.preventDefault();
      const v = src.value.trim(); if (!v) return;
      addBtn.disabled = true;
      try { const d = await api("POST", "/api/image/loras", { source: v }); src.value = ""; if (d.already) { toast(d.had ? `${d.title} is already installed.` : `${d.title} added to your LoRAs.`); await refreshLoras(); } }
      catch (err) { toast(err.message, { error: true }); }
      addBtn.disabled = false;
    } }, src, addBtn);
    const q = h("input", { type: "search", class: "input", placeholder: "Or search Civitai for a character, style, or look", "aria-label": "Search Civitai", value: civ.q });
    const nsfw = h("label", { class: "civ-nsfw" }, h("input", { type: "checkbox", class: "switch", checked: civ.nsfw || null, onchange: (e) => { civ.nsfw = e.target.checked; } }), "Include NSFW results");
    const searchForm = h("form", { class: "civ-search", onsubmit: (e) => { e.preventDefault(); search(q.value); } }, q, h("button", { type: "submit", class: "btn" }, "Search"), nsfw);
    const installed = h("ul", { class: "lora-installed" });
    const fam = mdl().lora_family, famLabel = mdl().lora_label || "";
    for (const l of cfg.loras) {
      const fits = !fam || l.family === fam;
      const forLabel = cfg.lora_families?.[l.family] || l.base_model || "another model";
      const inUse = s.loras.some((x) => x.name === l.name);
      installed.append(h("li", { class: fits ? "" : "other-family" },
        l.preview ? h("img", { class: "li-thumb", src: `/api/image/loras/${encodeURIComponent(l.name)}/preview`, alt: "", loading: "lazy" }) : h("span", { class: "li-thumb lora-ph" }),
        h("div", { class: "li-text" },
          h("p", { class: "li-title" }, l.url ? h("a", { href: l.url, target: "_blank", rel: "noopener noreferrer", text: l.title }) : l.title),
          h("p", { class: "li-meta", text: [l.base_model, fmtSize(l.size)].filter(Boolean).join(" · ") }),
          l.trigger_words.length
            ? h("p", { class: "li-trigs" }, l.trigger_words.slice(0, 5).map((t) => h("span", { class: "tag", text: t })))
            : h("p", { class: "li-meta", text: "No trigger words listed" }),
          hook("loraNote", l)),
        h("div", { class: "li-actions" },
          fits ? h("button", { type: "button", class: "btn small", disabled: inUse || null, onclick: () => {
            s.loras.push({ name: l.name, weight: l.weight ?? 1 }); save(); renderActiveLoras(); go("create"); toast(`Now using ${l.title}.`);
          } }, inUse ? "In use" : "Use it")
            : h("span", { class: "for-other", text: `Made for ${forLabel}` }),
          iconBtn(ICON.trash, `Remove ${l.title}`, async () => {
            if (!await Dialog.confirm(`Remove “${l.title}”? You can download it again from Civitai later.`, { ok: "Remove", danger: true })) return;
            try { await api("DELETE", `/api/image/loras/${encodeURIComponent(l.name)}`); s.loras = s.loras.filter((x) => x.name !== l.name); save(); await refreshLoras(); toast("LoRA removed."); }
            catch (e) { toast(e.message, { error: true }); }
          }, "", "Remove"))));
    }
    lorasEl.append(h("div", { class: "loras-page" },
      h("section", { class: "lora-sec" },
        h("h2", { class: "title" }, "Find a LoRA"),
        h("p", { class: "lora-lead", text: `A LoRA is a small add-on that gives ${mdl().name} a particular style, character, or look. Search Civitai for ${famLabel || "compatible"} LoRAs, or paste a link to one.` + (cfg.civitai_key ? "" : " Some files need a Civitai API key; add one in Settings.") }),
        addForm, h("div", { class: "downloads", "aria-live": "polite" }), searchForm, h("div", { class: "civ-results" })),
      h("section", { class: "lora-sec" },
        h("h2", { class: "title" }, "Your LoRAs ", h("span", { class: "dim", text: String(cfg.loras.length) })),
        cfg.loras.length ? installed : h("p", { class: "lora-lead", text: "No LoRAs yet. Download one above to change the style or draw a specific character." }))));
    renderDownloads();
    renderCivitai();
  }

  const dlBar = (pct, label) => h("progress", { class: "img-progress", max: 100, value: pct.toFixed(0), "aria-label": label });
  function renderDownloads() {
    const box = $(".downloads", lorasEl);
    if (!box) return;
    box.innerHTML = "";
    for (const d of snap.downloads || []) {
      const pct = d.size ? Math.min(100, (100 * d.done_bytes) / d.size) : 0;
      box.append(h("div", { class: `dl-row ${d.status}` },
        h("div", { class: "dl-text" }, h("span", { class: "dl-title", text: d.title }),
          h("span", { class: "dl-meta", text: d.status === "downloading" ? `${Math.round(pct)}% · ${fmtSize(d.done_bytes)} of ${fmtSize(d.size)}` : d.status === "done" ? "Installed" : d.error })),
        d.status === "downloading" ? dlBar(pct, `Downloading ${d.title}`) :
          iconBtn(ICON.x, "Dismiss", () => api("DELETE", `/api/image/downloads/${d.id}`).catch(() => {}))));
    }
    // a search result that is downloading shows its progress on its card
    for (const card of lorasEl.querySelectorAll(".civ-card[data-url]")) {
      const d = (snap.downloads || []).find((x) => x.url === card.dataset.url && x.status === "downloading");
      const slot = card.querySelector(".civ-progress");
      slot.innerHTML = "";
      slot.hidden = !d;
      if (d) {
        const pct = d.size ? Math.min(100, (100 * d.done_bytes) / d.size) : 0;
        slot.append(dlBar(pct, `Downloading ${d.title}`));
        const b = card.querySelector(".civ-act .btn"); b.disabled = true; b.textContent = `Downloading · ${Math.round(pct)}%`;
      }
    }
  }

  async function search(q) {
    civ.q = q.trim(); if (!civ.q) return;
    civ.loading = true; renderCivitai();
    try { civ.items = (await api("GET", `/api/image/civitai/search?q=${encodeURIComponent(civ.q)}${civ.nsfw ? "&nsfw=1" : ""}&family=${encodeURIComponent(mdl().lora_family || "")}`)).items; }
    catch (e) { toast(e.message, { error: true }); civ.items = []; }
    civ.loading = false; renderCivitai();
  }
  function renderCivitai() {
    const box = $(".civ-results", lorasEl);
    if (!box) return;
    box.innerHTML = "";
    if (civ.loading) { box.append(h("p", { class: "civ-note" }, h("span", { class: "live-text", text: "Searching Civitai…" }))); return; }
    if (!civ.items) return;
    if (!civ.items.length) { box.append(h("p", { class: "civ-note", text: `No ${mdl().lora_label || "compatible"} LoRAs match “${civ.q}”. Try a shorter or different search.` })); return; }
    const installed = new Set(cfg.loras.map((l) => l.url));
    for (const r of civ.items) {
      const img = r.thumb ? h("img", { src: `/api/image/civitai/thumb?u=${encodeURIComponent(r.thumb)}`, alt: "", loading: "lazy" }) : h("span", { class: "lora-ph" });
      const have = installed.has(r.url);
      box.append(h("article", { class: "civ-card", "data-url": r.url },
        h("div", { class: "civ-thumb" }, img, r.nsfw ? h("span", { class: "tag signal civ-flag", text: "NSFW" }) : null,
          h("div", { class: "civ-progress", hidden: true })),
        h("div", { class: "civ-text" },
          h("p", { class: "li-title" }, h("a", { href: r.url, target: "_blank", rel: "noopener noreferrer", text: r.name })),
          h("p", { class: "li-meta", text: [r.base_model, r.version, r.downloads != null ? `${r.downloads.toLocaleString()} downloads` : ""].filter(Boolean).join(" · ") }),
          r.trigger_words.length ? h("p", { class: "li-trigs" }, r.trigger_words.slice(0, 4).map((t) => h("span", { class: "tag", text: t }))) : null),
        h("div", { class: "civ-act" },
          h("button", { type: "button", class: "btn small" + (have ? "" : " primary"), disabled: have || null, onclick: async (e) => {
            e.target.disabled = true;
            try { await api("POST", "/api/image/loras", { source: r.url }); } catch (err) { toast(err.message, { error: true }); e.target.disabled = false; }
          } }, have ? "Installed" : "Download"))));
    }
    renderDownloads();
  }

  // ---------------------------------------------------------------- chat: the model's generate_image steps
  window.renderImageStep = (st) => st.name === "queue_images" ? renderQueueStep(st)
    : st.name === "danbooru_prompt" ? renderPromptStep(st) : renderGenerateStep(st);

  // ---------------------------------------------------------------- the model's image skill in chat
  // danbooru_prompt: the tags, ready to copy or to take to Image mode.
  function renderPromptStep(st) {
    if (st.running || st.ok === false || !st.prompt) return null;   // the plain step row says what's happening
    const notes = [];
    if (st.changes?.length) notes.push(h("p", { class: "tag-step-note" }, "Corrected to Danbooru's names: ",
      st.changes.map((c) => `${c.from} → ${c.to}`).join(", ")));
    if (st.unknown?.length) notes.push(h("p", { class: "tag-step-note" }, "Not Danbooru tags: ", st.unknown.join(", ")));
    const copyBtn = h("button", { type: "button", class: "btn small", onclick: async () => {
      try { await navigator.clipboard.writeText(st.prompt); copyBtn.textContent = "Copied"; setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500); }
      catch { toast("Couldn't copy.", { error: true }); }
    } }, "Copy");
    return h("div", { class: "tag-step" },
      h("div", { class: "tag-step-head" }, h("span", { text: "Danbooru tags" }), h("span", { class: "tag-step-meta", text: st.summary || "" })),
      h("p", { class: "tag-step-text", text: st.prompt }), ...notes,
      h("div", { class: "tag-step-actions" }, copyBtn,
        h("button", { type: "button", class: "btn small", onclick: () => usePrompt(st.prompt) }, "Use in Image mode")));
  }

  function usePrompt(prompt) {
    if (s) { s.prompt = prompt; save(); syncControls(); }
    else {
      try { const l = JSON.parse(localStorage.getItem("shiel.image.v1")) || {}; l.prompt = prompt; localStorage.setItem("shiel.image.v1", JSON.stringify(l)); } catch {}
      const img = window.Api?.settings?.image;
      if (img && window.Api.setSettings) window.Api.setSettings({ image: { ...img, prompt } });
    }
    nav("image");
  }

  // queue_images: a tile per queued picture, live from the queue stream; pictures the queue has
  // forgotten (finished over half an hour ago, or after a restart) are looked up in the gallery.
  const tiles = new Map();          // job id -> Set of tile elements
  const resolved = new Map();       // job id -> {id, w, h} | null (not found)
  let gotSnapshot = false, lookupT = null;
  function renderQueueStep(st) {
    if (st.running || st.ok === false || !st.jobs?.length) return null;
    ensureStream();
    const grid = h("div", { class: "qstep" });
    for (const j of st.jobs) {
      const a = h("a", { class: "qstep-tile", "data-job": j.id, style: `aspect-ratio:${j.w}/${j.h}` });
      if (!tiles.has(j.id)) tiles.set(j.id, new Set());
      tiles.get(j.id).add(a);
      paintTile(a, j.id);
      grid.append(a);
    }
    return h("figure", { class: "img-step qsteps" }, grid, h("figcaption", {}, h("span", { text: st.summary || "" }),
      h("a", { href: "#image", class: "img-step-dl" }, "Open the queue")), loraLine(st.loras));
  }

  function paintTile(a, id) {
    const j = snap.jobs.find((x) => x.id === id);
    const im = j?.image || resolved.get(id);
    const key = im ? "img:" + im.id : j ? `${j.status}:${j.step}:${j.preview_n}:${j.position}` : resolved.has(id) ? "gone" : "wait";
    if (a.dataset.key === key) return;
    a.dataset.key = key;
    a.innerHTML = "";
    a.className = "qstep-tile";
    if (im) {
      a.href = `#image/view/${encodeURIComponent(im.id)}`;
      a.setAttribute("aria-label", "Open in gallery");
      a.append(h("img", { src: `/api/image/files/${im.id}.webp`, alt: "", loading: "lazy" }));
      return;
    }
    a.removeAttribute("href");
    if (j?.status === "running" && j.preview_n) a.append(h("img", { src: `/api/image/jobs/${j.id}/preview?n=${j.preview_n}`, alt: "" }));
    if (j?.status === "running" && j.steps) a.append(h("div", { class: "stage-bar" }, h("span", { style: `width:${(100 * (j.step || 0) / j.steps).toFixed(1)}%` })));
    const label = !j ? (resolved.has(id) ? "Not in the gallery" : "…")
      : j.status === "queued" ? `#${j.position}` : j.status === "running" ? (j.phase === "sampling" ? `${j.step}/${j.steps}` : "Starting")
      : j.status === "cancelled" ? "Canceled" : j.status === "error" ? "Failed" : "Saving";
    if (j && ["cancelled", "error"].includes(j.status)) a.classList.add("off");
    if (j?.error) a.title = j.error;
    a.append(h("span", { class: "qstep-label", text: label }));
  }

  function paintTiles() {
    const missing = [];
    for (const [id, set] of tiles) {
      for (const a of set) if (!a.isConnected) set.delete(a);
      if (!set.size) { tiles.delete(id); continue; }
      for (const a of set) paintTile(a, id);
      if (gotSnapshot && !resolved.has(id) && !snap.jobs.some((x) => x.id === id)) missing.push(id);
    }
    if (missing.length && !lookupT) lookupT = setTimeout(() => lookupJobs(missing), 50);
  }

  async function lookupJobs(ids) {
    try {
      const r = await api("GET", `/api/image/job-images?ids=${ids.slice(0, 40).map(encodeURIComponent).join(",")}`);
      for (const id of ids.slice(0, 40)) resolved.set(id, r.images?.[id] || null);
    } catch { for (const id of ids) resolved.set(id, null); }
    lookupT = null;
    paintTiles();
  }

  let streaming = false;
  function ensureStream() { if (!streaming) { streaming = true; setTimeout(follow, 0); } }

  window.refreshImageLoras = () => { if (cfg) refreshLoras(); };

  function renderGenerateStep(st) {
    const p = st.progress && typeof st.progress === "object" ? st.progress : null;
    const im = st.image;
    if (!im && !st.running && st.ok !== false) return null;
    if (st.ok === false && !im) return null;  // generic failed step row explains the error
    const fig = h("figure", { class: "img-step" + (st.running ? " live" : "") });
    if (im) {
      fig.style.setProperty("--ar", `${im.w} / ${im.h}`); fig.style.setProperty("--arn", im.w / im.h);
      fig.append(h("a", { href: `#image/view/${encodeURIComponent(im.id)}`, class: "img-step-link", "aria-label": "Open in gallery" },
        h("img", { src: `/api/image/files/${im.id}.webp`, srcset: `/api/image/files/${im.id}.webp 512w, /api/image/files/${im.id}.png 1280w`,
          sizes: "(max-width: 700px) 90vw, 30rem", alt: st.args?.prompt || "Generated image", loading: "lazy" })));
      fig.append(h("figcaption", {}, h("span", { text: st.summary || `${im.w}×${im.h}` }),
        h("a", { href: `/api/image/files/${im.id}.png?download=1`, download: `${im.id}.png`, class: "img-step-dl" }, "Download")),
        loraLine(st.loras));
      return fig;
    }
    const sj = p && snapJob(p.job);
    const w = p?.w || sj?.width || 1, hh = p?.h || sj?.height || 1;
    fig.style.setProperty("--ar", `${w} / ${hh}`); fig.style.setProperty("--arn", w / hh);
    const frame = h("div", { class: "img-step-frame" });
    if (p?.job && p.preview_n) frame.append(h("img", { src: `/api/image/jobs/${p.job}/preview?n=${p.preview_n}`, alt: "" }));
    if (p?.steps) frame.append(h("div", { class: "stage-bar" }, h("span", { style: `width:${(100 * (p.step || 0) / p.steps).toFixed(1)}%` })));
    if (p?.download) frame.append(h("div", { class: "stage-bar" }, h("span", { style: `width:${dlPct(p.download)}%` })));
    fig.append(frame);
    const msg = !p ? "Preparing the image…" : p.download ? loraDownloadText(p.download) : p.status === "queued" ? `Waiting in the image queue${p.position ? ` (#${p.position})` : ""}…`
      : p.phase === "sampling" ? `Drawing · step ${p.step} of ${p.steps}` : p.phase === "loading" ? "Loading the image model…" : "Finishing…";
    fig.append(h("figcaption", {}, h("span", { text: msg })), loraLine(p?.loras));
    return fig;
  };

  // Which LoRAs a chat picture uses, under the picture or its placeholder; one still downloading is marked.
  function loraLine(loras) {
    if (!Array.isArray(loras) || !loras.length) return null;
    const w = (x) => x == null || +x === 1 ? "" : ` ${+(+x).toFixed(2)}`;
    return h("p", { class: "img-step-loras" }, h("span", { class: "img-step-loras-k", text: loras.length > 1 ? "LoRAs" : "LoRA" }),
      ...loras.map((l) => h("span", { class: "lora-chip" + (l.downloading ? " dl" : ""), title: (l.downloading ? "Downloading · " : "") + l.title },
        h("span", { class: "lora-chip-name", text: l.title }), w(l.weight))));
  }
  const dlPct = (d) => d.size ? Math.min(100, Math.round(100 * d.done / d.size)) : 0;
  function loraDownloadText(d) {
    if (!d) return "";
    const amount = d.size ? `${dlPct(d)}% · ${fmtSize(d.done)} of ${fmtSize(d.size)}` : fmtSize(d.done);
    return `Downloading LoRA “${d.title}” · ${amount}`;
  }
  window.loraDownloadText = loraDownloadText;
  const snapJob = (id) => snap.jobs.find((j) => j.id === id);
})();
