// Shared pieces of the session panel's two providers (panel-chat.js "Overview", panel-code.js
// "Overview"): number formatters, small DOM builders, collapsible sections, the context-window
// diagram, the token bar, the "Tools used" / "Connectors used" sections and the "Privacy" section
// (rows built by privacy.js).
// Exposes window.PanelCommon. Pure DOM building, no fetching, no state beyond two tiny maps.
// Load this before panel-chat.js.
(() => {
  "use strict";
  if (window.PanelCommon) return;

  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  // ---------------------------------------------------------------- formatters
  const isNum = (n) => typeof n === "number" && Number.isFinite(n);
  const trim0 = (s) => s.replace(/\.0$/, "");
  // 950 -> "950", 12400 -> "12.4k", 64000 -> "64k", 3.4M -> "3.4M"
  function fmtN(n) {
    if (!isNum(n)) return "–";
    n = Math.max(0, Math.round(n));
    if (n < 1000) return String(n);
    for (const [div, unit, next] of [[1e3, "k", 1e6], [1e6, "M", 1e9], [1e9, "B", Infinity]]) {
      if (n < next) {
        const v = trim0((n / div).toFixed(div === 1e3 && n >= 1e5 ? 0 : 1));
        if (v === "1000" && unit === "k") return "1M";
        return v + unit;
      }
    }
    return String(n);
  }
  const full = (n) => (isNum(n) ? Math.round(n).toLocaleString("en-US") : "");
  const fmtChars = (n) => (!isNum(n) ? "–" : n === 1 ? "1 char" : n < 1000 ? `${Math.round(n)} chars` : `${fmtN(n)} chars`);
  const clampPct = (p) => (isNum(p) ? Math.min(100, Math.max(0, p)) : null);
  const fmtPct = (p) => (p > 0 && p < 1 ? "<1%" : `${Math.round(p)}%`);
  const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : "");

  // ---------------------------------------------------------------- building blocks
  const kidsOf = (kids) => kids.flat().filter(Boolean);
  function section(title, count, ...kids) {
    const s = el("section", "sp-section");
    const h = el("div", "sp-h", title);
    h.setAttribute("role", "heading"); h.setAttribute("aria-level", "3");
    if (count != null && count !== "") h.append(el("span", "sp-count", String(count)));
    s.append(h, ...kidsOf(kids));
    return s;
  }
  // label left, value right. opts: title, muted, mono, signal, chip (node after the value), swatch (css colour var name)
  function row(label, value, { title, muted, mono, signal, chip: extra, swatch } = {}) {
    const v = el("span", "pc-v" + (muted ? " pc-muted" : "") + (mono ? " pc-mono" : "") + (signal ? " pc-sig" : ""));
    if (value != null) v.append(value.nodeType ? value : document.createTextNode(String(value)));
    if (title) v.title = title;
    if (extra) { v.classList.add("pc-value-line"); v.append(extra); }
    const r = el("div", "sp-row");
    const l = el("span", null, label);
    if (swatch) { const sw = el("i", "pc-sw"); sw.style.setProperty("--c", swatch); sw.setAttribute("aria-hidden", "true"); l.prepend(sw); }
    r.append(l, v);
    return r;
  }
  const num = (n, text) => { const s = el("span", "pc-num", text ?? fmtN(n)); const t = full(n); if (t) s.title = t; return s; };
  const chip = (text, kind, title) => { const c = el("span", "sp-chip" + (kind ? " pc-" + kind : ""), text); if (title) c.title = title; return c; };
  const empty = (text) => el("p", "sp-empty", text);
  function meter(pct, label) {
    const bar = el("div", "sp-bar" + (pct > 80 ? " warn" : ""));
    bar.setAttribute("role", "meter");
    bar.setAttribute("aria-label", label);
    bar.setAttribute("aria-valuemin", "0"); bar.setAttribute("aria-valuemax", "100"); bar.setAttribute("aria-valuenow", String(Math.round(pct)));
    const i = document.createElement("i");
    i.style.width = pct + "%";
    bar.append(i);
    return bar;
  }

  // ---------------------------------------------------------------- collapsible sections
  // The heading is a disclosure button ("Memories 12 ›"), optionally with a small summary line under it
  // ("5 tools · 18 calls"); the content stays hidden until opened. The user's choice is remembered in localStorage (shiel.panel.open.<key>); the default applies until they choose.
  const OPEN_PREFIX = "shiel.panel.open.";
  const openMem = new Map();      // fallback when localStorage is unavailable
  function readOpen(key, dflt) {
    try {
      const v = localStorage.getItem(OPEN_PREFIX + key);
      if (v === "1") return true;
      if (v === "0") return false;
    } catch { /* private mode */ }
    return openMem.has(key) ? openMem.get(key) : !!dflt;
  }
  function writeOpen(key, on) {
    openMem.set(key, on);
    try { localStorage.setItem(OPEN_PREFIX + key, on ? "1" : "0"); } catch { /* private mode */ }
  }
  const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9 6l6 6-6 6"/></svg>';
  let collN = 0;                  // both panes are in the document, so ids can't be the key alone
  function collapsible(key, headingText, count, content, { open = false, summary } = {}) {
    const isOpen = readOpen(key, open);
    const s = el("section", "sp-section pc-coll");
    s.dataset.open = isOpen ? "1" : "0";
    const bodyId = `pc-coll-${key}-${++collN}`;
    const h = el("div", "sp-h");
    h.setAttribute("role", "heading"); h.setAttribute("aria-level", "3");
    const b = el("button", "pc-coll-btn");
    b.type = "button";
    b.setAttribute("aria-expanded", String(isOpen));
    b.setAttribute("aria-controls", bodyId);
    b.append(el("span", "pc-coll-t", headingText));
    if (count != null && count !== "") b.append(el("span", "sp-count", String(count)));
    const ch = el("span", "pc-chev"); ch.innerHTML = CHEVRON;
    b.append(ch);
    if (summary) { const line = el("span", "pc-sum"); line.append(...kidsOf([summary])); b.append(line); }
    h.append(b);
    const body = el("div", "pc-coll-body");
    body.id = bodyId;
    body.hidden = !isOpen;
    body.append(...kidsOf([content]));
    b.addEventListener("click", () => {
      const on = s.dataset.open !== "1";   // the logical state; the body stays displayed while Disclose springs it shut
      const D = window.Disclose;
      if (!D) body.hidden = !on;
      else if (on) { body.hidden = false; D.open(body); }
      else D.close(body, () => { if (s.dataset.open !== "1") body.hidden = true; });
      b.setAttribute("aria-expanded", String(on));
      s.dataset.open = on ? "1" : "0";
      writeOpen(key, on);
    });
    s.append(h, body);
    return s;
  }

  // a section with nothing to open: its heading and one small line
  function line(title, text) {
    const s = section(title, null, el("p", "pc-sum", text));
    s.classList.add("pc-line");
    return s;
  }
  const plural = (n, word) => `${fmtN(n)} ${word}${n === 1 ? "" : "s"}`;
  const callsOf = (list) => list.reduce((a, x) => a + (isNum(x.calls) ? x.calls : 0), 0);

  // ---------------------------------------------------------------- context window diagram
  const CELLS = 100, COLS = 20;
  // how many of the 100 cells each category gets (a non-empty one always gets at least one)
  function allocate(tokens, denom, fillAll) {
    const cells = tokens.map((t) => {
      const c = Math.round((t / denom) * CELLS);
      return t > 0 && c === 0 ? 1 : c;
    });
    let sum = cells.reduce((a, b) => a + b, 0);
    const biggest = () => cells.reduce((m, c, i) => (c > cells[m] ? i : m), 0);
    while (sum > CELLS) { cells[biggest()]--; sum--; }
    while (fillAll && sum < CELLS && cells.length) { cells[biggest()]++; sum++; }
    return cells;
  }
  const sigNear = (pct) => isNum(pct) && pct > 80;

  // bd: {estimated, size, used, calibrated, categories: [{key,label,tokens}]}; sizeHint: window size when bd.size is null
  // Returns a node, or null when there is nothing to draw (the caller then falls back to the plain meter).
  function contextDiagram(bd, sizeHint) {
    if (!bd || !Array.isArray(bd.categories)) return null;
    const cats = bd.categories.filter((c) => c && isNum(c.tokens) && c.tokens > 0);
    const sum = cats.reduce((a, c) => a + c.tokens, 0);
    if (!cats.length || sum <= 0) return null;
    const size0 = isNum(bd.size) && bd.size > 0 ? bd.size : (isNum(sizeHint) && sizeHint > 0 ? sizeHint : null);
    const used = isNum(bd.used) && bd.used > 0 ? bd.used : sum;
    const size = size0 && size0 >= sum ? size0 : null;           // over-full: the filled cells are all there is
    const denom = size || sum;
    const cells = allocate(cats.map((c) => c.tokens), denom, !size);
    const filled = cells.reduce((a, b) => a + b, 0);
    const approx = bd.estimated && !bd.calibrated;
    const usedPct = size0 ? (used / size0) * 100 : null;

    const wrap = el("div", "pc-ctx");
    // categories walk round the hue wheel in fixed, well-separated steps (see .pc-step); lightness alternates so neighbours differ twice over
    const step = (node, ci) => { node.classList.add("pc-step"); node.style.setProperty("--i", String(ci % 8)); node.style.setProperty("--odd", String(ci % 2)); node.style.setProperty("--lap", String(Math.floor(ci / 8) % 2)); };

    // the grid: one cell = 1% of the window. Decorative: the legend below carries every number.
    const grid = el("div", "pc-grid");
    grid.setAttribute("aria-hidden", "true");
    const nodes = [];
    cats.forEach((c, ci) => {
      const pct = (c.tokens / denom) * 100;
      const title = `${c.label || c.key}: ${full(c.tokens)} tokens (${fmtPct(pct)})`;
      for (let k = 0; k < cells[ci]; k++) {
        const i = el("i"); step(i, ci); i.title = title;
        i._cat = ci; nodes.push(i);
      }
    });
    for (let k = filled; k < CELLS; k++) {
      const i = el("i", "pc-free"); i.title = `Free space: ${full(Math.max(0, size - used))} tokens`; i._cat = -1; nodes.push(i);
    }
    grid.append(...nodes);
    grid.style.setProperty("--pc-cols", String(COLS));

    // total line, near-full warning
    const total = el("p", "pc-ctx-total pc-num");
    const head = `${approx ? "≈" : ""}${fmtN(used)}`;
    total.textContent = size0 ? `${head} / ${fmtN(size0)} · ${fmtPct(usedPct)}` : `${head} tokens`;
    total.title = size0 ? `${full(used)} of ${full(size0)} tokens${approx ? " (estimated)" : ""}` : `${full(used)} tokens${approx ? " (estimated)" : ""}`;
    if (sigNear(usedPct)) total.classList.add("pc-sig");

    // the legend: a real list, in fill order
    const legend = el("ul", "pc-leg");
    const li = (cls, sw, label, tokens, pct, title) => {
      const r = el("li", cls);
      const s = el("i", "pc-sw"); s.setAttribute("aria-hidden", "true");
      if (sw != null) step(s, sw); else s.classList.add("pc-free");
      const n = el("span", "pc-num", fmtN(tokens));
      const p = el("span", "pc-num pc-pct", fmtPct(pct));
      r.title = title;
      r.append(s, el("span", "pc-l", label), n, p);
      return r;
    };
    cats.forEach((c, ci) => {
      const pct = (c.tokens / denom) * 100;
      const r = li("", ci, c.label || c.key, c.tokens, pct,
        `${c.label || c.key}: ${full(c.tokens)} tokens, ${fmtPct(pct)} of the window${approx ? " (estimated)" : ""}`);
      r.dataset.key = c.key || String(ci);
      legend.append(r);
    });
    if (size && size - used > 0) {
      const free = size - used;
      const r = li("pc-leg-free", null, "Free space", free, (free / size) * 100, `Free space: ${full(free)} tokens`);
      r.dataset.key = "free";
      legend.append(r);
    }
    // pointer-only highlight: hovering a legend row dims the other cells
    const hl = (idx) => { for (const n of nodes) n.classList.toggle("pc-dim", idx != null && n._cat !== idx); };
    [...legend.children].forEach((r, ri) => {
      const idx = r.classList.contains("pc-leg-free") ? -1 : ri;
      r.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") hl(idx); });
      r.addEventListener("pointerleave", () => hl(null));
    });

    wrap.append(grid, total, legend);
    if (sigNear(usedPct)) wrap.append(el("p", "pc-note pc-sig", "Close to full. Older content may be left out or compacted."));
    else if (!size0) wrap.append(el("p", "pc-note", "The window size isn't reported for this session, so the grid shows how the tokens in use are split, not how full the window is."));
    else if (approx) wrap.append(el("p", "pc-note", "Approximate: sizes are estimated until the next reply reports exact counts."));
    return wrap;
  }

  // ---------------------------------------------------------------- token bar: new prompt | cached | completion
  // "prompt" counts everything sent, cached tokens included. The bar and the rows under it both split it, so
  // each row's number is exactly its segment and the three add up to the whole bar.
  function split(u) {
    const cached = isNum(u.cached) && u.cached > 0 ? Math.min(u.cached, u.prompt) : 0;
    return { fresh: Math.max(0, u.prompt - cached), cached, comp: isNum(u.completion) && u.completion > 0 ? u.completion : 0 };
  }
  function stackBar(u) {
    if (!u || !isNum(u.prompt)) return null;
    const { fresh, cached, comp } = split(u);
    if (fresh + cached + comp <= 0) return null;
    const bar = el("div", "pc-stack");
    bar.setAttribute("aria-hidden", "true");
    bar.title = `New prompt ${full(fresh)} · Cached prompt ${full(cached)} · Completion ${full(comp)}`;
    for (const [n, c] of [[fresh, "--pc-c1"], [cached, "--pc-c3"], [comp, "--pc-c2"]]) {
      if (n <= 0) continue;
      const i = el("i"); i.style.setProperty("--c", `var(${c})`); i.style.flexGrow = String(n);
      bar.append(i);
    }
    return bar;
  }
  // the three rows (+ calls) with swatches matching stackBar
  function usageRows(u, callsLabel) {
    const rows = el("div", "sp-rows");
    const { fresh, cached } = isNum(u.prompt) ? split(u) : { fresh: u.prompt, cached: u.cached };
    const add = (label, n, swatch, title) => {
      const r = row(label, num(n), { swatch });
      if (title) r.title = title;
      rows.append(r);
    };
    add("New prompt", fresh, "var(--pc-c1)", isNum(u.prompt) ? `Not from the cache. ${full(u.prompt)} prompt tokens in all.` : "");
    add("Cached prompt", cached, "var(--pc-c3)", "Prompt tokens reused from the cache");
    add("Completion", u.completion, "var(--pc-c2)");
    rows.append(row(callsLabel || "Calls", num(u.calls)));
    if (isNum(u.cost_usd) && u.cost_usd > 0) {
      rows.append(row("Cost", "$" + u.cost_usd.toFixed(u.cost_usd < 0.1 ? 4 : 2)));
    }
    return rows;
  }

  // ---------------------------------------------------------------- Tools used / Connectors used
  const moreState = new Map();    // list key -> expanded
  function limited(key, items, limit, build) {
    const ul = el("ul", "sp-list");
    const expanded = !!moreState.get(key);
    items.forEach((it, i) => {
      const li = build(it);
      if (i >= limit) { li.classList.add("pc-more-item"); li.hidden = !expanded; }
      ul.append(li);
    });
    const out = [ul];
    if (items.length > limit) {
      const hiddenN = items.length - limit;
      const btn = el("button", "sp-more", expanded ? "Show fewer" : `Show ${hiddenN} more`);
      btn.type = "button"; btn.setAttribute("aria-expanded", String(expanded));
      btn.onclick = () => {
        const on = !moreState.get(key);
        moreState.set(key, on);
        for (const li of ul.querySelectorAll(".pc-more-item")) li.hidden = !on;
        btn.textContent = on ? "Show fewer" : `Show ${hiddenN} more`;
        btn.setAttribute("aria-expanded", String(on));
      };
      out.push(btn);
    }
    return out;
  }

  // tools: [{name,label,connector|null,kind,calls,errors,tokens}] sorted by tokens desc. null when the key is absent.
  function toolsSection(tools, title = "Tools used") {
    if (!Array.isArray(tools)) return null;
    const list = tools.filter((t) => t && (t.label || t.name));
    if (!list.length) return line(title, "None yet");
    const most = Math.max(0, ...list.map((t) => (isNum(t.tokens) ? t.tokens : 0)));
    const sumTok = list.reduce((a, t) => a + (isNum(t.tokens) ? t.tokens : 0), 0);
    const build = (t) => {
      const li = el("li", "sp-item pc-tool");
      const top = el("div", "pc-tool-top");
      const name = t.label || t.name;
      const nm = el("span", "pc-tool-name", name); nm.title = t.kind ? `${name} (${t.kind})` : name;
      top.append(nm);
      if (t.connector) top.append(chip(String(t.connector)));
      const meta = el("span", "pc-tool-meta pc-num");
      const calls = isNum(t.calls) ? t.calls : 0;
      const c = el("span", null, `${calls}×`); c.title = calls === 1 ? "1 call" : `${calls} calls`;
      meta.append(c);
      if (isNum(t.errors) && t.errors > 0) {
        const e = el("span", "pc-del", `${t.errors} failed`); e.title = t.errors === 1 ? "1 call failed" : `${t.errors} calls failed`;
        meta.append(e);
      }
      top.append(meta);
      const tok = el("span", "pc-tool-tok pc-num", isNum(t.tokens) && t.tokens > 0 ? `≈${fmtN(t.tokens)}` : "–");
      if (isNum(t.tokens)) tok.title = `About ${full(t.tokens)} tokens (estimated)`;
      top.append(tok);
      li.append(top);
      if (most > 0 && isNum(t.tokens) && t.tokens > 0) {
        const bar = el("div", "sp-bar pc-share"); bar.setAttribute("aria-hidden", "true");
        bar.title = `${fmtPct((t.tokens / sumTok) * 100)} of tool tokens`;
        const i = document.createElement("i"); i.style.width = Math.max(2, (t.tokens / most) * 100) + "%";
        bar.append(i); li.append(bar);
      }
      return li;
    };
    const failed = list.reduce((a, t) => a + (isNum(t.errors) ? t.errors : 0), 0);
    const summary = [`${plural(list.length, "tool")} · ${plural(callsOf(list), "call")}`,
      failed > 0 && el("span", "pc-del", `${fmtN(failed)} failed`)];
    return collapsible("tools", title, null, limited("tools", list, 6, build), { summary });
  }

  const KIND_LABEL = { mcp: "MCP", app: "App", connector: "Connector", builtin: "Built-in" };
  // connectors: [{name,kind,calls,tools}] used connectors only. null when the key is absent.
  function connectorsSection(conns, title = "Connectors used") {
    if (!Array.isArray(conns)) return null;
    const list = conns.filter((c) => c && c.name);
    if (!list.length) return line(title, "None yet");
    const ul = el("ul", "sp-list");
    for (const c of list) {
      const li = el("li", "sp-item");
      const nm = el("span", null, String(c.name)); nm.title = String(c.name);
      const bits = [];
      if (c.kind) bits.push(KIND_LABEL[String(c.kind).toLowerCase()] || cap(String(c.kind)));
      if (isNum(c.calls)) bits.push(c.calls === 1 ? "1 call" : `${fmtN(c.calls)} calls`);
      const tn = Array.isArray(c.tools) ? c.tools.length : c.tools;
      if (isNum(tn)) bits.push(tn === 1 ? "1 tool" : `${tn} tools`);
      li.append(nm);
      if (bits.length) li.append(el("span", null, bits.join(" · ")));
      ul.append(li);
    }
    return collapsible("connectors", title, null, ul,
      { summary: `${plural(list.length, "connector")} · ${plural(callsOf(list), "call")}` });
  }

  // The "Privacy" section: the rows the strip button's popover shows (privacy.js builds them), plus its footnote.
  // It is marked data-privacy so a change of facts can swap just this section (repaintPrivacy) and leave the rest alone.
  function privacySection(scope) {
    const P = window.Privacy;
    if (!P?.renderRows) return null;
    const sec = section("Privacy", null, P.renderRows(scope), el("p", "pc-note", P.foot));
    sec.dataset.privacy = scope;
    return sec;
  }
  function repaintPrivacy(body, scope) {
    const old = body?.querySelector(":scope > [data-privacy]");
    const fresh = old && privacySection(scope);
    if (fresh) old.replaceWith(fresh);
  }

  window.PanelCommon = {
    privacySection, repaintPrivacy,
    el, isNum, fmtN, full, fmtChars, clampPct, fmtPct, cap,
    section, row, num, chip, empty, meter, collapsible, readOpen, line, plural,
    contextDiagram, stackBar, usageRows, toolsSection, connectorsSection,
  };
})();
