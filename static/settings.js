// Settings page: saved to the account on the server, so every device gets the same.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const root = document.getElementById("view-settings");
  let account = "";
  let authMode = "";
  let loraAvailable = false;
  let editing = null;   // id of the profile open in the editor

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const S = () => window.Api.settings;
  const set = (key, patch) => window.Api.setSettings({ [key]: { ...(S()[key] || {}), ...patch } });

  function field(label, hint, control) {
    const f = el("div", "field");
    const id = "set-" + Math.random().toString(36).slice(2, 8);
    control.id = id;
    const l = el("label", "field-label", label); l.htmlFor = id;
    f.append(l);
    if (hint) { const h = el("p", "field-hint", hint); h.id = id + "-hint"; control.setAttribute("aria-describedby", h.id); f.append(h); }
    f.append(control);
    return f;
  }

  function choice(name, options, value, onChange) {
    const g = el("div", "segmented");
    g.setAttribute("role", "radiogroup");
    for (const [v, text] of options) {
      const lab = el("label");
      const r = el("input"); r.type = "radio"; r.name = name; r.value = v; r.checked = v === value;
      r.addEventListener("change", () => r.checked && onChange(v));
      lab.append(r, el("span", null, text));
      g.append(lab);
    }
    return g;
  }

  function sw(label, hint, checked, onChange) {
    const row = el("label", "switch-row");
    const text = el("span", "switch-text");
    text.append(el("span", "field-label", label));
    if (hint) text.append(el("span", "field-hint", hint));
    const input = el("input"); input.type = "checkbox"; input.className = "switch"; input.checked = checked;
    input.setAttribute("role", "switch");
    input.addEventListener("change", () => onChange(input.checked));
    row.append(text, input);
    return row;
  }

  const h2 = (title) => el("h2", "heading", title);
  function section(title, ...children) {
    const s = el("section", "set-section");
    s.append(h2(title), ...children);
    return s;
  }

  // ------------------------------------------------------------ section nav
  // One page per entry. Wide: a rail beside the page. Narrow: two levels, like a phone's Settings app:
  // the menu (the rail drawn as grouped rows) and, after tapping a row, that section alone with a back
  // button to the menu. `page.dataset.level` is "menu" or "page"; CSS decides which one narrow shows.
  // Entries whose section is hidden (Code and Coding agents show only for some accounts) drop out.
  // Back (Android's button, a browser's) goes up a level inside Settings on a phone, like the header's back
  // arrow: each step down adds a history entry at the same address. Not in an iPhone Home Screen app, which
  // keeps no history so the edge swipe stays the sidebar's (api.js).
  const iosApp = window.nav?.standalone && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
  let levels = 0;
  function stepDown() {
    if (iosApp) return;
    history.pushState({ shielSettings: ++levels }, "");
  }
  function stepUp(page) {
    if (page.dataset.sub) {
      const up = () => {
        delete page.dataset.sub; page.dispatchEvent(new Event("subchange")); page.scrollTop = 0;
        window.Anim?.enter(page.querySelector(".pf-groups"), "slideX", { dir: "left" });   // the menu comes back from the left
      };
      // the open group slides away to the right first, then the menu is back
      const g = page.querySelector(`.pf-group[data-group="${page.dataset.sub}"]`);
      if (window.Anim && g && g.getClientRects().length) window.Anim.leave(g, "slideX", { then: up }); else up();
      return true;
    }
    if (page.dataset.level === "page") { page.dataset.level = "menu"; page.scrollTop = 0; page.querySelector(".set-nav [aria-current]")?.focus({ preventScroll: true }); return true; }
    return false;
  }
  addEventListener("popstate", () => {
    if (!levels) return;
    levels--;
    const page = !root.hidden && root.querySelector(".settings");
    if (page) stepUp(page);
  });

  function sectionNav(entries, page, onChange) {
    entries = window.SettingsMode?.entries(entries) || entries;   // Simple mode: developer sections under "Advanced" (settings-mode.js)
    const nav = el("nav", "set-nav");
    nav.setAttribute("aria-label", "Settings sections");
    const list = el("ul");
    nav.append(list);
    let current = entries[0][2];
    const items = [];
    let lastGroup = null, groupEl = null;
    for (const [group, label, sec, desc] of entries) {
      if (group !== lastGroup) {
        lastGroup = group;
        groupEl = el("li", "set-group"); groupEl.setAttribute("role", "presentation");
        groupEl.append(el("span", "set-group-label", group));
        list.append(groupEl);
        items.push({ groupEl, members: [] });
      }
      const b = el("button"); b.type = "button";
      const text = el("span", "set-text"); text.append(el("span", "set-name", label));
      if (desc) text.append(el("span", "set-desc", desc));   // narrow menu only: what's inside
      b.append(text, el("span", "set-chev"));
      b.addEventListener("click", () => { if (page.dataset.level !== "page" && page.clientWidth < 44 * parseFloat(getComputedStyle(document.documentElement).fontSize)) stepDown(); select(sec, true); });
      const li = el("li", "set-item"); li.append(b);
      list.append(li);
      const it = { sec, li, b, label };
      items[items.length - 1].members.push(it);
      sec.classList.add("set-page");
      if (!sec.dataset.sec) sec.dataset.sec = label.toLowerCase().replace(/\s+/g, "-");   // #settings/<name> opens it
    }
    const flat = () => items.flatMap((g) => g.members);
    function select(sec, toPage) {
      if (sec.hidden) sec = flat().find((it) => !it.sec.hidden)?.sec || sec;
      current = sec;
      for (const it of flat()) {
        const on = it.sec === sec;
        it.sec.dataset.current = on ? "true" : "false";
        if (on) it.b.setAttribute("aria-current", "true"); else it.b.removeAttribute("aria-current");
        if (on) onChange?.(it.label);
      }
      if (toPage) { page.dataset.level = "page"; page.scrollTop = 0; }
    }
    nav.select = (sec, toPage = true) => select(sec, toPage);
    nav.current = () => current;
    nav.attach = () => select(current, false);
    function sync() {
      for (const g of items) {
        for (const it of g.members) it.li.hidden = it.sec.hidden;
        const vis = g.members.filter((it) => !it.sec.hidden);   // the card's rounded ends go on the visible rows
        g.members.forEach((it) => { it.li.classList.toggle("first", it === vis[0]); it.li.classList.toggle("last", it === vis[vis.length - 1]); });
        g.groupEl.hidden = g.members.every((it) => it.sec.hidden);
      }
      if (current.hidden) select(current, false);
    }
    const watch = new MutationObserver(sync);
    for (const it of flat()) watch.observe(it.sec, { attributes: true, attributeFilter: ["hidden"] });
    sync();
    return nav;
  }

  // The view draws one tile (.settings), which scrolls. Inside: the section rail (or, narrow, a strip
  // of pills) and a column with a sticky header ("Settings" + the current section) and the sections.
  let builtFrom = 0;   // the settings' save time when the page was built (0: not loaded from the server yet)
  function build() {
    const s = S();
    builtFrom = s._updated || 0;
    root.replaceChildren();
    const page = el("div", "settings");
    page.dataset.level = "menu";
    let pageName = "";   // the open page's name; the open profile group's name replaces it narrow
    const retitle = () => { where.textContent = page.dataset.sub ? page.dataset.subLabel : pageName; };
    page.addEventListener("subchange", retitle);
    page.addEventListener("scroll", () => page.classList.toggle("scrolled", page.scrollTop > 2), { passive: true });   // a hairline under the header
    const narrow = () => page.clientWidth < 44 * parseFloat(getComputedStyle(document.documentElement).fontSize);
    const layout = el("div", "set-layout");
    const col = el("div", "set-col");
    const main = el("div", "set-main");

    const head = el("header", "set-head");
    const back = el("a", "icon-btn set-back");
    back.href = "#"; back.setAttribute("aria-label", "Back to chat"); back.dataset.tooltip = "Back";
    back.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6"/></svg>';
    // narrow, inside a section: back goes up to the menu; otherwise back to the chat
    back.addEventListener("click", (e) => {
      e.preventDefault();
      if ((page.dataset.sub || page.dataset.level === "page") && narrow()) {
        if (levels && history.state?.shielSettings) history.back();   // the popstate goes up a level
        else stepUp(page);
      }
      else window.nav.back("");
    });
    const h1 = el("h1", "title");
    const root1 = el("span", "set-title-root", "Settings");
    const where = el("span", "set-title-where");   // the open section; shown beside Settings when wide, instead of it when narrow
    h1.append(root1, where);
    const status = el("p", "set-status"); status.setAttribute("role", "status");
    head.append(back, h1, status);
    col.append(head, main);
    main.append(el("p", "set-intro", "Synced across every device signed into your account."));

    // account
    const name = el("input"); name.type = "text"; name.maxLength = 80; name.autocomplete = "given-name";
    name.value = s.profile?.name || "";
    name.addEventListener("input", () => set("profile", { name: name.value }));
    const authBox = el("div", "auth-account"); authBox.hidden = true;
    const profiles = profilesSection();
    profiles.querySelector(".profile-tabs").before(field("Your name", "What Shiel calls you.", name));
    const codeSec = el("section", "set-section"); codeSec.hidden = true;
    main.append(profiles, codeSec);

    // defaults
    const effort = el("select");
    // Off plus the levels the default model's template honors (as the composer's Thinking pill shows them)
    const fillEffort = (levels) => {
      const all = [["off", "Off"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "Max"]];
      let opts = all.filter(([v]) => v !== "medium");
      if (Array.isArray(levels)) {
        const known = all.filter(([v]) => v !== "off" && levels.includes(v));
        opts = !levels.length ? [all[0], ["high", "On"]] : [all[0], ...(known.length ? known : levels.map((v) => [v, v]))];
      }
      effort.replaceChildren(...opts.map(([v, t]) => { const o = el("option", null, t); o.value = v; return o; }));
      const want = window.Api.settings.defaults?.effort || "high";
      effort.value = opts.some(([v]) => v === want) ? want : opts.some(([v]) => v === "high") ? "high" : opts[opts.length - 1][0];
    };
    fillEffort(null);
    effort.addEventListener("change", () => set("defaults", { effort: effort.value }));
    // Answers (simple controls) or Thinking (advanced): the composer shows the same one
    const d0 = s.defaults || {};
    let advanced = d0.controls === "advanced" || (d0.controls !== "simple" && !!d0.effort && d0.effort !== "high");
    let thinks = true;   // false when the default model can't think: no Answers choice to make
    const answers = choice("answerMode", [["fast", "Fast"], ["balanced", "Balanced"], ["quality", "Quality"]],
      ["fast", "balanced", "quality"].includes(d0.mode) ? d0.mode : "balanced", (v) => set("defaults", { mode: v }));
    const answersField = labelled("Answers", answers);
    answersField.insertBefore(el("p", "field-hint", "How much Shiel thinks before answering. You can also change this next to the message box."), answers);
    const thinkingField = field("Thinking", "How long Shiel thinks before answering. You can also change this next to the message box.", effort);
    const checkRow = sw("Check Quality answers", "Before showing a Quality answer, review it for unsupported quotes, wrong figures and gaps in its reasoning, and fix what it finds. Takes a little longer.",
      d0.checkAnswers !== false, (v) => set("defaults", { checkAnswers: v }));
    const paintControls = () => { answersField.hidden = checkRow.hidden = advanced || !thinks; thinkingField.hidden = !advanced; };
    const controlsRow = sw("Show model and thinking controls", "Choose the model and thinking level yourself instead of a mode.", advanced, (v) => {
      advanced = v;
      set("defaults", { controls: v ? "advanced" : "simple" });
      paintControls();
    });
    paintControls();
    const agents = agentsSection();
    window.Api.req("GET", "/api/config").then((c) => {
      account = c.user || ""; authMode = c.auth_mode || "local"; paintAccount(authMode);
      if (c.version) { verText.textContent = "Shiel " + c.version; checkUpd.hidden = false; }
      if (authMode === "builtin") loadAuthAccount(authBox);
      if (authMode === "builtin" || authMode === "cloudflare") {
        logoutDesc.textContent = account;
        logoutItem.hidden = logoutGroup.hidden = false;
      }
      if (c.api_access) agents.load();
      if (c.code) codeSection(codeSec);
      if (c.admin) adminItem.hidden = adminGroup.hidden = false;
      if (c.thinking === false) { thinks = false; paintControls(); }
      fillEffort(c.effort_levels?.[c.model_id]);
      if (loraAvailable !== !!c.lora_available) { loraAvailable = !!c.lora_available; root.querySelectorAll(".adapter-row").forEach((r) => { r.hidden = !loraAvailable; }); }
    }).catch(() => {});
    const MID_DESC = {
      queue: "Add your message to the queue above the composer and send it automatically when the current reply finishes.",
      steer: "Send at the next safe step: lets a running tool finish, stops extra steps or streaming, and continues with your message.",
      interrupt: "Stop the current reply immediately and send your new message right away.",
    };
    const midMode = ["queue", "steer", "interrupt"].includes(s.defaults?.midSession) ? s.defaults.midSession : "queue";
    const midHint = el("p", "field-hint", MID_DESC[midMode]);
    const midChoice = choice("midSession", [["queue", "Queue"], ["steer", "Steer"], ["interrupt", "Interrupt"]], midMode, (v) => {
      midHint.textContent = MID_DESC[v] || MID_DESC.queue;
      set("defaults", { midSession: v });
    });
    const midField = labelled("When sending while replying", midChoice);
    midField.insertBefore(midHint, midChoice);
    const isMac = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent || "");
    const modKey = isMac ? "⌘" : "Ctrl+";
    const altKey = isMac ? "⌥" : "Alt+";
    const midShortcuts = el("p", "field-hint",
      `Shortcuts while replying: Enter follows the mode above · ${altKey}Enter queues · Shift+${altKey}Enter steers · ${modKey}Enter interrupts and sends now · ↑ edits the last queued message · Esc stops the reply.`);
    const replies = section("Replies",
      answersField,
      checkRow,
      thinkingField,
      controlsRow,
      sw("Web search", "Search the web, read pages, and show photos and videos.", s.defaults?.web !== false, (v) => set("defaults", { web: v })),
      el("h3", null, "Mid-session messaging"),
      midField,
      sw("Hold queue when stopped", "Keep queued messages waiting if you stop a reply early instead of sending the next one right away.", s.defaults?.pauseQueueOnStop !== false, (v) => set("defaults", { pauseQueueOnStop: v })),
      sw("Up arrow edits queue", "Pressing the up arrow in an empty message box pulls the last queued message back to edit.", s.defaults?.upArrowEditsQueue !== false, (v) => set("defaults", { upArrowEditsQueue: v })),
      midShortcuts);
    const notes = notificationsSection();
    const openCx = el("button", "btn-quiet", "Open Connectors");
    openCx.type = "button";
    openCx.addEventListener("click", () => window.Connectors?.open());
    const cxRow = el("div", "btn-row"); cxRow.append(openCx);
    const connectorsSec = section("Connectors",
      el("p", "field-hint", "Apps, skills, and plugins Shiel can use in your chats. Private to your account — type / in the message box to use one."),
      cxRow);
    connectorsSec.append(skillsWaiting());
    const routinesSec = routinesSection();
    main.append(replies, routinesSec, connectorsSec, notes);

    // appearance
    const d = s.display || {};
    const appearance = section("Appearance",
      labelled("Theme", choice("theme", [["system", "Match device"], ["light", "Light"], ["dark", "Dark"]], d.theme || "system", (v) => set("display", { theme: v }))),
      labelled("Reply text size", choice("size", [["xs", "Compact"], ["s", "Small"], ["m", "Medium"], ["l", "Large"]], d.size || "m", (v) => set("display", { size: v }))),
      sw("Enter sends", "On a keyboard, Enter sends and Shift-Enter starts a new line.", d.enterSends !== false, (v) => set("display", { enterSends: v })),
      sw("Show technical details", "Show generation speed (tokens/sec) below each reply.", d.techDetails === true, (v) => set("display", { techDetails: v })));
    // where a keyboard is likely: the palette's shortcut sheet
    if (!matchMedia("(pointer: coarse)").matches) {
      const keys = el("button", "btn-quiet", "Keyboard shortcuts");
      keys.type = "button";
      keys.addEventListener("click", () => window.Palette?.shortcuts?.());
      const keysRow = el("div", "btn-row"); keysRow.append(keys);
      appearance.append(keysRow);
    }
    main.append(appearance, agents);

    // data
    const exp = el("a", "btn-quiet", "Download all chats");
    exp.href = "/api/export"; exp.setAttribute("download", "");
    const del = el("button", "btn-danger", "Delete all chats");
    del.type = "button";
    del.addEventListener("click", async () => {
      if (!await Dialog.confirm("Delete every chat on every device? This can't be undone.", { ok: "Delete", danger: true })) return;
      del.disabled = true;
      try { await window.ChatApp.deleteAll(); window.appShell.toast("Deleted all chats."); }
      catch (e) { window.appShell.toast(e.message, { error: true }); }
      finally { del.disabled = false; }
    });
    const acct = el("p", "field-hint account-line");
    const ver = el("p", "field-hint app-version", "");
    const verText = el("span"), updState = el("span", "update-state");
    // asks GitHub (through the server) only when pressed; nothing checks on its own
    const checkUpd = el("button", "link check-updates", "Check for updates");
    checkUpd.type = "button"; checkUpd.hidden = true;
    checkUpd.addEventListener("click", async () => {
      checkUpd.disabled = true; updState.textContent = "Checking…";
      try {
        const r = await window.Api.req("GET", "/api/update-check");
        updState.textContent = "";
        if (r.error) updState.textContent = r.error;
        else if (r.update_available && r.latest) {
          updState.append("Shiel " + r.latest + " is available — run ", el("code", null, "shiel update"));
          if (r.url) {
            const a = el("a", null, "Release notes"); a.href = r.url; a.target = "_blank"; a.rel = "noopener noreferrer";
            updState.append(" · ", a);
          }
        } else updState.textContent = "Up to date";
      } catch (e) { updState.textContent = e.message || "Couldn't check for updates."; }
      finally { checkUpd.disabled = false; }
    });
    ver.append(verText, " ", checkUpd, " ", updState);
    const row = el("div", "btn-row"); row.append(exp, del);
    const image = imageSection();
    const vault = vaultSection();
    const importSec = window.Importer ? window.Importer.section() : el("section");
    main.append(importSec);
    const data = section("Data", el("p", "field-hint", "Chats, settings, and attachments are stored on this server under your account."), row, acct);
    data.append(authBox);
    data.append(ver);
    main.append(image, vault, data);

    const nav = sectionNav([
      ["Account", "Profiles", profiles, "Your name, plus each profile's instructions, knowledge and memory"], ["Account", "Notifications", notes, "Which events alert you, in the app or on this device"],
      ["Shiel", "Replies", replies, "Answers, web search, and mid-session queue"], ["Shiel", "Routines", routinesSec, "Routines, reminders and your to-do list"], ["Shiel", "Appearance", appearance, "Theme, text size, Enter to send, technical details"], ["Shiel", "Connectors", connectorsSec, "Apps, skills and plugins Shiel can use"], ["Shiel", "Image", image, "Civitai key for downloading LoRAs"],
      ["Developer", "Code", codeSec, "Project folders, GitHub repos and plugins"], ["Developer", "Coding agents", agents, "An API key to use Shiel from other coding tools"],
      ["Data", "Obsidian Vault", vault, "Where profile notes and memories are stored as Markdown"],
      ["Data", "Import", importSec, "Bring chats over from another app"], ["Data", "Data", data, "Download or delete your chats, sign-in details and the app version"]],
    page, (label) => { pageName = label; delete page.dataset.sub; retitle(); });
    // admins get a link out to the dashboard at the end of the menu
    const adminGroup = el("li", "set-group"); adminGroup.setAttribute("role", "presentation"); adminGroup.hidden = true;
    const adminItem = el("li", "set-item first last"); adminItem.hidden = true;
    const adminLink = el("a", "set-link", "Admin dashboard");
    adminLink.href = "/admin";
    // a browser tab opens it beside the app; the installed app opens it in the same window (a new one is a
    // separate Safari sheet on iPhone, with its own sign-in), and the Admin page's back arrow returns here.
    // Shiel Desktop opens it in place too: its webview has no tabs and drops new-window links.
    if (!window.nav?.standalone && !window.__TAURI_INTERNALS__) { adminLink.target = "_blank"; adminLink.rel = "noopener"; adminLink.append(el("span", "set-ext")); }
    adminItem.append(adminLink);
    // signed-in accounts get a sign-out button at the end of the menu (sidebar wide, first-layer menu narrow)
    const canSignOut = authMode === "builtin" || authMode === "cloudflare";
    const logoutGroup = el("li", "set-group"); logoutGroup.setAttribute("role", "presentation"); logoutGroup.hidden = !canSignOut;
    const logoutItem = el("li", "set-item first last"); logoutItem.hidden = !canSignOut;
    const logoutBtn = el("button", "set-logout"); logoutBtn.type = "button";
    const logoutText = el("span", "set-text");
    const logoutDesc = el("span", "set-desc", account);
    logoutText.append(el("span", "set-name", "Sign out"), logoutDesc);
    const logoutIco = el("span", "set-logout-ico"); logoutIco.setAttribute("aria-hidden", "true");
    logoutBtn.append(logoutText, logoutIco);
    logoutBtn.addEventListener("click", () => signOut(logoutBtn));
    logoutItem.append(logoutBtn);
    nav.querySelector("ul").append(adminGroup, adminItem, logoutGroup, logoutItem);
    layout.append(nav, col);
    page.append(layout);
    root.append(page);
    window.VaultDoc?.attach(root);   // the note panel (vault-doc.js) is the view's second tile
    root.__nav = nav;
    nav.attach();
    window.SettingsMode?.attach(nav, main, root);   // the Simple | Technical switch (settings-mode.js)
    function paintAccount(mode) {
      acct.textContent = account
        ? `Signed in as ${account}.`
        : (mode === "local" || !mode ? "Local mode (authentication is off)." : "");
    }
    paintAccount();

    statusEl = status;
  }

  function vaultSection() {
    const status = el("p", "field-hint", "Loading vault settings…");
    status.setAttribute("role", "status");
    const form = el("form", "vault-form");
    form.hidden = true;
    const mode = el("select");
    const create = el("option", null, "Create a private vault"); create.value = "managed";
    const connect = el("option", null, "Connect an existing vault"); connect.value = "existing";
    mode.append(create, connect);
    const path = el("input"); path.type = "text"; path.maxLength = 4096;
    const folders = el("textarea"); folders.rows = 3; folders.maxLength = 32000;
    const instructions = el("input"); instructions.type = "text"; instructions.maxLength = 1024;
    const modeField = field("Vault setup", "Shiel copies your profile notes and memories to the vault you choose.", mode);
    const pathField = field("Vault folder on the Shiel host", "Use this folder when opening the vault in Obsidian.", path);
    const folderField = field("Read folders", "Enter one vault-relative folder per line. Use a single dot for the whole vault. Leave blank to read the active profile’s saved notes only.", folders);
    const noteField = field("Instructions note", "Optional Markdown path inside a read folder, such as Instructions.md. Applies to every profile.", instructions);
    const pathRow = el("div", "browse-row");
    path.replaceWith(pathRow);
    const pathBrowse = window.Browse.attach(path, { kind: "folder", title: "Choose your Obsidian vault folder" });
    pathRow.append(path, pathBrowse);
    const row = el("div", "btn-row");
    const save = el("button", "btn-primary"); save.type = "submit";
    row.append(save);
    form.append(modeField, pathField, folderField, noteField, row);
    const sec = section("Obsidian Vault", status, form);
    let state;

    // the private vault every account starts with can be swapped for one already on the host
    function paintMode() {
      const c = state.connection, existing = mode.value === "existing";
      const moving = c?.mode === "managed" && existing;
      pathField.hidden = !existing && !c;
      folderField.hidden = !existing;
      noteField.hidden = !existing && !c;
      path.value = moving ? state.host_path || "" : c?.path || state.host_path || "";
      path.readOnly = (!!c && !moving) || !state.local_path;
      pathBrowse.disabled = path.readOnly;
      save.textContent = moving ? "Use this vault" : c ? "Save vault settings" : existing ? "Connect vault" : "Create private vault";
    }

    function show(result) {
      state = result;
      const c = result.connection;
      connect.disabled = !(result.local_path || result.host_path || c?.mode === "existing");
      mode.value = c?.mode || "managed";
      create.textContent = c?.mode === "managed" ? "Private vault (current)" : "Create a private vault";
      connect.textContent = c?.mode === "managed" ? "Use an existing vault instead" : "Connect an existing vault";
      modeField.hidden = !!c && !(c.mode === "managed" && !connect.disabled);
      folders.value = (c?.folders || []).join("\n");
      instructions.value = c?.instructions || "";
      status.textContent = result.issue || (c ? (c.mode === "managed"
        ? "Shiel keeps each profile's About, Instructions, notes and memories as Markdown in this private vault. Open the folder below as a vault in Obsidian to read and edit them there."
        : "Vault connected. Each profile's About, Instructions, notes and memories are Markdown files in the Shiel folder.")
        : connect.disabled ? "Create a private vault, or ask the host operator to make an existing vault available."
          : "Create a private vault or connect a vault already on the Shiel host.");
      form.hidden = false;
      paintMode();
    }

    mode.onchange = paintMode;
    form.onsubmit = async (event) => {
      event.preventDefault();
      save.disabled = true;
      try {
        const result = await window.Api.req("POST", "/api/vault", {
          mode: mode.value, path: path.value.trim(), folders: folders.value.split("\n").map((line) => line.trim()).filter(Boolean),
          instructions: instructions.value.trim(),
        });
        show(result);
      } catch (e) { status.textContent = e.message || "Couldn't save the vault settings."; }
      finally { save.disabled = false; }
    };
    window.Api.req("GET", "/api/vault").then(show, (e) => { status.textContent = e.message || "Couldn't load the vault settings."; });
    return sec;
  }

  // ---------------------------------------------------------------- built-in auth controls (Settings -> Account)
  // signing out leaves no half-written messages on this device
  async function signOut(btn) {
    if (authMode !== "cloudflare") {
      btn.disabled = true;
      try {
        await window.Api.req("POST", "/api/auth/logout", {});
        window.ChatApp?.wipeDrafts();
        location.href = "/login";
      } catch (e) {
        if (e?.signedOut) { window.ChatApp?.wipeDrafts(); location.href = "/login"; return; }
        window.appShell?.toast?.(e.message || "Couldn't sign out.", { error: true });
        btn.disabled = false;
      }
      return;
    }
    window.ChatApp?.wipeDrafts();
    location.href = "/cdn-cgi/access/logout";
  }

  async function loadAuthAccount(host) {
    let me;
    try { me = await window.Api.req("GET", "/api/auth/me"); }
    catch { return; }
    host.hidden = false;
    const toast = (m, o) => window.appShell?.toast ? window.appShell.toast(m, o) : null;
    const fmtAgo = (t) => {
      if (!t) return "—";
      const s = Math.max(0, Date.now() / 1000 - t);
      if (s < 60) return "just now";
      if (s < 3600) return `${Math.round(s / 60)} min ago`;
      if (s < 86400) return `${Math.round(s / 3600)} h ago`;
      return `${Math.round(s / 86400)} d ago`;
    };

    const signoutRow = el("div", "auth-row");
    const who = el("div", "auth-meta");
    who.append(el("span", "field-label", "Signed in as"), el("span", "field-hint", me.user.email));
    const outBtn = el("button", "btn-quiet", "Sign out");
    outBtn.type = "button";
    outBtn.addEventListener("click", () => signOut(outBtn));
    signoutRow.append(who, outBtn);

    // Password change / set
    const pwBlock = el("div", "auth-sub");
    const pwHead = el("div", "auth-row");
    const pwMeta = el("div", "auth-meta");
    pwMeta.append(
      el("span", "field-label", "Password"),
      el("span", "field-hint", me.user.has_password ? "Used to sign in directly without SSO." : "Not set. Add one if you want to sign in without SSO."),
    );
    const pwToggle = el("button", "btn-quiet small", me.user.has_password ? "Change password" : "Set a password");
    pwToggle.type = "button";
    pwHead.append(pwMeta, pwToggle);

    const pwForm = el("form", "auth-pw-form"); pwForm.hidden = true;
    const curIn = el("input", "input"); curIn.type = "password"; curIn.autocomplete = "current-password"; curIn.placeholder = "Current password";
    const newIn = el("input", "input"); newIn.type = "password"; newIn.autocomplete = "new-password"; newIn.placeholder = "New password (at least 10 characters)"; newIn.minLength = 10; newIn.required = true;
    const repIn = el("input", "input"); repIn.type = "password"; repIn.autocomplete = "new-password"; repIn.placeholder = "Confirm new password"; repIn.minLength = 10; repIn.required = true;
    if (me.user.has_password) pwForm.append(curIn);
    pwForm.append(newIn, repIn);
    const pwSave = el("button", "btn-primary small", "Save password"); pwSave.type = "submit";
    const pwCancel = el("button", "btn-quiet small", "Cancel"); pwCancel.type = "button";
    pwCancel.addEventListener("click", () => { pwForm.hidden = true; pwForm.reset(); });
    const pwBtns = el("div", "btn-row"); pwBtns.append(pwSave, pwCancel);
    pwForm.append(pwBtns);
    pwToggle.addEventListener("click", () => { pwForm.hidden = !pwForm.hidden; if (!pwForm.hidden) (me.user.has_password ? curIn : newIn).focus(); });
    pwForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      if (newIn.value !== repIn.value) { toast("Passwords don't match.", { error: true }); return; }
      pwSave.disabled = true;
      try {
        await window.Api.req("POST", "/api/auth/password", {
          current_password: me.user.has_password ? curIn.value : "",
          new_password: newIn.value,
        });
        toast("Password saved. Other devices were signed out.");
        await loadAuthAccount(host);
      } catch (err) { toast(err.message, { error: true }); pwSave.disabled = false; }
    });
    pwBlock.append(pwHead, pwForm);

    const tfBlock = el("div", "auth-sub");
    window.TwoFactor?.mount(tfBlock, me);   // two-step sign-in row (account-2fa.js)

    const children = [signoutRow, pwBlock, tfBlock];

    // Connected SSO accounts
    const linked = new Map((me.identities || []).map((i) => [i.provider, i]));
    const allPids = [...new Set([...(me.providers || []).map((p) => p.id), ...linked.keys()])];
    if (allPids.length) {
      const ssoBlock = el("div", "auth-sub");
      ssoBlock.append(el("span", "field-label", "Connected sign-in accounts"));
      const pNames = new Map((me.providers || []).map((p) => [p.id, p.name]));
      const enabledSet = new Set((me.providers || []).map((p) => p.id));
      for (const pid of allPids) {
        const id = linked.get(pid);
        const pname = id?.name || pNames.get(pid) || pid;
        const row = el("div", "auth-row");
        const meta = el("div", "auth-meta");
        meta.append(
          el("span", "auth-item-title", pname),
          el("span", "field-hint", id ? (id.username ? `@${id.username}` + (id.email ? ` · ${id.email}` : "") : (id.email || "Linked")) : "Not linked"),
        );
        if (id) {
          const btn = el("button", "btn-quiet small", "Unlink");
          btn.type = "button";
          btn.addEventListener("click", async () => {
            btn.disabled = true;
            try {
              await window.Api.req("DELETE", `/api/auth/identities/${encodeURIComponent(pid)}`);
              toast(`Unlinked ${pname}.`);
              await loadAuthAccount(host);
            } catch (err) { toast(err.message, { error: true }); btn.disabled = false; }
          });
          row.append(meta, btn);
        } else if (enabledSet.has(pid)) {
          const a = el("a", "btn-quiet small", `Link ${pname}`);
          a.href = `/auth/sso/${encodeURIComponent(pid)}?action=link`;
          row.append(meta, a);
        }
        ssoBlock.append(row);
      }
      children.push(ssoBlock);
    }

    // Active sessions
    const sessBlock = el("div", "auth-sub");
    const sessHead = el("div", "auth-row");
    sessHead.append(el("span", "field-label", `Active sessions (${(me.sessions || []).length})`));
    if ((me.sessions || []).length > 1) {
      const revOthers = el("button", "btn-quiet small", "Sign out other devices");
      revOthers.type = "button";
      revOthers.addEventListener("click", async () => {
        revOthers.disabled = true;
        try {
          await window.Api.req("POST", "/api/auth/sessions/revoke-others", {});
          toast("Signed out other devices.");
          await loadAuthAccount(host);
        } catch (err) { toast(err.message, { error: true }); revOthers.disabled = false; }
      });
      sessHead.append(revOthers);
    }
    sessBlock.append(sessHead);
    for (const s of me.sessions || []) {
      const row = el("div", "auth-row");
      const meta = el("div", "auth-meta");
      const top = el("div", "auth-sess-top");
      top.append(el("span", "auth-item-title", s.device || "Browser"));
      if (s.current) top.append(el("span", "tag ok", "This device"));
      const detail = [s.ip, `last seen ${fmtAgo(s.last_seen)}`].filter(Boolean).join(" · ");
      meta.append(top, el("span", "field-hint", detail));
      const rev = el("button", "btn-quiet small", "Sign out");
      rev.type = "button";
      rev.addEventListener("click", async () => {
        rev.disabled = true;
        try {
          const r = await window.Api.req("DELETE", `/api/auth/sessions/${encodeURIComponent(s.id)}`);
          if (r.self) { location.href = "/login"; return; }
          toast("Session signed out.");
          await loadAuthAccount(host);
        } catch (err) { toast(err.message, { error: true }); rev.disabled = false; }
      });
      row.append(meta, rev);
      sessBlock.append(row);
    }
    children.push(sessBlock);

    host.replaceChildren(...children);
  }
  let statusEl = null;
  window.Api.onSettings((cur, st) => {
    if (!statusEl) return;
    // opened before the account's settings had loaded (a fresh browser landing on #settings):
    // build again once they arrive, unless something was already changed here
    if (!builtFrom && cur._updated && !root.hidden && st.state === "idle") {
      // keep the open section too (a cold start on #settings/<section> showed the first one instead)
      const lvl = root.querySelector(".settings")?.dataset.level;
      const sec = root.querySelector('.set-page[data-current="true"]')?.dataset.sec;
      build();
      const pg = sec && root.querySelector(`.set-page[data-sec="${sec}"]`);
      if (pg && root.__nav) root.__nav.select(pg, lvl === "page");
      if (lvl) root.querySelector(".settings").dataset.level = lvl;
      return;
    }
    statusEl.textContent = st.state === "saving" ? "Saving…" : st.state === "saved" ? "Saved" : st.state === "error" ? `Not saved: ${st.msg}` : "";
    statusEl.classList.toggle("error", st.state === "error");
  });

  // Imported skills and commands wait here (account-wide, not per profile) until the person adds them.
  function skillsWaiting() {
    const waiting = el("div", "mem-waiting cx-waiting");
    const head = el("h3", "mem-waiting-head");
    const ul = el("ul", "mem-waiting-list");
    waiting.append(head, ul);
    function paint() {
      const ps = window.Learning?.forAccount() || [];
      const ids = new Set(ps.map((x) => String(x.id)));
      const kept = [...ul.children].filter((li) => ids.has(li.dataset.pid) || li.querySelector(".learn-done"));
      const have = new Set(kept.map((li) => li.dataset.pid));
      waiting.hidden = !ps.length && !kept.length;
      head.textContent = ps.length ? `Pending skills (${ps.length})` : "No pending skills.";
      ul.replaceChildren(...kept, ...ps.filter((x) => !have.has(String(x.id))).map((x) => {
        const li = el("li"); li.dataset.pid = String(x.id);
        li.append(window.Learning.card(x));
        return li;
      }));
    }
    const off = window.Learning?.on(() => { if (!waiting.isConnected) { off?.(); return; } paint(); });
    paint();
    return waiting;
  }

  // ------------------------------------------------------------ routines, reminders and the to-do list
  // routines.js has the data, the form and the confirm card (the same ones a chat reply shows). Spec:
  // docs/superpowers/specs/2026-12-08-chat-routines-design.md, "Settings → Routines".
  function routinesSection() {
    const R = window.Routines;
    const sec = section("Routines");
    sec.dataset.sec = "routines";
    if (!R) return sec;
    const toast = (m, o) => window.appShell?.toast(m, o);
    const req = (...a) => window.Api.req(...a);
    const button = (cls, label, fn) => { const b = el("button", cls, label); b.type = "button"; if (fn) b.addEventListener("click", fn); return b; };

    // always shown: where and when these run, and the zone
    const about = el("p", "field-hint rt-about");
    const zoneBtn = button("btn-quiet small", "Change");
    zoneBtn.setAttribute("aria-label", "Change time zone");
    const aboutRow = el("div", "rt-about-row");
    aboutRow.append(about, zoneBtn);
    const zoneBox = el("div", "rt-zone"); zoneBox.hidden = true;
    const pushRow = el("div", "rt-push"); pushRow.hidden = true;
    pushRow.append(el("p", "field-hint", "No device gets notifications from Shiel yet, so reminders only show here and in the app."),
      button("btn-quiet small", "Turn on", () => window.nav("settings/notifications")));

    // routines and reminders waiting to be started (from a chat, or imported from another app)
    const waiting = el("div", "mem-waiting rt-waiting");
    const wHead = el("h3", "mem-waiting-head");
    const wList = el("ul", "mem-waiting-list");
    waiting.append(wHead, wList);

    const kinds = {
      routine: { list: el("ul", "rt-list"), empty: el("p", "field-hint", "No routines yet. Ask in a chat, for example \"every weekday at 7:30, tell me what's on today\", or create one here."), slot: el("div", "rt-new") },
      reminder: { list: el("ul", "rt-list"), empty: el("p", "field-hint", "No reminders yet. Ask in a chat, for example \"remind me at 5 to call Mum\", or create one here."), slot: el("div", "rt-new") },
    };
    const newRoutine = button("btn-quiet", "New routine", () => openNew("routine"));
    const newReminder = button("btn-quiet", "New reminder", () => openNew("reminder"));
    const rBtns = el("div", "btn-row"); rBtns.append(newRoutine);
    const mBtns = el("div", "btn-row"); mBtns.append(newReminder);
    const earlierHead = el("p", "rt-sub", "Earlier");
    const earlier = el("ul", "rt-list rt-earlier");

    // to-do
    const todoForm = el("form", "mem-add rt-todo-add");
    const todoInput = el("input", "input"); todoInput.type = "text"; todoInput.maxLength = 200; todoInput.placeholder = "Add a to-do";
    todoInput.setAttribute("aria-label", "New to-do");
    const todoAdd = el("button", "btn-quiet", "Add"); todoAdd.type = "submit";
    todoForm.append(todoInput, todoAdd);
    const todoErr = el("p", "learn-err"); todoErr.setAttribute("role", "alert"); todoErr.hidden = true;
    const openList = el("ul", "mem-list rt-todos");
    const todoEmpty = el("p", "field-hint", "Nothing on your list. Ask Shiel to add something, or add it here.");
    const doneHead = el("p", "rt-sub", "Checked");
    const doneList = el("ul", "mem-list rt-todos done");
    const clearBtn = button("btn-quiet small", "Clear checked");
    const clearRow = el("div", "btn-row"); clearRow.append(clearBtn);

    sec.append(aboutRow, zoneBox, pushRow, waiting,
      h3("Routines"), kinds.routine.empty, kinds.routine.list, kinds.routine.slot, rBtns,
      h3("Reminders"), kinds.reminder.empty, kinds.reminder.list, kinds.reminder.slot, mBtns, earlierHead, earlier,
      h3("To-do"), todoForm, todoErr, todoEmpty, openList, doneHead, doneList, clearRow);
    function h3(t) { return el("h3", null, t); }

    // ---- the lists
    let busyEdit = 0, dirty = false;   // an open form holds repaints until it closes
    function paint() {
      if (busyEdit) { dirty = true; return; }
      dirty = false;
      const d = R.data || {};
      const zoneName = d.zone_ok === false ? "" : d.zone || d.tz || "";
      about.textContent = "Routines and reminders run on the computer running Shiel, while it's on. If it's asleep or off at the time, they run when it's back and say they were late. A computer that stays on runs them on time. "
        + (zoneName ? `Times are in ${zoneName}.` : "Times are in this computer's time zone.");
      pushRow.hidden = d.devices !== 0;
      for (const k of ["routine", "reminder"]) {
        const rows = (k === "routine" ? d.routines : d.reminders) || [];
        kinds[k].list.replaceChildren(...rows.map(row));
        kinds[k].empty.hidden = !!rows.length || !R.data;
      }
      const old = d.earlier || [];
      earlier.replaceChildren(...old.map(earlierRow));
      earlierHead.hidden = earlier.hidden = !old.length;
    }
    function nextText(r) {
      if (!r.enabled) return r.paused_reason === "failed" ? "Paused after failed runs" : "Paused";
      const t = r.upcoming?.[0] ?? r.next_at;
      return t != null ? `Next: ${R.soon(t, r.tz)}` : "No more runs";
    }
    function lastText(r) {
      const l = r.last;
      if (!l) return "";
      const late = l.late === true || (l.late_ms || 0) > 600000;
      const sent = r.kind === "reminder";
      if (l.status === "quiet") return "Nothing to report";
      if (l.status === "error") return "Couldn't run";
      if (l.status === "missed") return "Skipped";
      if (l.ran == null) return "";
      return late ? `${sent ? "Sent" : "Ran"} late at ${R.timeOf(l.ran, r.tz)}` : `${sent ? "Sent" : "Last ran"} ${R.soon(l.ran, r.tz)}`;
    }
    function row(r) {
      const li = el("li", "rt-row" + (r.enabled ? "" : " off"));
      li.dataset.id = r.id;
      const top = el("div", "rt-row-top");
      const main = el("div", "rt-row-main");
      main.append(el("span", "rt-row-title", r.title || "Untitled"));
      const meta = [r.describe, nextText(r)].filter(Boolean).join(" · ");
      main.append(el("span", "rt-row-meta" + (r.paused_reason === "failed" ? " failed" : ""), meta));
      const last = lastText(r);
      if (last) main.append(el("span", "rt-row-meta", last));
      const tog = el("input"); tog.type = "checkbox"; tog.className = "switch"; tog.setAttribute("role", "switch");
      tog.checked = !!r.enabled;
      tog.setAttribute("aria-label", `${r.title || "This"} ${r.kind === "reminder" ? "reminder" : "routine"} on`);
      tog.addEventListener("change", () => setEnabled(r, tog.checked, tog));
      top.append(main, tog);
      const acts = el("div", "btn-row rt-row-acts");
      if (r.paused_reason === "failed") acts.append(button("btn-primary small", "Resume", (e) => setEnabled(r, true, e.currentTarget)));
      acts.append(button("btn-quiet small", "Edit", () => edit(li, r)));
      const run = button("btn-quiet small", r.kind === "reminder" ? "Send now" : "Run now", async () => {
        run.disabled = true;
        try {
          await req("POST", `/api/routines/${encodeURIComponent(r.id)}/run`, {});
          toast(r.kind === "reminder" ? `Sent ${r.title}.` : `Running ${r.title}. The reply goes to its chat.`);
          setTimeout(() => R.load(true).catch(() => {}), 1500);
        } catch (e) { toast(e.message, { error: true }); }
        finally { run.disabled = false; }
      });
      acts.append(run);
      if (r.kind !== "reminder" && r.chat) acts.append(button("btn-quiet small", "Open chat", () => window.nav("c=" + r.chat)));
      acts.append(button("btn-quiet small rt-del", "Delete", () => remove(r)));
      li.append(top, acts);
      return li;
    }
    function earlierRow(r) {
      const li = el("li", "rt-row off");
      const top = el("div", "rt-row-top");
      const main = el("div", "rt-row-main");
      main.append(el("span", "rt-row-title", r.title || "Untitled"), el("span", "rt-row-meta", lastText(r) || r.describe || ""));
      top.append(main);
      const acts = el("div", "btn-row rt-row-acts");
      acts.append(button("btn-quiet small rt-del", "Delete", () => remove(r)));
      li.append(top, acts);
      return li;
    }
    async function setEnabled(r, on, ctl) {
      if (ctl) ctl.disabled = true;
      try { const doc = await req("PUT", `/api/routines/${encodeURIComponent(r.id)}`, { enabled: on }); await R.put(doc?.id ? doc : { ...r, enabled: on, paused_reason: on ? null : "user" }); }
      catch (e) { toast(e.message, { error: true }); paint(); }
    }
    async function remove(r) {
      const msg = r.kind === "reminder" ? `Delete ${r.title || "this reminder"}?` : `Delete ${r.title || "this routine"}? Its chat stays.`;
      if (!await Dialog.confirm(msg, { ok: "Delete", danger: true })) return;
      try { await req("DELETE", `/api/routines/${encodeURIComponent(r.id)}`); await R.load(true); toast("Deleted."); }
      catch (e) { toast(e.message, { error: true }); }
    }

    // ---- New and Edit: the card's form, with Save / Cancel
    function formBox(init, { save, onClose }) {
      busyEdit++;
      const box = el("div", "rt-edit");
      const f = R.form(init, { idPrefix: "set" });
      const err = el("p", "learn-err"); err.setAttribute("role", "alert"); err.hidden = true;
      const ok = button("btn-primary small", init.id ? "Save" : init.kind === "routine" ? "Start routine" : "Set reminder");
      const cancel = button("btn-quiet small", "Cancel");
      const acts = el("div", "btn-row");
      acts.append(ok, cancel);
      box.append(f.node, acts, err);
      let closed = false;
      const close = () => { if (closed) return; closed = true; busyEdit--; onClose(); if (!busyEdit && dirty) paint(); };
      cancel.addEventListener("click", close);
      ok.addEventListener("click", async () => {
        err.hidden = true;
        await f.settle();
        const problem = f.check();
        if (problem) { err.textContent = problem; err.hidden = false; return; }
        ok.disabled = cancel.disabled = true;
        try { await save(f.value()); close(); await R.load(true); }
        catch (e) { err.textContent = e.message || "Couldn't save. Try again."; err.hidden = false; ok.disabled = cancel.disabled = false; }
      });
      box.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
      requestAnimationFrame(() => f.focus());
      return box;
    }
    function openNew(kind) {
      const k = kinds[kind];
      if (k.slot.firstChild) { k.slot.querySelector("input")?.focus(); return; }
      const btn = kind === "routine" ? newRoutine : newReminder;
      btn.hidden = true;
      const d = R.data || {};
      k.slot.append(formBox({ kind, tz: R.zone(), zone: d.zone, schedule: null, mode: "balanced", web: true }, {
        save: (v) => req("POST", "/api/routines", { kind, title: v.title, text: v.text, schedule: v.schedule, tz: v.tz, ...(kind === "routine" ? { mode: v.mode, web: v.web } : {}) }),
        onClose: () => { k.slot.replaceChildren(); btn.hidden = false; btn.focus(); },
      }));
    }
    function edit(li, r) {
      const kids = [...li.childNodes];
      li.classList.add("editing");
      li.replaceChildren(formBox({ ...r }, {
        save: (v) => req("PUT", `/api/routines/${encodeURIComponent(r.id)}`, { title: v.title, text: v.text, schedule: v.schedule, ...(r.kind === "routine" ? { mode: v.mode, web: v.web } : {}) }),
        onClose: () => { li.classList.remove("editing"); li.replaceChildren(...kids); },
      }));
    }

    // ---- the zone
    zoneBtn.addEventListener("click", () => {
      if (!zoneBox.hidden) { zoneBox.hidden = true; zoneBtn.focus(); return; }
      const d = R.data || {};
      let zones = [];
      try { zones = Intl.supportedValuesOf("timeZone"); } catch {}
      const want = d.tz || R.zone();
      if (want && !zones.includes(want)) zones = [want, ...zones];
      if (R.zone() && !zones.includes(R.zone())) zones = [R.zone(), ...zones];
      const sel = el("select", "input");
      for (const z of zones) { const o = el("option", null, z.replace(/_/g, " ")); o.value = z; sel.append(o); }
      sel.value = want;
      const err = el("p", "learn-err"); err.setAttribute("role", "alert"); err.hidden = true;
      const save = button("btn-primary small", "Save", async () => {
        save.disabled = true; err.hidden = true;
        try {
          const r = await req("PUT", "/api/routines/zone", { tz: sel.value });
          zoneBox.hidden = true;
          toast(`Times are in ${r?.zone || sel.value}.${r?.moved ? ` Moved ${r.moved} ${r.moved === 1 ? "routine or reminder" : "routines and reminders"} with it.` : ""}`);
          await R.load(true);
          zoneBtn.focus();
        } catch (e) { err.textContent = e.message; err.hidden = false; save.disabled = false; }
      });
      const here = R.zone() && R.zone() !== sel.value ? button("btn-quiet small", "Use this device's", () => { sel.value = R.zone(); }) : null;
      const acts = el("div", "btn-row");
      acts.append(save, ...(here ? [here] : []), button("btn-quiet small", "Cancel", () => { zoneBox.hidden = true; zoneBtn.focus(); }));
      const f = el("div", "field");
      const l = el("label", "field-label", "Time zone"); l.htmlFor = sel.id = "rt-zone-" + Math.random().toString(36).slice(2, 8);
      f.append(l, sel);
      zoneBox.replaceChildren(f, acts, err);
      zoneBox.hidden = false;
      sel.focus();
    });

    // ---- waiting for OK (the same cards as in a chat)
    function paintWaiting() {
      const ps = window.Learning?.forRoutines?.() || [];
      const ids = new Set(ps.map((x) => String(x.id)));
      const kept = [...wList.children].filter((li) => ids.has(li.dataset.pid) || li.querySelector(".learn-done"));
      const have = new Set(kept.map((li) => li.dataset.pid));
      waiting.hidden = !ps.length && !kept.length;
      wHead.textContent = ps.length ? `Waiting to start (${ps.length})` : "Nothing waiting to start";
      wList.replaceChildren(...kept, ...ps.filter((x) => !have.has(String(x.id))).map((x) => {
        const li = el("li"); li.dataset.pid = String(x.id);
        li.append(R.card(x, { source: true, onDone: () => R.load(true).catch(() => {}) }));
        return li;
      }));
    }

    // ---- to-dos
    let todoSeq = 0;
    async function loadTodos() {
      const n = ++todoSeq;
      try {
        const t = await R.todos.list();
        if (n !== todoSeq) return;
        paintTodos(t || {});
      } catch (e) { todoErr.textContent = e.message; todoErr.hidden = false; }
    }
    function todoRow(t, done) {
      const li = el("li", "rt-todo-row");
      const lab = el("label", "rt-check");
      const box = el("input"); box.type = "checkbox"; box.checked = done;
      box.addEventListener("change", async () => {
        box.disabled = true;
        try { await R.todos.set(t.id, box.checked); } catch (e) { box.checked = !box.checked; box.disabled = false; toast(e.message, { error: true }); }
      });
      lab.append(box, el("span", null, t.text));
      const del = el("button", "icon-btn"); del.type = "button";
      del.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>';
      del.dataset.tooltip = "Delete";
      del.setAttribute("aria-label", `Delete "${t.text}"`);
      del.addEventListener("click", async () => {
        del.disabled = true;
        try { await R.todos.remove(t.id); } catch (e) { del.disabled = false; toast(e.message, { error: true }); }
      });
      li.append(lab, del);
      return li;
    }
    function paintTodos(t) {
      const open = t.open || [], done = t.done || [];
      openList.replaceChildren(...open.map((x) => todoRow(x, false)));
      doneList.replaceChildren(...done.map((x) => todoRow(x, true)));
      todoEmpty.hidden = !!open.length;
      doneHead.hidden = doneList.hidden = clearRow.hidden = !done.length;
    }
    todoForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      const text = todoInput.value.trim();
      if (!text) return;
      todoAdd.disabled = true; todoErr.hidden = true;
      try { await R.todos.add(text); todoInput.value = ""; }
      catch (e2) { todoErr.textContent = e2.message; todoErr.hidden = false; }
      finally { todoAdd.disabled = false; todoInput.focus(); }
    });
    clearBtn.addEventListener("click", async () => {
      clearBtn.disabled = true;
      try { await R.todos.clearDone(); } catch (e) { toast(e.message, { error: true }); }
      finally { clearBtn.disabled = false; }
    });

    // ---- follow changes while the page is open (a rebuilt Settings page drops these)
    let seen = false;
    const offR = R.on(() => { if (!sec.isConnected && seen) { offR(); return; } paint(); });
    const offT = R.todos.on(() => { if (!sec.isConnected && seen) { offT(); return; } loadTodos(); });
    const offL = window.Learning?.on(() => { if (!sec.isConnected && seen) { offL?.(); return; } paintWaiting(); });
    requestAnimationFrame(() => { seen = sec.isConnected; });
    paint(); paintWaiting();
    R.load(true).catch((e) => { about.textContent = e.message; });
    loadTodos();
    return sec;
  }

  // ------------------------------------------------------------ notifications
  // Per device: each browser or Home Screen app subscribes on its own (static/notify.js).
  function notificationsSection() {
    const P = window.Push;
    const sec = el("section", "set-section");
    const state = el("p", "notify-state");
    const steps = el("ol", "notify-steps");
    const btns = el("div", "btn-row");
    const toggle = el("button", "btn-primary"); toggle.type = "button";
    const test = el("button", "btn-quiet", "Send a test"); test.type = "button";
    btns.append(toggle, test);
    // what notifies you, per event: a card in the app, a system notification while you're away, both
    const hasCode = document.querySelector('.modes [data-mode="code"]')?.hidden === false;
    const EVENTS = [
      ["waiting", "Approval requests", "A Code session requests permission to run a command, edit a file, or install a package.", hasCode],
      ["chat", "Chat replies", "A reply finished while you were in another chat or away.", true],
      ["code", "Code tasks", "A Code session finished its turn.", hasCode],
      ["image", "Images", "Your images are ready.", true],
      ["reminder", "Reminders", "A reminder you set is due. Sent even while you're using Shiel.", true],
    ].filter((e) => e[3]);
    const all0 = P?.allPrefs?.() || { inapp: {}, system: {} };
    const grid = el("table", "notify-grid");
    const head = el("tr");
    head.append(el("th", null, "Notify me about"), el("th", null, "In app"), el("th", null, "System"));
    for (const th of head.children) th.scope = "col";
    grid.append(el("thead"));
    grid.firstChild.append(head);
    const body = el("tbody");
    const systemSwitches = [];
    const swCell = (channel, key, label) => {
      const td = el("td");
      const input = el("input"); input.type = "checkbox"; input.className = "switch"; input.setAttribute("role", "switch");
      input.checked = all0[channel]?.[key] !== false;
      input.setAttribute("aria-label", `${label}: ${channel === "inapp" ? "in the app" : "system notification"}`);
      input.addEventListener("change", async () => {
        try { await P.setPref(channel, key, input.checked); }
        catch (e) { input.checked = !input.checked; window.appShell.toast(e.message, { error: true }); }
      });
      if (channel === "system") systemSwitches.push(input);
      td.append(input);
      return td;
    };
    for (const [key, label, hint] of EVENTS) {
      const tr = el("tr");
      const name = el("td", "notify-event");
      name.append(el("span", "field-label", label), el("span", "field-hint", hint));
      tr.append(name, swCell("inapp", key, label), swCell("system", key, label));
      body.append(tr);
    }
    grid.append(body);
    const gridNote = el("p", "field-hint");
    // clearing unread marks: the dots and row marks of finished chats, Code sessions and images.
    // Work still running or waiting for an OK is live state, not unread: it stays marked.
    const markAll = el("button", "btn-quiet", "Mark everything as read");
    markAll.type = "button";
    const markRow = el("div", "btn-row");
    markRow.append(markAll);
    sec.append(h2("Notifications"),
      el("p", "field-hint", "In-app banners show pending approvals and finished tasks. System notifications reach this device even when the app is closed. Configured per device."),
      state, steps, btns, grid, gridNote,
      el("p", "field-hint", "Clears the dots and marks on finished chats, Code sessions and images. Work still running or waiting for your OK stays marked."),
      markRow);

    let isOn = false;   // known before a click: Safari asks for permission only straight from the tap
    function stepsFor(lines) {
      steps.replaceChildren(...lines.map((t) => el("li", null, t)));
      steps.hidden = !lines.length; steps.classList.toggle("single", lines.length === 1);
    }
    function systemColumn(on, why) {
      for (const i of systemSwitches) i.disabled = !on;
      gridNote.textContent = on ? "" : why;
      gridNote.hidden = on;
    }
    async function paint() {
      stepsFor([]);
      test.hidden = true; toggle.hidden = false; toggle.disabled = false;
      systemColumn(false, "Turn on system notifications above to choose which ones this device gets.");
      if (!P || (!P.supported && !P.needsInstall)) {
        state.textContent = "This browser can't show notifications from websites."; state.dataset.state = "off";
        systemColumn(false, "System notifications aren't available in this browser.");
        toggle.hidden = true; return;
      }
      if (P.needsInstall) {
        state.textContent = "On iPhone and iPad, notifications work in the Shiel app on your Home Screen (iOS 16.4 or later)."; state.dataset.state = "attention";
        stepsFor(["In Safari, tap the Share button.", "Choose Add to Home Screen, then Add.",
          "Open Shiel from your Home Screen and come back here to turn notifications on."]);
        systemColumn(false, "System notifications need the Home Screen app.");
        toggle.hidden = true; return;
      }
      const st = await P.status();
      if (st.permission === "denied") {
        state.textContent = "Notifications are blocked for this site."; state.dataset.state = "attention";
        stepsFor([P.isIOS ? "Open the Settings app, then Notifications, then Shiel, and allow notifications."
          : "Allow notifications for this site in your browser's site settings, then reload the page."]);
        systemColumn(false, "System notifications are blocked for this site.");
        toggle.hidden = true; return;
      }
      isOn = st.on;
      state.textContent = st.on ? "System notifications are on for this device." : "System notifications are off for this device.";
      state.dataset.state = st.on ? "on" : "off";
      toggle.textContent = st.on ? "Turn off" : "Turn on notifications";
      toggle.className = st.on ? "btn-quiet" : "btn-primary";
      test.hidden = !st.on;
      systemColumn(st.on, "Turn on system notifications above to choose which ones this device gets.");
    }
    toggle.addEventListener("click", async () => {
      toggle.disabled = true;
      try {
        if (isOn) { await P.disable(); window.appShell.toast("Notifications are off for this device."); }
        else { await P.enable(); window.appShell.toast("Notifications are on for this device."); }
      } catch (e) { window.appShell.toast(e.message, { error: true, ms: 7000 }); }
      paint();
    });
    test.addEventListener("click", async () => {
      test.disabled = true;
      try { await P.test(); window.appShell.toast("Sent. It can take a few seconds to arrive."); }
      catch (e) { window.appShell.toast(e.message, { error: true }); }
      finally { test.disabled = false; }
    });
    // offered only while something is unread; follows activity while the page is open
    // (a rebuilt Settings page drops these)
    const paintMarkAll = () => { markAll.disabled = !window.Activity?.unread(); };
    let seen = false;
    const offA = window.Activity?.on(() => { if (!sec.isConnected && seen) { offA(); return; } paintMarkAll(); });
    requestAnimationFrame(() => { seen = sec.isConnected; });
    paintMarkAll();
    markAll.addEventListener("click", async () => {
      markAll.disabled = true;
      try {
        const n = await window.Activity.markAllSeen();
        window.appShell.toast(n ? "Marked everything as read." : "Everything is already read.");
      } catch (e) {
        window.appShell.toast(e.message, { error: true });
      } finally {
        paintMarkAll();
      }
    });
    paint();
    return sec;
  }

  // ------------------------------------------------------------ coding agents
  // Shown only to accounts the server lets use the model API (/api/config says api_access): admins in
  // api_key_viewers see the shared key, accounts in api_users a key of their own that they can replace.
  async function copy(text, done) {
    try { await navigator.clipboard.writeText(text); window.appShell.toast(done); }
    catch { window.appShell.toast("Couldn't copy. Show the value, then select and copy it.", { error: true }); }
  }

  function copyField(label, hint, value, secret = false) {
    const f = el("div", "field");
    f.append(el("span", "field-label", label));
    if (hint) f.append(el("p", "field-hint", hint));
    const row = el("div", "copy-row");
    const v = el("code", "copy-value");
    let shown = !secret;
    const paint = () => { v.textContent = shown ? value : "•".repeat(24); v.classList.toggle("masked", !shown); };
    paint();
    row.append(v);
    if (secret) {
      const t = el("button", "btn-quiet", "Show"); t.type = "button"; t.setAttribute("aria-pressed", "false");
      t.setAttribute("aria-label", `Show ${label.toLowerCase()}`);
      t.onclick = () => { shown = !shown; paint(); t.textContent = shown ? "Hide" : "Show"; t.setAttribute("aria-pressed", String(shown)); };
      row.append(t);
    }
    const c = el("button", "btn-quiet", "Copy"); c.type = "button"; c.setAttribute("aria-label", `Copy ${label.toLowerCase()}`);
    c.onclick = () => copy(value, `Copied ${label.toLowerCase()}.`);
    row.append(c);
    f.append(row);
    return f;
  }

  function agentsSection() {
    const sec = el("section", "set-section");
    sec.hidden = true;
    const body = el("div", "agent-fields");
    const intro = el("p", "field-hint", "Use the model from Claude Code, Cursor, and other coding tools. Private to your account. Anyone with this key can use the model, so keep it secret.");
    sec.append(h2("Coding agents"), intro, body);
    let loaded = false;
    sec.load = async () => {
      if (loaded) return;
      loaded = true; sec.hidden = false;
      body.replaceChildren(el("p", "field-hint", "Loading…"));
      let info;
      try { info = await window.Api.req("GET", "/api/api-key"); }
      catch (e) { loaded = false; body.replaceChildren(el("p", "field-hint", `Couldn't load the key: ${e.message}`)); return; }
      paint(info);
    };
    function paint(info) {
      if (info.own) intro.textContent = "Use the model from Claude Code, Cursor, and other coding tools. This key is unique to your account: keep it secret, and generate a new one if it's exposed.";
      const fields = [];
      if (info.url) fields.push(copyField("Address", `Tools that speak the OpenAI API need ${info.url}/v1. Tools that speak the Anthropic API use it as is.`, info.url));
      fields.push(copyField("API key", "Send it as a bearer token, or as x-api-key for the Anthropic API.", info.key, true));
      const models = info.models?.length ? info.models : info.model ? [info.model] : [];
      if (models.length === 1) fields.push(copyField("Model", null, models[0]));
      else if (models.length > 1) {
        const box = el("div", "field");
        box.append(el("span", "field-label", "Models"),
          el("p", "field-hint", "The same model under different names: pick one in your tool. Names that turn on an adapter, like -unfiltered, work with OpenAI-API tools such as Qwen Code, Cursor, and Cline, not with Claude Code."));
        for (const m of models) {
          const row = el("div", "copy-row");
          const c = el("button", "btn-quiet", "Copy"); c.type = "button"; c.setAttribute("aria-label", `Copy ${m}`);
          c.onclick = () => copy(m, `Copied ${m}.`);
          row.append(el("code", "copy-value", m), c);
          box.append(row);
        }
        fields.push(box);
      }
      if (info.url) {
        const env = [`ANTHROPIC_BASE_URL=${info.url}`, `ANTHROPIC_AUTH_TOKEN=${info.key}`]
          .concat(info.model ? [`ANTHROPIC_MODEL=${info.model}`, `ANTHROPIC_SMALL_FAST_MODEL=${info.model}`] : []);
        const cc = el("button", "btn-quiet", "Copy Claude Code setup"); cc.type = "button";
        cc.onclick = () => copy(`export ${env.join(" ")}`, "Copied. Paste it into a terminal, then run claude.");
        const box = el("div", "field");
        const row = el("div", "btn-row"); row.append(cc);
        box.append(el("span", "field-label", "Claude Code"),
          el("p", "field-hint", "Copies an export line with the address, key, and model. Paste it into a terminal before running claude."), row);
        fields.push(box);
      }
      if (info.own) {
        const box = el("div", "field");
        const row = el("div", "btn-row");
        const b = el("button", "btn-quiet", "Generate new key"); b.type = "button";
        b.onclick = async () => {
          if (!await Dialog.confirm("Generate a new API key? The current key stops working immediately, and any tools using it will need the new key.", { ok: "Generate", danger: true })) return;
          b.disabled = true;
          try { paint(await window.Api.req("POST", "/api/api-key", {})); window.appShell.toast("New key generated. The old key no longer works."); }
          catch (e) { b.disabled = false; window.appShell.toast(`Couldn't generate a new key: ${e.message}`, { error: true }); }
        };
        row.append(b);
        const made = info.created ? `Created ${new Date(info.created * 1000).toLocaleDateString(UI_LANG, { dateStyle: "medium" })}. ` : "";
        box.append(el("span", "field-label", "Rotate key"),
          el("p", "field-hint", `${made}Generating a new key replaces the current one immediately.`), row);
        fields.push(box);
      }
      body.replaceChildren(...fields);
    }
    return sec;
  }

  // ------------------------------------------------------------ image: Civitai API key
  // The key is sent once, checked with Civitai by the server and kept in a file on the Mac;
  // the page only ever learns whether there is one and its last 4 characters.
  function imageSection() {
    const input = el("input"); input.type = "password"; input.id = "set-civitai-key";
    input.autocomplete = "off"; input.spellcheck = false; input.setAttribute("autocapitalize", "off");
    const save = el("button", "btn-quiet", "Save"); save.type = "button";
    const remove = el("button", "btn-danger", "Remove key"); remove.type = "button";
    const label = el("label", "field-label", "Civitai API key"); label.htmlFor = input.id;
    const hint = el("p", "field-hint", "Image mode uses this key to find and download LoRAs that require a Civitai account. Stored on the server and never shown again. ");
    hint.id = "civitai-key-hint";
    const link = el("a", null, "Get a key on civitai.com"); link.href = "https://civitai.com/user/account";
    link.target = "_blank"; link.rel = "noopener noreferrer";
    hint.append(link, ".");
    const status = el("p", "field-hint"); status.id = "civitai-key-status"; status.setAttribute("role", "status");
    input.setAttribute("aria-describedby", `${hint.id} ${status.id}`);
    const row = el("div", "mem-add key-row"); row.append(input, save);
    const f = el("div", "field"); f.append(label, hint, row, status);
    const btns = el("div", "btn-row"); btns.append(remove); btns.style.display = "none";

    function paint(st, note) {
      const where = st.set ? `A key ending in ${st.hint} is saved.` : "No key saved.";
      status.textContent = note ? `${note} ${where}` : where;
      input.placeholder = st.set ? "Paste a new key to replace it" : "Paste your key";
      btns.style.display = st.set ? "" : "none";  // no empty row below the field
    }
    async function submit() {
      const key = input.value.trim();
      if (!key) { input.focus(); return; }
      save.disabled = true; status.textContent = "Checking the key with Civitai…";
      try {
        const st = await window.Api.req("POST", "/api/image/civitai-key", { key });
        input.value = "";
        paint(st, !st.checked ? "Saved, but Civitai couldn't be reached to check it."
          : st.user ? `Saved. Authenticated as ${st.user}.` : "Saved. Civitai accepted the key.");
      } catch (e) { status.textContent = e.message; }
      finally { save.disabled = false; }
    }
    save.onclick = submit;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(); } });
    remove.onclick = async () => {
      if (!await Dialog.confirm("Remove the Civitai API key? Downloads that require a Civitai account will stop working.", { ok: "Remove", danger: true })) return;
      try { paint(await window.Api.req("DELETE", "/api/image/civitai-key")); }
      catch (e) { status.textContent = e.message; }
    };
    status.textContent = "Loading…";
    window.Api.req("GET", "/api/image/civitai-key").then((st) => paint(st)).catch((e) => { status.textContent = e.message; });
    return section("Image", f, btns);
  }

  // ------------------------------------------------------------ profiles
  const profilesList = () => (Array.isArray(S().profiles) ? S().profiles : []);
  const setProfile = (pid, patch) => window.Api.setSettings({ profiles: profilesList().map((p) => (p.id === pid ? { ...p, ...patch } : p)) });
  const MAX_PROFILES = 8, KNOWLEDGE_CHARS = 24000, MAX_MEMORIES = 200;

  function profilesSection() {
    const sec = el("section", "set-section");
    sec.append(h2("Profiles"),
      el("p", "field-hint", "Each profile has its own chats, instructions, knowledge, and memory. Switch between them at the top of the chat list; a chat keeps the profile it started with."));
    // A profile's About, Instructions, knowledge notes and memories are Markdown notes in the account's
    // Obsidian vault (shiel/chat/profile_vault.py), opened in the note panel (vault-doc.js). Without a vault
    // (the host turned the default off, or it couldn't be made) the older fields keep them in settings.
    let vstate = { pid: null, data: undefined, error: null };   // data: the vault listing, null: no vault
    const vaultPainters = new Set();
    async function loadVault(pid) {
      vstate = { pid, data: undefined, error: null };
      try {
        const r = await window.Api.req("GET", `/api/profiles/${encodeURIComponent(pid)}/vault`);
        if (vstate.pid === pid) vstate = { pid, data: r.vault ? r : null, error: null };
      } catch (e) { if (vstate.pid === pid) vstate = { pid, data: undefined, error: e.message || "Couldn't read the Obsidian vault." }; }
    }
    async function refreshVault() {
      const pid = vstate.pid;
      if (!pid) return;
      try {
        const r = await window.Api.req("GET", `/api/profiles/${encodeURIComponent(pid)}/vault`);
        if (vstate.pid !== pid || !r.vault) return;
        vstate = { pid, data: r, error: null };
        for (const fn of [...vaultPainters]) fn();
      } catch {}
    }
    function openNote(pid, path, title, from, extra = {}) {
      const d = vstate.data;
      window.VaultDoc?.open({ profile: pid, path, title, from, folder: d?.folder, vault: d?.vault, ...extra,
        onChange: () => { refreshVault(); extra.onChange?.(); },
        onClose: () => markOpen() });
      markOpen(path);
    }
    function markOpen(path = window.VaultDoc?.current) {
      for (const b of editor.querySelectorAll("[data-note]")) {
        if (b.dataset.note === path) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
      }
    }
    function noteRow(pid, n, title, empty) {
      const li = el("li");
      const b = el("button", "vault-row"); b.type = "button"; b.dataset.note = n.path;
      const t = el("span", "vault-row-text");
      t.append(el("span", "vault-row-title", title || n.title), el("span", "vault-row-sub", n.missing || !n.excerpt ? empty : n.excerpt));
      b.append(t, el("span", "vault-row-chev"));
      b.onclick = () => openNote(pid, n.path, title || n.title, b, { kind: n.kind, empty });
      li.append(b);
      return li;
    }
    function vaultWhere(d) {
      const p = el("p", "field-hint vault-where");
      p.append(`Saved as Markdown in your Obsidian vault, in ${d.folder}. Edits made in Obsidian apply to the next reply. `);
      if (d.vault?.local) {
        const a = el("a", null, "Open in Obsidian");
        a.href = `obsidian://open?path=${encodeURIComponent(`${d.vault.root}/${d.folder}`)}`;
        p.append(a);
      }
      return p;
    }
    const tabs = el("div", "profile-tabs"), editor = el("div", "profile-editor");
    sec.append(tabs, editor);

    // A profile's settings come in three groups. Wide: collapsible rows (Personal info starts open).
    // Narrow: a menu of rows; picking one shows only that group, and the header's back arrow returns.
    const openGroups = new Set();
    const pageEl = () => root.querySelector(".settings");
    const isNarrow = () => { const pg = pageEl(); return !!pg && pg.clientWidth < 44 * parseFloat(getComputedStyle(document.documentElement).fontSize); };
    function group(key, title, summary, children) {
      const g = el("section", "pf-group"); g.dataset.group = key;
      const head = el("button", "pf-head"); head.type = "button";
      const text = el("span", "pf-text"); text.append(el("span", "pf-title", title), el("span", "pf-sum", summary));
      head.append(text, el("span", "pf-chev"));
      const body = el("div", "pf-body"); body.append(...children);
      // animate: a click on the head springs the body's height (Disclose); data-closing lets the chevron turn back at once
      const setOpen = (on, animate) => {
        head.setAttribute("aria-expanded", String(on));
        if (on) openGroups.add(key); else openGroups.delete(key);
        const D = animate && !isNarrow() ? window.Disclose : null;
        if (!D) { window.Disclose?.cancel(body); g.removeAttribute("data-closing"); g.classList.toggle("open", on); return; }
        if (on) { g.removeAttribute("data-closing"); g.classList.add("open"); D.open(body); }
        else { g.setAttribute("data-closing", ""); D.close(body, () => { g.removeAttribute("data-closing"); if (!openGroups.has(key)) g.classList.remove("open"); }); }
      };
      setOpen(openGroups.has(key));
      g.openGroup = () => {
        if (isNarrow()) enter(key, title); else setOpen(true);
      };
      head.addEventListener("click", () => { if (isNarrow()) enter(key, title); else setOpen(!openGroups.has(key), true); });
      g.append(head, body);
      return g;
    }
    function enter(key, title) {
      const pg = pageEl(); if (!pg) return;
      if (!pg.dataset.sub) stepDown();
      pg.dataset.sub = key; pg.dataset.subLabel = title; pg.scrollTop = 0;
      pg.dispatchEvent(new Event("subchange"));
      window.Anim?.enter(pg.querySelector(`.pf-group[data-group="${key}"]`), "slideX", { dir: "right" });   // forward: in from the right
    }

    function paintTabs() {
      const ps = profilesList();
      // first open: the profile with notes waiting for your OK, if any (the Settings link's count leads here)
      if (!ps.some((p) => p.id === editing)) editing = (ps.find((p) => window.Learning?.forProfile(p.id).length) || ps[0])?.id || null;
      const g = choice("profile-tab", ps.map((p) => [p.id, p.name || "Untitled"]), editing, async (v) => {
        if (window.VaultDoc?.current && !await window.VaultDoc.close()) { paintTabs(); return; }
        editing = v; paintTabs(); paintEditor();
      });
      g.setAttribute("aria-label", "Profile to edit");
      const add = el("button", "btn-quiet", "New profile"); add.type = "button";
      add.hidden = ps.length >= MAX_PROFILES;
      add.onclick = () => {
        const id = "p" + Math.random().toString(36).slice(2, 8);
        window.Api.setSettings({ profiles: [...ps, { id, name: "New profile", lora: 0, about: "", instructions: "", notes: "", files: [], memory: true, review: true }] }, { now: true });
        editing = id; paintTabs(); paintEditor();
        editor.querySelector("input")?.select();
      };
      tabs.replaceChildren(g, add);
    }

    function paintEditor() {
      const p = profilesList().find((x) => x.id === editing);
      editor.replaceChildren();
      vaultPainters.clear();
      if (!p) return;
      const id = p.id;
      if (vstate.pid !== id) {   // first look at this profile: find out where its notes are, then paint
        editor.append(el("p", "field-hint", "Loading…"));
        loadVault(id).then(() => { if (editing === id) paintEditor(); });
        vstate.pid = id;
        return;
      }
      if (vstate.data === undefined && !vstate.error) { editor.append(el("p", "field-hint", "Loading…")); return; }
      const inVault = !!vstate.data || !!vstate.error;

      const nm = el("input"); nm.type = "text"; nm.maxLength = 40; nm.value = p.name || "";
      nm.addEventListener("input", () => { setProfile(id, { name: nm.value }); clearTimeout(nm.t); nm.t = setTimeout(paintTabs, 300); });
      const lora = sw("Unfiltered adapter", "Applies the unfiltered adapter to replies, turns SafeSearch off for web searches, and allows unfiltered image prompts.",
        p.lora > 0, (v) => setProfile(id, { lora: v ? 1 : 0 }));
      lora.classList.add("adapter-row"); lora.hidden = !loraAvailable;
      const about = el("textarea"); about.rows = 3; about.maxLength = 3000; about.value = p.about || "";
      about.placeholder = "Background, role, or interests you want Shiel to keep in mind.";
      about.addEventListener("input", () => setProfile(id, { about: about.value }));
      const instr = el("textarea"); instr.rows = 3; instr.maxLength = 3000; instr.value = p.instructions || "";
      instr.placeholder = "Tone, length, format, or rules Shiel should follow.";
      instr.addEventListener("input", () => setProfile(id, { instructions: instr.value }));

      const groups = el("div", "pf-groups");
      if (inVault) {
        if (vstate.error) {
          const err = el("p", "field-hint vault-error", `${vstate.error} `);
          const retry = el("button", "btn-quiet small", "Try again"); retry.type = "button";
          retry.onclick = () => { vstate.pid = null; paintEditor(); };
          err.append(retry);
          editor.append(err);
        } else editor.append(vaultWhere(vstate.data));
        const docs = el("ul", "vault-list");
        const paintDocs = () => {
          const d = vstate.data;
          docs.replaceChildren(...(d ? [
            noteRow(id, d.about, "About you", "Nothing written yet. Shiel reads this at the start of every chat with this profile."),
            noteRow(id, d.instructions, "Instructions", "Tone, length, format, anything Shiel should always or never do."),
          ] : []));
          markOpen();
        };
        vaultPainters.add(paintDocs); paintDocs();
        groups.append(
          group("info", "Personal info", "Name, unfiltered adapter, what Shiel knows about you, and your instructions", [field("Name", null, nm), lora, docs]),
          group("knowledge", "Knowledge", "Notes and documents Shiel reads in every chat", knowledgeFields(p, true)),
          group("memory", "Memory", "What Shiel remembers across chats, and what it suggests remembering", memoryFields(p, true)));
      } else {
        groups.append(
          group("info", "Personal info", "Name, unfiltered adapter, what Shiel knows about you, and your instructions", [field("Name", null, nm), lora,
            field("What should Shiel know about you?", "Shiel reads this at the start of every chat with this profile.", about),
            field("Instructions", "Tone, length, format, anything Shiel should always or never do.", instr)]),
          group("knowledge", "Knowledge", "Notes and documents Shiel reads in every chat", knowledgeFields(p)),
          group("memory", "Memory", "What Shiel remembers across chats, and what it suggests remembering", memoryFields(p)));
      }
      editor.append(groups);

      if (profilesList().length > 1) {
        const del = el("button", "btn-danger", `Delete ${p.name || "this profile"}`); del.type = "button";
        del.onclick = async () => {
          const rest = profilesList().filter((x) => x.id !== id);
          if (!await Dialog.confirm(`Delete the ${p.name} profile and everything it remembers? Its chats stay, and continue with ${rest[0].name}. This can't be undone.`, { ok: "Delete", danger: true })) return;
          del.disabled = true;
          try {
            await window.Api.deleteProfile(id);
            if (window.VaultDoc?.current?.startsWith(`${vstate.data?.folder}/`)) { window.VaultDoc.close(); }
            editing = null; paintTabs(); paintEditor(); window.appShell.toast(`Deleted ${p.name}.`);
          }
          catch (e) { del.disabled = false; window.appShell.toast(e.message, { error: true }); }
        };
        const row = el("div", "btn-row profile-delete"); row.append(del);
        editor.append(row);
      }
    }

    function knowledgeFields(p, inVault = false) {
      const id = p.id;
      const notes = el("textarea"); notes.rows = 5; notes.maxLength = 12000; notes.value = p.notes || "";
      notes.placeholder = "Facts, references, or context Shiel should have in every chat with this profile.";
      notes.addEventListener("input", () => setProfile(id, { notes: notes.value }));

      const box = el("div", "field");
      const lab = el("span", "field-label", "Documents");
      const hint = el("p", "field-hint");
      const list = el("ul", "kn-files");
      const pick = el("input"); pick.type = "file"; pick.multiple = true; pick.hidden = true;
      pick.accept = ".pdf,.docx,.txt,.md,.markdown,.csv,.json,.html,.xml,.yaml,.yml,text/*,application/pdf";
      const addBtn = el("button", "btn-quiet", "Add documents"); addBtn.type = "button";
      addBtn.onclick = () => pick.click();
      const files = () => profilesList().find((x) => x.id === id)?.files || [];
      function paint() {
        const fs = files();
        list.replaceChildren(...fs.map((f) => {
          const li = el("li");
          const a = el("a", null, f.name); a.href = window.Api.fileUrl(f.id); a.target = "_blank"; a.rel = "noopener";
          const size = el("span", "kn-size", f.chars ? `${f.chars.toLocaleString()} characters` : "");
          const rm = el("button", "icon-btn", ""); rm.type = "button"; rm.setAttribute("aria-label", `Remove ${f.name}`); rm.dataset.tooltip = "Remove";
          rm.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
          rm.onclick = () => { setProfile(id, { files: files().filter((x) => x.id !== f.id) }); paint(); };
          li.append(a, size, rm);
          return li;
        }));
        const total = fs.reduce((n, f) => n + (f.chars || 0), 0);
        hint.textContent = total > KNOWLEDGE_CHARS
          ? `Shiel sees the first ${KNOWLEDGE_CHARS.toLocaleString()} characters in every chat and reads the rest when it needs to.`
          : "PDF, Word, and text files. Included in every chat under this profile; large files use more context.";
        addBtn.hidden = fs.length >= 10;
      }
      pick.addEventListener("change", async () => {
        const chosen = [...pick.files]; pick.value = "";
        addBtn.disabled = true; addBtn.textContent = "Adding…";
        for (const file of chosen) {
          try {
            const f = await window.Api.upload(file, file.name);
            if (f.kind !== "document") { window.appShell.toast(`${file.name} isn't a document (PDF, Word, or text).`, { error: true }); continue; }
            setProfile(id, { files: [...files(), { id: f.id, name: f.name, kind: "document", chars: f.chars }].slice(0, 10) });
          } catch (e) { window.appShell.toast(`${file.name}: ${e.message}`, { error: true }); }
        }
        addBtn.disabled = false; addBtn.textContent = "Add documents";
        paint();
      });
      paint();
      const row = el("div", "btn-row"); row.append(addBtn, pick);
      box.append(lab, hint, list, row);
      if (!inVault) return [field("Notes", null, notes), box];

      // knowledge notes: Markdown files in Knowledge/, newest first
      const nbox = el("div", "field");
      const nhint = el("p", "field-hint");
      const nlist = el("ul", "vault-list");
      const newBtn = el("button", "btn-quiet", "New note"); newBtn.type = "button";
      const paintNotes = () => {
        const ns = vstate.data?.knowledge || [];
        nlist.replaceChildren(...ns.map((n) => noteRow(id, n, n.title, "Empty note")));
        nhint.textContent = ns.length ? "Shiel reads these notes in every chat with this profile, and opens longer ones when it needs them."
          : "No notes yet. Shiel also saves notes here when you ask it to in chat.";
        newBtn.hidden = !vstate.data;
        markOpen();
      };
      newBtn.onclick = async () => {
        const title = await Dialog.prompt({ title: "New note", label: "Title", placeholder: "Trip plans", ok: "Create",
          validate: (v) => (v.trim() ? "" : "Give the note a title.") });
        if (!title) return;
        newBtn.disabled = true;
        try {
          const n = await window.Api.req("POST", `/api/profiles/${encodeURIComponent(id)}/vault/notes`, { title });
          await refreshVault();
          openNote(id, n.path, n.title, nlist.querySelector(`[data-note="${CSS.escape(n.path)}"]`), { kind: "knowledge", edit: true });
        } catch (e) { window.appShell.toast(e.message, { error: true }); }
        finally { newBtn.disabled = false; }
      };
      vaultPainters.add(paintNotes); paintNotes();
      const nrow = el("div", "btn-row"); nrow.append(newBtn);
      nbox.append(el("span", "field-label", "Notes"), nhint, nlist, nrow);
      return [nbox, box];
    }

    function memoryFields(p, inVault = false) {
      const id = p.id;
      const box = el("div", "memory-box");
      const list = el("ul", "mem-list");
      const count = el("p", "field-hint");
      const input = el("input", "input"); input.type = "text"; input.maxLength = 300; input.placeholder = "Add something for Shiel to remember";
      input.setAttribute("aria-label", "New memory");
      const add = el("button", "btn-quiet", "Add"); add.type = "button";
      const clear = el("button", "btn-danger", "Forget everything"); clear.type = "button";
      let mems = [];
      function paint() {
        list.replaceChildren(...mems.map((m) => {
          const li = el("li");
          const rm = el("button", "icon-btn", ""); rm.type = "button"; rm.setAttribute("aria-label", `Forget: ${m.text}`); rm.dataset.tooltip = "Forget";
          rm.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
          // it sits right beside the row that opens the memory: a slightly-off tap must not forget it outright
          rm.onclick = async () => {
            if (!await Dialog.confirm(`Forget “${m.text.length > 80 ? m.text.slice(0, 79) + "…" : m.text}”? This deletes the memory note.`, { title: "Forget memory", ok: "Forget", danger: true })) return;
            try { await window.Api.deleteMemory(id, m.id); mems = mems.filter((x) => x.id !== m.id); paint(); }
            catch (e) { window.appShell.toast(e.message, { error: true }); }
          };
          if (inVault && vstate.data) {
            const path = `${vstate.data.folder}/Memories/m${m.id}.md`;
            const open = el("button", "mem-open", m.text); open.type = "button"; open.dataset.note = path;
            open.onclick = () => openNote(id, path, "Memory", open, { kind: "memory", onChange: reload });
            li.append(open, rm);
          } else li.append(el("span", null, m.text), rm);
          return li;
        }));
        markOpen();
        count.textContent = mems.length ? `${mems.length} of ${MAX_MEMORIES} notes. Shiel reads them at the start of every chat with this profile.`
          : "No memories yet. Ask Shiel to remember something in chat, or add one below.";
        clear.hidden = !mems.length;
      }
      async function submit() {
        const text = input.value.trim();
        if (!text) return;
        add.disabled = true;
        try { const m = await window.Api.addMemory(id, text); if (!mems.some((x) => x.id === m.id)) mems.push(m); input.value = ""; paint(); }
        catch (e) { window.appShell.toast(e.message, { error: true }); }
        finally { add.disabled = false; }
      }
      add.onclick = submit;
      input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); submit(); } });
      clear.onclick = async () => {
        if (!await Dialog.confirm(`Forget everything the ${p.name} profile remembers? This can't be undone.`, { ok: "Forget", danger: true })) return;
        try { await window.Api.clearMemories(id); mems = []; paint(); }
        catch (e) { window.appShell.toast(e.message, { error: true }); }
      };
      const addRow = el("div", "mem-add"); addRow.append(input, add);
      const tools = el("div", "btn-row"); tools.append(clear);

      // "Ask me before remembering": what Shiel wants to remember waits here (and under its reply)
      const ask = sw("Ask me before remembering", "Shiel suggests what to remember or forget, and nothing changes until you approve. Suggestions triggered by web pages or apps always require approval.",
        p.review === true, (v) => setProfile(id, { review: v }));
      const waiting = el("div", "mem-waiting");
      const waitHead = el("h4", "mem-waiting-head");
      const waitList = el("div", "mem-waiting-list");
      waiting.append(waitHead, waitList);
      const seen = new Map();   // every suggestion shown here, so an answered one keeps its line
      function paintWaiting() {
        const ps = window.Learning?.forProfile(id) || [];
        for (const x of ps) seen.set(x.id, { id: x.id, kind: x.kind, text: x.text });
        window.Learning?.fill(waitList, [...seen.values()], { source: true, onDone: (pp, status, result) => {
          if (status !== "approved") return;
          if (pp.kind === "memory" && result?.id && !mems.some((m) => m.id === result.id)) mems.push(result);
          if (pp.kind === "forget") mems = mems.filter((m) => String(m.id) !== String(pp.target_id));
          paint();
        } });
        waiting.hidden = !ps.length && !waitList.childElementCount;
        waitHead.textContent = ps.length ? `Pending review (${ps.length})` : "Nothing pending review.";
      }
      const off = window.Learning?.on(() => { if (!waiting.isConnected) { off?.(); return; } paintWaiting(); });
      paintWaiting();

      box.append(ask, waiting, count, list, addRow, tools);
      box.hidden = p.memory === false;
      const toggle = sw("Remember across chats", "Shiel saves what you tell it about yourself and recalls it in later chats with this profile. Other profiles never see it.",
        p.memory !== false, (v) => { setProfile(id, { memory: v }); box.hidden = !v; });
      count.textContent = "Loading…";
      function reload() { window.Api.listMemories(id).then((r) => { mems = r; if (box.isConnected) paint(); }).catch(() => {}); }
      window.Api.listMemories(id).then((r) => { mems = r; paint(); }).catch((e) => { count.textContent = `Couldn't load memories: ${e.message}`; });
      return [toggle, box];
    }

    paintTabs(); paintEditor();
    return sec;
  }

  // ------------------------------------------------------------ Code mode
  async function codeSection(sec) {
    // Same place as the Code page: the desktop's local service when "This computer" is chosen.
    const route = window.CodeRoute;
    const local = !!route?.isLocal();
    const api = (method, path, body) => window.Api.req(method, route ? route.path(path) : path, body);
    let status, plug;
    try { await route?.ensure(); [status, plug] = await Promise.all([api("GET", "/api/code/status"), api("GET", "/api/code/plugins")]); }
    catch (e) { sec.hidden = false; sec.replaceChildren(h2("Code"), el("p", "field-hint", e.message)); return; }
    sec.hidden = false;
    let paths = status.projects.filter((p) => !p.container && !p.self).map((p) => p.path);
    const projList = el("ul", "code-set-list");
    const addIn = el("input"); addIn.type = "text"; addIn.placeholder = "~/Projects/my-app"; addIn.autocapitalize = "off"; addIn.spellcheck = false;
    const addBtn = el("button", "btn-quiet", "Add"); addBtn.type = "button";
    const save = el("button", "btn-primary", "Save projects"); save.type = "button"; save.disabled = true;
    const paintProjects = () => {
      projList.replaceChildren(...paths.map((p) => {
        const info = status.projects.find((x) => x.path === p);
        const li = el("li"); li.append(el("span", "code-set-path", info?.label ? `${info.label} · ${p}` : p));
        if (info?.who) li.append(el("span", "field-hint code-set-who", info.who));
        const rm = el("button", "btn-quiet small", "Remove"); rm.type = "button";
        if (info && !info.manage) rm.disabled = true;
        rm.addEventListener("click", () => { paths = paths.filter((x) => x !== p); save.disabled = false; paintProjects(); });
        li.append(rm); return li;
      }));
    };
    addBtn.addEventListener("click", () => {
      const v = addIn.value.trim(); if (!v || paths.includes(v)) return;
      paths = [...paths, v]; addIn.value = ""; save.disabled = false; paintProjects();
    });
    addIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); addBtn.click(); } });
    save.addEventListener("click", async () => {
      save.disabled = true;
      try {
        const r = await api("PUT", "/api/code/projects", { projects: paths });
        paths = r.projects; paintProjects();
        window.appShell.toast("Saved. Code mode is restarting with these projects.");
      } catch (e) { window.appShell.toast(e.message, { error: true }); save.disabled = false; }
    });
    paintProjects();
    const addRow = el("div", "code-set-add field"); addRow.append(addIn, local ? desktopBrowse(addIn) : window.Browse.attach(addIn, { kind: "folder", title: "Choose a project folder" }), addBtn); addIn.setAttribute("aria-label", "Folder to add");

    // GitHub repos: cloned into throwaway containers on the Mac, added and removed on their own
    let repos = status.projects.filter((p) => p.container);
    const repoList = el("ul", "code-set-list");
    const repoIn = el("input"); repoIn.type = "text"; repoIn.placeholder = "owner/name or github.com link"; repoIn.autocapitalize = "off"; repoIn.spellcheck = false;
    repoIn.setAttribute("aria-label", "GitHub repository to add");
    const repoBtn = el("button", "btn-quiet", "Add"); repoBtn.type = "button";
    const paintRepos = (cloning = []) => {
      const rows = repos.map((p) => {
        const li = el("li");
        const t = el("span", "code-set-path"); t.append(el("strong", null, p.label || p.repo || p.name), el("span", "field-hint", ` ${[p.label && p.repo, p.branch].filter(Boolean).join(" · ")}`));
        const rm = el("button", "btn-danger small", "Remove"); rm.type = "button";
        rm.addEventListener("click", async () => {
          if (!await Dialog.confirm(`Remove ${p.repo || p.name}? ${local ? "Its folder on this computer" : "Its server folder"} and any unpushed changes will be deleted.`, { ok: "Remove", danger: true })) return;
          rm.disabled = true;
          try { await api("DELETE", "/api/code/repos?path=" + encodeURIComponent(p.path)); repos = repos.filter((x) => x !== p); paintRepos(); }
          catch (e) { window.appShell.toast(e.message, { error: true }); rm.disabled = false; }
        });
        li.append(t, rm); return li;
      });
      for (const j of cloning) rows.push(el("li", "field-hint", j.state === "error" ? `${j.repo}: couldn't clone (${j.error})` : `${j.repo}: cloning…`));
      repoList.replaceChildren(...(rows.length ? rows : [el("li", "field-hint", "None yet.")]));
    };
    const pollRepos = async () => {
      for (let i = 0; i < 450; i++) {
        await new Promise((r) => setTimeout(r, 2000));
        let s; try { s = await api("GET", "/api/code/status"); } catch { continue; }
        repos = s.projects.filter((p) => p.container); paintRepos(s.cloning || []);
        if (!(s.cloning || []).some((j) => j.state === "cloning")) return;
      }
    };
    repoBtn.addEventListener("click", async () => {
      const v = repoIn.value.trim(); if (!v) return;
      repoBtn.disabled = true;
      try { const r = await api("POST", "/api/code/repos", { repo: v }); repoIn.value = ""; paintRepos([{ repo: r.repo, state: "cloning" }]); pollRepos(); }
      catch (e) { window.appShell.toast(e.message, { error: true }); }
      finally { repoBtn.disabled = false; }
    });
    repoIn.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); repoBtn.click(); } });
    paintRepos(status.cloning || []);
    const repoRow = el("div", "code-set-add field"); repoRow.append(repoIn, repoBtn);

    // Admins only: the web UI's own folder as a project, to have Qwen Code work on this app
    let selfRow = null;
    if (!local && status.admin && status.self_dir) {
      selfRow = sw("Work in Shiel's own folder",
        `Adds ${status.self_dir} as a project, so Shiel can change this app itself in Code mode. Only admins see it. Changes to its code take effect when Shiel restarts.`,
        status.projects.some((p) => p.self), async (v) => {
          const input = selfRow.querySelector("input"); input.disabled = true;
          try {
            await api("PUT", "/api/code/self", { on: v });
            window.appShell.toast(v ? `Added. Select “${status.self_dir.split("/").filter(Boolean).pop()} (this app)” in Code mode.` : "Removed Shiel's folder from Code mode.");
          } catch (e) { input.checked = !v; window.appShell.toast(e.message, { error: true }); }
          finally { input.disabled = false; }
        });
    }

    const plugList = el("ul", "code-set-list");
    const paintPlugins = (items) => {
      if (!items.length) { plugList.replaceChildren(el("li", "field-hint", "None yet. Ask Shiel in Code mode to find one for something it can't do.")); return; }
      plugList.replaceChildren(...items.map((p) => {
        const li = el("li");
        const t = el("span", "code-set-path"); t.append(el("strong", null, p.name), el("span", "field-hint", ` ${[p.command, ...(p.args || [])].join(" ")}`));
        if (p.trust) t.append(el("span", "code-warn", " Trusted: its tools run without asking you."));
        const rm = el("button", "btn-danger small", "Remove"); rm.type = "button";
        rm.addEventListener("click", async () => {
          if (!await Dialog.confirm(`Remove the plugin “${p.name}”? Code mode will stop using it immediately.`, { ok: "Remove", danger: true })) return;
          rm.disabled = true;
          try { await api("DELETE", "/api/code/plugins/" + encodeURIComponent(p.name)); paintPlugins(items.filter((x) => x !== p)); }
          catch (e) { window.appShell.toast(e.message, { error: true }); rm.disabled = false; }
        });
        li.append(t, rm); return li;
      }));
    };
    paintPlugins(plug.plugins || []);
    const log = el("ul", "code-set-log");
    for (const i of (plug.installs || []).slice(0, 10)) {
      const li = el("li");
      li.append(el("span", "code-set-when", new Date(i.at * 1000).toLocaleString(UI_LANG, { dateStyle: "medium", timeStyle: "short" })),
        el("span", null, `${i.outcome === "allowed" ? "Allowed" : "Declined"}: ${i.target}`));
      li.title = i.command;
      log.append(li);
    }
    // admins: whether coding agents run in the sandbox, and what it covers
    const sb = status.sandbox;
    const sbNote = sb ? el("p", "field-hint code-set-sandbox",
      (sb.on ? `Sandbox on (${sb.backend === "seatbelt" ? "macOS sandbox" : "bubblewrap"}, network: ${{ off: "none", model: "model only", all: "open" }[sb.network]}). `
             : "Not sandboxed. ") + sb.detail +
      " It covers agents that run one process per session (Qwen Code, private, and other agent-protocol agents); the shared Qwen Code service isn't sandboxed per session. See the Linux guide in the Shiel docs.") : null;
    const qwenLine = el("p", "field-hint", status.up ? "Qwen Code is running." : "Qwen Code isn't running right now.");
    qwenLine.append(" ", el("span", "tag warn", "Experimental"));
    sec.replaceChildren(h2("Code"),
      qwenLine,
      ...(local ? [el("p", "field-hint", "Showing Code on this computer. To change the Shiel server's Code settings, choose Shiel server under Run on in the project menu in Code mode.")] : []),
      ...(sbNote ? [sbNote] : []),
      el("h3", null, "Projects"),
      el("p", "field-hint", "Local folders Shiel can access in Code mode. Folders you add are private until shared via the people button in Code mode. Saving restarts Code mode (active sessions stop; history is preserved)."),
      projList, addRow, el("div", "btn-row", null),
      ...(selfRow ? [selfRow] : []),
      el("h3", null, "GitHub repos"),
      el("p", "field-hint", local ? "Repositories are cloned into cache folders on this computer. Removing a repo deletes its folder and unpushed changes."
        : "Repositories are cloned into server cache folders. These folders are not isolated computers. Removing a repo deletes its folder and unpushed changes."),
      repoList, repoRow,
      el("h3", null, "Plugins"),
      el("p", "field-hint", "MCP servers and tools installed in Code mode."), plugList,
      ...(log.childNodes.length ? [el("h3", null, "Recent installs"), log] : []));
    sec.querySelector(".btn-row").append(save);
  }

  // "Browse…" for local Code: the desktop app's own folder chooser, since the folder must exist on
  // this computer (Browse.attach opens the chooser on the Shiel server's computer).
  function desktopBrowse(input) {
    const btn = el("button", "btn-quiet browse-btn", "Browse…"); btn.type = "button";
    btn.setAttribute("aria-label", "Browse for project folder");
    btn.hidden = !window.ShielDesktop?.pickFolder;
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try { const pick = await window.ShielDesktop.pickFolder(); if (pick?.path) { input.value = pick.path; input.focus(); } }
      catch (e) { window.appShell.toast(e.message, { error: true }); }
      finally { btn.disabled = false; }
    });
    return btn;
  }

  function labelled(text, control) {
    const f = el("div", "field");
    const l = el("span", "field-label", text);
    const id = "lbl-" + Math.random().toString(36).slice(2, 8);
    l.id = id; control.setAttribute("aria-labelledby", id);
    f.append(l, control);
    return f;
  }

  window.SettingsView = {
    open() {
      // rebuild each time so values come from the latest settings (another device may have changed them)
      build();
      root.scrollTop = 0;
      // came from the count of things waiting for your OK: go to them
      if (window.Learning?.takeJump()) pending = pending || ".mem-waiting:not([hidden])";
      const sub = /^#settings\/([\w-]+)/.exec(location.hash)?.[1];   // #settings/routines: that section
      if (sub && !pending && root.querySelector(`.set-page[data-sec="${sub}"]`)) pending = `.set-page[data-sec="${sub}"] > h2`;
      if (pending) { const sel = pending; pending = null; requestAnimationFrame(() => goTo(sel)); }
    },
    // Opens Settings (or stays) and brings the first element matching selector into view.
    show(selector) {
      if (!root.hidden && root.querySelector(".settings")) { goTo(selector); return; }
      pending = selector;
      window.appShell?.openSettings();
    },
  };
  let pending = null;
  function goTo(sel) {
    const w = root.querySelector(sel) || root.querySelector(".mem-waiting:not([hidden])");
    if (!w) return;
    const pg = w.closest(".set-page");
    if (pg && root.__nav) root.__nav.select(pg, true);
    w.closest(".pf-group")?.openGroup();
    w.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    const h = w.matches("h2, h3, [tabindex]") ? w : w.querySelector("h2, h3, .mem-waiting-head");
    if (h) { if (!h.hasAttribute("tabindex")) h.tabIndex = -1; h.focus({ preventScroll: true }); }
  }
})();
