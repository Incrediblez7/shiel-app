// The note panel of Settings → Profiles: one Markdown note from the profile's folder in the Obsidian vault
// (About, Instructions, a knowledge note or a memory), read rendered or edited as Markdown source.
//
// It is a tile of its own in #view-settings: beside the settings tile while that keeps its wide layout, over
// it otherwise and on phones. Routes: shiel/chat/profile_vault.py. Spec:
// docs/superpowers/specs/2026-12-08-profile-vault-design.md.
//
//   window.VaultDoc.open({ profile, path, title, kind, vault: { root, local }, folder, edit, from,
//                          empty, onChange(doc | null), onClose() })   -> Promise
//   window.VaultDoc.close()   -> Promise<boolean>   false when the person kept unsaved changes
//   window.VaultDoc.attach(container)               puts the panel back after Settings rebuilds its page
//   window.VaultDoc.current                         the open note's path, or null
//
// Read shows the note without frontmatter (its properties as a short list above it); [[wikilinks]] to
// notes in the profile's folder open here. Edit is the whole file, frontmatter included. Save (Cmd/Ctrl+S)
// sends the "updated" time the note was read at; a note changed in Obsidian meanwhile asks before replacing.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const ICON_CLOSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
  const ICON_BACK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
  const FRONT = /^---\n([\s\S]*?)\n---\n+/;
  const P = (pid) => `/api/profiles/${encodeURIComponent(pid)}/vault`;

  let pane = null, ui = null, st = null;   // st: { profile, path, doc, buffer, mode, opts }
  let closing = null;                      // the exit in progress (a token), until the panel is hidden

  // Beside the settings tile the panel's share of the row glides open and shut (a spring on its flex-basis and
  // the gap), so the settings tile follows smoothly instead of snapping at the end of the slide. 0 = no room, 1 = rest.
  let room = 1, glideCtl = null;
  const paintRoom = () => {
    pane.style.flexBasis = `calc(var(--vdoc-w, 26rem) * ${room})`;
    pane.style.marginLeft = `calc(var(--gap) * ${-(1 - room)})`;
  };
  const clearRoom = () => { pane.style.flexBasis = ""; pane.style.marginLeft = ""; };
  function glide(to) {
    glideCtl?.stop(); glideCtl = null;
    const A = window.Anim;
    if (!A?.lib?.animate || A.reduced()) { room = to; clearRoom(); return Promise.resolve(); }
    return new Promise((done) => {
      const finish = () => { room = to; if (to === 1) clearRoom(); else paintRoom(); glideCtl = null; done(); };
      glideCtl = A.lib.animate(room, to, {
        type: "spring", visualDuration: to ? .3 : .22, bounce: 0,
        onUpdate: (v) => { room = Math.max(0, Math.min(1, v)); paintRoom(); },
        onComplete: finish,
      });
    });
  }

  function build() {
    pane = el("aside", "vdoc");
    pane.hidden = true;
    pane.setAttribute("aria-labelledby", "vdocTitle");
    const head = el("header", "vdoc-head");
    const close = el("button", "icon-btn vdoc-close"); close.type = "button";
    close.setAttribute("aria-label", "Close note"); close.dataset.tooltip = "Close";
    close.innerHTML = ICON_CLOSE + ICON_BACK;
    const titles = el("div", "vdoc-titles");
    const title = el("h2", "vdoc-title"); title.id = "vdocTitle";
    const where = el("p", "vdoc-where");
    titles.append(title, where);
    head.append(close, titles);

    const bar = el("div", "vdoc-bar");
    const modes = el("div", "segmented vdoc-modes"); modes.setAttribute("role", "group"); modes.setAttribute("aria-label", "View");
    const read = el("button", null, "Read"); read.type = "button";
    const edit = el("button", null, "Edit"); edit.type = "button";
    modes.append(read, edit);
    const open = el("a", "btn-quiet small vdoc-obsidian", "Open in Obsidian");
    open.rel = "noopener";
    bar.append(modes, open);

    const scroll = el("div", "vdoc-scroll");
    const props = el("dl", "vdoc-props");
    const md = el("div", "body vdoc-md");
    const empty = el("p", "field-hint vdoc-empty");
    const area = el("textarea", "vdoc-edit");
    area.spellcheck = true; area.setAttribute("aria-label", "Markdown");
    scroll.append(props, md, empty, area);

    const foot = el("footer", "vdoc-foot");
    const status = el("p", "vdoc-status"); status.setAttribute("role", "status");
    const actions = el("div", "btn-row vdoc-actions");
    const save = el("button", "btn-primary small", "Save"); save.type = "button";
    const discard = el("button", "btn-quiet small", "Discard changes"); discard.type = "button";
    const remove = el("button", "btn-danger small"); remove.type = "button";
    actions.append(remove, discard, save);
    foot.append(status, actions);
    pane.append(head, bar, scroll, foot);

    ui = { close, title, where, read, edit, open, scroll, props, md, empty, area, status, save, discard, remove };
    close.onclick = () => close_();
    read.onclick = () => setMode("read");
    edit.onclick = () => setMode("edit");
    save.onclick = () => save_();
    discard.onclick = () => reload();
    remove.onclick = () => remove_();
    area.addEventListener("input", () => { if (!st) return; st.buffer = area.value; paintState(); });
    pane.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && st?.mode === "edit") { e.preventDefault(); save_(); }
      else if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open]")) { e.preventDefault(); close_(); }
    });
    ui.md.addEventListener("click", (e) => {
      const a = e.target.closest("a.vdoc-link");
      if (!a) return;
      e.preventDefault();
      follow(a.dataset.path, a.textContent);
    });
  }

  const dirty = () => !!st && st.buffer !== st.doc.text;
  const kindLabel = { about: "About", instructions: "Instructions", knowledge: "Knowledge note", memory: "Memory" };

  // Beside the settings tile only while that leaves it its wide layout (settings.js goes narrow under 44rem).
  const GAP = 6;
  let watched = null;
  const observer = new ResizeObserver(() => layout());
  function layout() {
    const host = pane?.parentElement;
    if (!host) return;
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const w = host.clientWidth, panel = Math.min(34 * rem, Math.max(22 * rem, w * 0.36));
    host.classList.toggle("vdoc-beside", w - panel - GAP >= 45 * rem);
    pane.style.setProperty("--vdoc-w", `${Math.round(panel)}px`);
  }
  function attach(container) {
    if (!pane) build();
    const host = container || document.getElementById("view-settings");
    if (host && pane.parentElement !== host) host.append(pane);
    if (host && watched !== host) { if (watched) observer.unobserve(watched); observer.observe(host); watched = host; }
    layout();
  }

  function properties(text) {
    const m = FRONT.exec(text || "");
    if (!m) return [[], text || ""];
    const rows = [];
    for (const line of m[1].split("\n")) {
      const kv = /^([\w-]{1,40}):\s*(.*)$/.exec(line);
      if (!kv) continue;
      let v = kv[2].trim();
      if (/^".*"$/.test(v)) { try { v = JSON.parse(v); } catch {} }
      else if (/^\d{9,12}(\.\d+)?$/.test(v)) v = new Date(parseFloat(v) * 1000).toLocaleString(UI_LANG, { dateStyle: "medium", timeStyle: "short" });
      if (v) rows.push([kv[1], v]);
    }
    return [rows, text.slice(m[0].length)];
  }

  // [[target]] or [[target|label]] in text (not in code): a link when the note is in the profile's folder
  function linkWikis(root) {
    const folder = st.opts.folder || "";
    const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement.closest("code, pre, a") || !n.nodeValue.includes("[[") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [];
    while (walk.nextNode()) nodes.push(walk.currentNode);
    const re = /\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|([^\]\n]+))?\]\]/g;
    for (const node of nodes) {
      const text = node.nodeValue, frag = document.createDocumentFragment();
      let at = 0, m;
      re.lastIndex = 0;
      while ((m = re.exec(text))) {
        frag.append(text.slice(at, m.index));
        const target = m[1].trim(), label = (m[2] || target.split("/").pop()).trim();
        const path = (target.includes("/") ? target : `${folder}/Knowledge/${target}`).replace(/\.md$/i, "") + ".md";
        if (folder && path.startsWith(folder + "/")) {
          const a = el("a", "vdoc-link", label); a.href = "#"; a.dataset.path = path;
          frag.append(a);
        } else frag.append(el("span", "vdoc-ext", label));
        at = m.index + m[0].length;
      }
      frag.append(text.slice(at));
      node.replaceWith(frag);
    }
  }

  function paint() {
    const { doc, opts } = st;
    ui.title.textContent = doc.kind === "memory" ? "Memory" : (opts.title || doc.title || "Note");
    ui.where.textContent = `${kindLabel[doc.kind] || "Note"} · ${doc.path}`;
    const local = opts.vault?.local && opts.vault?.root;
    ui.open.hidden = !local;
    if (local) ui.open.href = `obsidian://open?path=${encodeURIComponent(`${opts.vault.root}/${doc.path}`)}`;
    ui.remove.hidden = !(doc.kind === "knowledge" || doc.kind === "memory") || !!doc.missing;
    ui.remove.textContent = doc.kind === "memory" ? "Forget" : "Move to trash";
    renderRead();
    ui.area.value = st.buffer;
    paintState();
  }

  function renderRead() {
    const [rows, body] = properties(st.buffer);
    ui.props.replaceChildren(...rows.flatMap(([k, v]) => [el("dt", null, k), el("dd", null, v)]));
    ui.props.hidden = !rows.length;
    const has = !!body.trim();
    ui.md.innerHTML = has && window.renderMarkdown ? window.renderMarkdown(body) : "";
    if (has && !window.renderMarkdown) ui.md.textContent = body;
    if (has) linkWikis(ui.md);
    ui.md.hidden = !has;
    ui.empty.hidden = has;
    ui.empty.textContent = st.opts.empty || "This note is empty. Select Edit to write it.";
  }

  function paintState(note) {
    const changed = dirty();
    ui.save.hidden = st.mode !== "edit" && !changed;
    ui.discard.hidden = !changed;
    ui.save.disabled = !changed;
    ui.status.classList.remove("error");
    if (note != null) ui.status.textContent = note;
    else ui.status.textContent = changed ? "Unsaved changes" : st.doc.missing ? "Not created yet" : saved(st.doc.updated);
  }

  function saved(t) {
    if (!t) return "";
    const d = new Date(t * 1000);
    return `Updated ${d.toLocaleDateString(UI_LANG, { month: "short", day: "numeric" })}, ${d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  }

  function setMode(mode) {
    if (!st) return;
    st.mode = mode;
    pane.dataset.mode = mode;
    ui.read.setAttribute("aria-pressed", String(mode === "read"));
    ui.edit.setAttribute("aria-pressed", String(mode === "edit"));
    if (mode === "read") renderRead();
    else { ui.area.value = st.buffer; requestAnimationFrame(() => ui.area.focus({ preventScroll: true })); }
    paintState();
  }

  function error(msg) { ui.status.textContent = msg; ui.status.classList.add("error"); }

  async function save_(base = st?.doc.updated ?? null) {
    if (!st || !dirty()) return true;
    const mine = st;
    ui.save.disabled = true;
    ui.status.textContent = "Saving…";
    try {
      const doc = await window.Api.req("PUT", `${P(mine.profile)}/note`, { path: mine.doc.path, text: mine.buffer, base });
      if (st !== mine) return true;
      const text = mine.buffer.replace(/\r\n/g, "\n");
      mine.doc = doc;
      mine.buffer = doc.text === text || doc.text === text + "\n" ? doc.text : mine.buffer;
      if (mine.mode === "read") renderRead();
      paintState("Saved");
      mine.opts.onChange?.(doc);
      return true;
    } catch (e) {
      if (st !== mine) return false;
      if (e.status === 409 && e.data?.current) {
        const ok = await Dialog.confirm(`“${mine.opts.title || mine.doc.title}” changed in the vault after you opened it. Replace that version with yours?`,
          { title: "Note changed in Obsidian", ok: "Replace" });
        if (ok) return save_(e.data.current.updated ?? null);
        mine.doc = { ...mine.doc, updated: e.data.current.updated, missing: false };
        paintState();
        error("Not saved. The vault has a newer version; saving now replaces it.");
        return false;
      }
      paintState();
      error(e.message || "Couldn't save the note.");
      return false;
    }
  }

  // Discard changes: the note as it is in the vault now (it may have changed in Obsidian meanwhile)
  async function reload() {
    if (!st) return;
    const mine = st;
    try {
      const doc = await window.Api.req("GET", `${P(mine.profile)}/note?path=${encodeURIComponent(mine.doc.path)}`);
      if (st !== mine) return;
      mine.doc = doc; mine.buffer = doc.text;
      paint();
      setMode("read");
    } catch (e) { if (st === mine) error(e.message || "Couldn't reload the note."); }
  }

  async function remove_() {
    if (!st) return;
    const mine = st, d = mine.doc;
    const name = mine.opts.title || d.title;
    if (d.kind === "memory") {
      if (!await Dialog.confirm(`Forget “${d.excerpt || name}”? This deletes the memory note.`, { title: "Forget memory", ok: "Forget", danger: true })) return;
    } else if (!await Dialog.confirm(`Move “${name}” to the vault's trash? You can restore it from the .trash folder in Obsidian.`, { title: "Move to trash", ok: "Move to trash", danger: true })) return;
    try {
      if (d.kind === "memory") await window.Api.deleteMemory(mine.profile, d.id);
      else await window.Api.req("DELETE", `${P(mine.profile)}/note?path=${encodeURIComponent(d.path)}`);
    } catch (e) { error(e.message || "Couldn't remove the note."); return; }
    mine.buffer = mine.doc.text;   // nothing left to keep
    mine.opts.onChange?.(null);
    await close_();
    window.appShell?.toast(d.kind === "memory" ? "Forgot the memory." : `Moved ${name} to the vault's trash.`);
  }

  async function follow(path, label) {
    if (!st) return;
    try { await window.Api.req("GET", `${P(st.profile)}/note?path=${encodeURIComponent(path)}`); }
    catch (e) { window.appShell?.toast(e.status === 400 ? `${label} isn't in this profile's notes.` : e.message, { error: true }); return; }
    open({ ...st.opts, path, title: label, kind: null, edit: false });
  }

  async function open(opts) {
    attach();
    if (st && st.doc.path !== opts.path && dirty()) {
      if (!await Dialog.confirm(`Discard your changes to “${st.opts.title || st.doc.title}”?`, { title: "Unsaved changes", ok: "Discard", danger: true })) return;
    }
    const prev = st;
    st = { profile: opts.profile, opts, mode: "read", doc: { path: opts.path, kind: opts.kind, title: opts.title, text: "" }, buffer: "" };
    const shown = !pane.hidden && !closing;   // already on screen (another note): no new entrance
    const beside = document.getElementById("view-settings")?.classList.contains("vdoc-beside");
    const midExit = !!closing;
    closing = null;
    pane.style.visibility = "";
    pane.hidden = false;
    pane.dataset.mode = "read";
    document.getElementById("view-settings")?.classList.add("vdoc-open");
    if (!shown) {
      if (beside) { if (!midExit) room = 0; paintRoom(); glide(1); }
      else { glideCtl?.stop(); glideCtl = null; room = 1; clearRoom(); }
      window.Anim?.enter(pane, "slideX", { dir: "right" });
    }
    ui.title.textContent = opts.title || "Note";
    ui.where.textContent = opts.path;
    ui.props.hidden = true; ui.md.hidden = true; ui.empty.hidden = true;
    ui.status.textContent = "Loading…";
    ui.save.hidden = ui.discard.hidden = true;
    if (prev && prev.opts.from !== opts.from) prev.opts.onClose?.();
    const mine = st;
    try {
      const doc = await window.Api.req("GET", `${P(opts.profile)}/note?path=${encodeURIComponent(opts.path)}`);
      if (st !== mine) return;
      mine.doc = doc; mine.buffer = doc.text;
      paint();
      setMode(opts.edit || doc.missing ? "edit" : "read");
      if (!opts.edit && !doc.missing) ui.close.focus({ preventScroll: true });
    } catch (e) {
      if (st !== mine) return;
      error(e.message || "Couldn't open the note.");
    }
  }

  async function close_() {
    if (!st) return true;
    if (dirty() && !await Dialog.confirm(`Discard your changes to “${st.opts.title || st.doc.title}”?`, { title: "Unsaved changes", ok: "Discard", danger: true })) return false;
    const was = st;
    st = null;
    // Closed as far as state goes; the panel slides out the way it came (Anim "slideX") while, beside the
    // settings tile, its room glides shut. Only then does it hide, so .vdoc-open (the row layout) stays until
    // it has gone. open() mid-exit cancels it and the panel springs back.
    const tok = closing = {};
    const beside = document.getElementById("view-settings")?.classList.contains("vdoc-beside");
    const space = beside ? glide(0) : Promise.resolve();
    const gone = () => {
      if (closing !== tok) return;
      closing = null; glideCtl?.stop(); glideCtl = null; room = 1; clearRoom();
      pane.style.visibility = ""; pane.inert = false; pane.hidden = true;
      document.getElementById("view-settings")?.classList.remove("vdoc-open");
    };
    if (window.Anim) window.Anim.leave(pane, "slideX", { then: () => { pane.style.visibility = "hidden"; space.then(gone); } });
    else gone();
    was.opts.onClose?.();
    if (was.opts.from?.isConnected) was.opts.from.focus({ preventScroll: true });
    return true;
  }

  window.VaultDoc = {
    open, attach,
    close: close_,
    get current() { return st?.doc.path || null; },
  };
})();
