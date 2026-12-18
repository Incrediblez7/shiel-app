// Admin dashboard: reads /api/admin/* (admins only) and draws tiles, charts, tables and the activity log.
// All names and labels from the server go in with textContent, never innerHTML.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  // In Shiel Desktop the window has no title bar: the strip is what drags it, and on macOS it leaves room for
  // the window buttons (admin.css), as setup.js does for its top bar.
  if (window.__TAURI_INTERNALS__) {
    document.body.classList.add("embedded");
    if (/Mac/i.test(navigator.platform || navigator.userAgent)) document.body.classList.add("platform-macos");
    document.querySelector(".strip")?.setAttribute("data-tauri-drag-region", "deep");
  }
  // touch.js keeps a sideways drag from becoming the Home Screen app's back navigation
  const $ = (id) => document.getElementById(id);
  const SVGNS = "http://www.w3.org/2000/svg";
  const TZ = -new Date().getTimezoneOffset() * 60;
  const state = {
    tab: "overview", days: 30, window: 3600, owner: "", measure: "total", live: true,
    feedBefore: null, kind: "", onlyOnline: false, sort: { people: ["last_seen", -1] }, accounts: new Set(),
    authMode: null, userSearch: "",
  };
  // categorical series colours live in admin.css (--series-1..5), in this order
  const SOURCES = [
    { key: "chat", label: "Chat", color: "var(--series-1)" },
    { key: "code", label: "Code", color: "var(--series-2)" },
    { key: "api", label: "API", color: "var(--series-3)" },
    { key: "helper", label: "Helpers", color: "var(--series-4)" },
  ];
  const sourceOf = (k) => (k === "title" ? "helper" : SOURCES.some((s) => s.key === k) ? k : "helper");
  const TAB_NAMES = { overview: "Overview", usage: "Tokens", people: "People", users: "Users", sessions: "Sessions", activity: "Activity", telemetry: "Requests", system: "System" };
  const ONE = "var(--c-one)";   // a single series: ink on a light tile, on-stage on the dark hero

  // ------------------------------------------------------------ small helpers
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function svg(tag, attrs) {
    const e = document.createElementNS(SVGNS, tag);
    for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
    return e;
  }
  function icon(path, cls) {
    const s = svg("svg", { viewBox: "0 0 24 24", "aria-hidden": "true", class: cls || "ico" });
    s.append(svg("path", { d: path }));
    return s;
  }
  const ARROW_UP = "M12 19V5M6.5 10.5L12 5l5.5 5.5";
  const ARROW_DOWN = "M12 5v14M6.5 13.5L12 19l5.5-5.5";
  const nf = new Intl.NumberFormat();
  function compact(n) {
    n = Number(n) || 0;
    const a = Math.abs(n);
    if (a < 10000) return nf.format(Math.round(n));
    for (const [d, s] of [[1e9, "B"], [1e6, "M"], [1e3, "K"]]) {
      if (a >= d) { const v = n / d; return (Math.abs(v) < 100 ? v.toFixed(1).replace(/\.0$/, "") : Math.round(v)) + s; }
    }
    return String(n);
  }
  const full = (n) => nf.format(Math.round(Number(n) || 0));
  function ago(t) {
    if (!t) return "—";
    const s = Math.max(0, Date.now() / 1000 - t);
    if (s < 45) return "just now";
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} d ago`;
    return new Date(t * 1000).toLocaleDateString();
  }
  function duration(s) {
    s = Math.max(0, Math.round(s || 0));
    if (s < 60) return `${s} s`;
    if (s < 3600) return `${Math.round(s / 60)} min`;
    if (s < 86400) return `${(s / 3600).toFixed(s < 36000 ? 1 : 0)} h`;
    return `${Math.round(s / 86400)} d`;
  }
  const msText = (v) => (v < 1 ? "<1 ms" : v < 10000 ? `${full(v)} ms` : `${(v / 1000).toFixed(1)} s`);
  const clock = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dateTime = (t) => new Date(t * 1000).toLocaleString(UI_LANG, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const who = (o) => o || "Shared API key";
  function empty(target, text) { target.replaceChildren(el(target.tagName === "UL" || target.tagName === "OL" ? "li" : "p", "empty", text)); }

  async function get(path, params = {}) {
    const q = new URLSearchParams({ tz: TZ, ...params });
    const r = await fetch(`/api/admin/${path}?${q}`, { cache: "no-store", credentials: "same-origin" });
    if (r.status === 401) { location.href = "/login?next=/admin"; throw new Error("Sign in required."); }
    if (r.status === 404) throw new Error("This account can't open the admin dashboard.");
    if (!r.ok) throw new Error(`The server returned ${r.status}.`);
    return r.json();
  }
  async function adminReq(method, path, body) {
    const init = { method, cache: "no-store", credentials: "same-origin", headers: {} };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
    const r = await fetch(`/api/admin/${path}`, init);
    if (r.status === 401) { location.href = "/login?next=/admin"; throw new Error("Sign in required."); }
    if (r.status === 404) throw new Error("This account can't open the admin dashboard.");
    let d = null;
    try { d = await r.json(); } catch {}
    if (!r.ok) throw new Error(d?.error || `The server returned ${r.status}.`);
    return d;
  }
  async function authReq(method, path, body) {
    const init = { method, cache: "no-store", credentials: "same-origin", headers: {} };
    if (body !== undefined) { init.body = JSON.stringify(body); init.headers["Content-Type"] = "application/json"; }
    const r = await fetch(`/api/auth/admin/${path}`, init);
    if (r.status === 401) { location.href = "/login?next=/admin"; throw new Error("Sign in required."); }
    let d = null;
    try { d = await r.json(); } catch {}
    if (!r.ok) throw new Error(d?.error || `The server returned ${r.status}.`);
    return d;
  }
  function exportLink(a, table) {
    a.onclick = (e) => {
      e.preventDefault();
      location.href = `/api/admin/export?table=${table}&days=${table === "requests" ? Math.min(30, state.days) : state.days}`;
    };
  }

  // ------------------------------------------------------------ loading skeletons
  // Containers marked data-skel="kind:n" get placeholder blocks until their tab first loads.
  const loaded = new Set();
  function skeleton(panel) {
    for (const c of panel.querySelectorAll("[data-skel]")) {
      if (c.children.length && !c.querySelector(".skel")) continue;
      const [kind, n] = c.dataset.skel.split(":");
      const count = Number(n) || 1;
      const items = [];
      if (kind === "kpi") {
        for (let i = 0; i < count; i++) {
          const t = el("div", "tile kpi skel"); t.setAttribute("aria-hidden", "true");
          t.append(el("span", "skeleton sk sk-label"), el("span", "skeleton sk sk-value"), el("span", "skeleton sk sk-sub"));
          items.push(t);
        }
      } else if (kind === "chart") {
        const b = el("div", "skel sk-chart"); b.setAttribute("aria-hidden", "true");
        for (let i = 0; i < 24; i++) { const s = el("span", "skeleton sk"); s.style.height = `${28 + ((i * 37) % 60)}%`; b.append(s); }
        items.push(b);
      } else {
        const tag = c.tagName === "UL" || c.tagName === "OL" ? "li" : "div";
        for (let i = 0; i < count; i++) {
          const r = el(tag, `skel sk-row sk-${kind}`); r.setAttribute("aria-hidden", "true");
          r.append(el("span", "skeleton sk"), el("span", "skeleton sk"));
          items.push(r);
        }
      }
      c.replaceChildren(...items);
    }
  }

  // ------------------------------------------------------------ tooltip
  const tip = $("tip");
  function showTip(evOrRect, head, rows, total) {
    tip.replaceChildren();
    tip.append(el("div", "t-head", head));
    for (const r of rows) {
      const row = el("div", "t-row");
      const key = el("span", "key"); key.style.background = r.color || "var(--on-island)";
      row.append(key, el("span", "t-label", r.label), el("b", null, r.value));
      tip.append(row);
    }
    if (total) { const t = el("div", "t-row t-total"); t.append(el("i"), el("span", "t-label", total.label), el("b", null, total.value)); tip.append(t); }
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let x, y;
    if (evOrRect.clientX != null) { x = evOrRect.clientX + 14; y = evOrRect.clientY + 14; }
    else { x = evOrRect.right + 8; y = evOrRect.top; }
    if (x + w > innerWidth - 8) x = Math.max(8, x - w - 28);
    if (y + h > innerHeight - 8) y = Math.max(8, innerHeight - h - 8);
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  }
  const hideTip = () => { tip.hidden = true; };

  // ------------------------------------------------------------ charts
  /** Stacked columns over time. buckets: [t...]; series: [{key,label,color}]; get(t,key) -> number. */
  function columns(target, { buckets, series, get: val, fmt = compact, bucketS = 86400, unit = "" }) {
    target.replaceChildren();
    const totals = buckets.map((t) => series.reduce((a, s) => a + (val(t, s.key) || 0), 0));
    const max = Math.max(0, ...totals);
    if (!buckets.length || !max) return empty(target, "No data for this period.");
    if (series.length > 1) {
      const lg = el("ul", "legend");
      for (const s of series) { const li = el("li"); const k = el("span", "key"); k.style.background = s.color; li.append(k, document.createTextNode(s.label)); lg.append(li); }
      target.append(lg);
    }
    const W = Math.max(280, target.clientWidth || 640);
    let H = W < 520 ? 190 : target.classList.contains("tall") ? 280 : 240;
    if (target.classList.contains("fill")) {
      // a chart beside a taller tile takes the height the row gives it (less legend and the table link)
      const room = target.clientHeight - (target.querySelector(".legend")?.offsetHeight || 0) - 34;
      if (room > H) H = Math.round(room);
    }
    const T = 10, B = 26, R = 0;
    const step = niceStep(max);
    const top = Math.ceil(max / step) * step;
    const L = Math.max(28, 9 + 7.2 * compact(top).length);
    const y = (v) => T + (H - T - B) * (1 - v / top);
    const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img",
      "aria-label": `${unit || "Values"} per ${bucketS === 3600 ? "hour" : "day"}` });
    for (let v = 0; v <= top + 1e-9; v += step) {
      s.append(svg("line", { x1: L, x2: W - R, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid-line" }));
      const tx = svg("text", { x: 0, y: y(v) + 4, "text-anchor": "start" }); tx.textContent = compact(v); s.append(tx);
    }
    const band = (W - L - R) / buckets.length;
    const bw = Math.max(2, Math.min(28, band * 0.64));
    const labelEvery = Math.ceil(buckets.length / Math.max(2, Math.floor((W - L) / 72)));
    const single = series.length === 1;
    const marks = svg("g", { class: "marks" });
    const hits = svg("g");
    buckets.forEach((t, i) => {
      const cx = L + band * i + band / 2;
      const current = single && i === buckets.length - 1;
      let acc = 0;
      const parts = series.map((sr) => ({ sr, v: val(t, sr.key) || 0 })).filter((p) => p.v > 0);
      const g = svg("g", { class: "col" + (current ? " current" : "") });
      parts.forEach((p, j) => {
        const y0 = y(acc), y1 = y(acc + p.v);
        const hgt = Math.max(1.5, y0 - y1 - (j > 0 ? 2 : 0));
        const r = j === parts.length - 1 ? Math.min(3, hgt / 2, bw / 2) : 0;
        g.append(svg("path", { d: barPath(cx - bw / 2, y0 - (j > 0 ? 2 : 0) - hgt, bw, hgt, r),
          fill: current ? "var(--accent-bar)" : p.sr.color, class: "mark" }));
        acc += p.v;
      });
      marks.append(g);
      if (i % labelEvery === 0 && i + labelEvery <= buckets.length - 1 || i === buckets.length - 1) {
        const tx = svg("text", { x: cx, y: H - 7, "text-anchor": "middle", class: current ? "now" : "" });
        tx.textContent = bucketS === 3600 ? new Date(t * 1000).toLocaleTimeString([], { hour: "numeric" })
          : new Date(t * 1000).toLocaleDateString(UI_LANG, { month: "short", day: "numeric" });
        s.append(tx);
      }
      const hit = svg("rect", { x: L + band * i, y: T - 4, width: band, height: H - T - B + 4, rx: Math.min(6, band / 3), class: "band", tabindex: "0",
        "aria-label": `${labelOf(t, bucketS)}: ${fmt(totals[i])}` });
      const show = (e) => {
        hit.classList.add("hot"); g.classList.add("hot");
        showTip(e.clientX != null ? e : hit.getBoundingClientRect(), labelOf(t, bucketS),
          series.slice().reverse().map((sr) => ({ color: current ? "var(--accent-bar)" : sr.color, label: sr.label, value: fmt(val(t, sr.key) || 0) })),
          series.length > 1 ? { label: "Total", value: fmt(totals[i]) } : null);
      };
      const hide = () => { hit.classList.remove("hot"); g.classList.remove("hot"); hideTip(); };
      hit.addEventListener("pointermove", show); hit.addEventListener("pointerleave", hide);
      hit.addEventListener("focus", show); hit.addEventListener("blur", hide);
      hits.append(hit);
    });
    s.insertBefore(hits, s.firstChild);
    s.append(marks);
    const wrapSvg = el("div", "plot"); wrapSvg.append(s);
    target.append(wrapSvg);
    // the same numbers as a table (for screen readers, and for colors too light to read)
    const foot = el("div", "chart-foot");
    const btn = el("button", "linkish", "Show as table"); btn.type = "button";
    btn.setAttribute("aria-expanded", "false");
    const wrap = el("div", "chart-table"); wrap.hidden = true;
    const tbl = el("table"); const hr = el("tr"); hr.append(el("th", null, bucketS === 3600 ? "Hour" : "Day"));
    for (const sr of series) hr.append(el("th", "num", sr.label));
    if (series.length > 1) hr.append(el("th", "num", "Total"));
    const thead = el("thead"); thead.append(hr); const tb = el("tbody");
    buckets.forEach((t, i) => {
      if (!totals[i]) return;
      const tr = el("tr"); tr.append(el("td", null, labelOf(t, bucketS)));
      for (const sr of series) tr.append(el("td", "num", full(val(t, sr.key) || 0)));
      if (series.length > 1) tr.append(el("td", "num", full(totals[i])));
      tb.append(tr);
    });
    tbl.append(thead, tb); wrap.append(tbl);
    btn.onclick = () => {
      const open = wrap.hidden || wrap.inert;   // (a table still leaving counts as closed)
      if (open) { wrap.hidden = false; Anim.enter(wrap, "item"); }
      else Anim.leave(wrap, "item", { then: () => { wrap.hidden = true; } });
      btn.textContent = open ? "Hide table" : "Show as table";
      btn.setAttribute("aria-expanded", String(open));
    };
    foot.append(btn);
    target.append(foot, wrap);
  }
  function labelOf(t, bucketS) {
    const d = new Date(t * 1000);
    return bucketS === 3600 ? d.toLocaleString(UI_LANG, { weekday: "short", hour: "numeric", minute: "2-digit" })
      : d.toLocaleDateString(UI_LANG, { weekday: "short", month: "short", day: "numeric" });
  }
  function niceStep(max) {
    const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw || 1));
    for (const m of [1, 2, 2.5, 5, 10]) if (raw <= m * mag && (m * mag >= 1)) return Math.max(1, m * mag);
    return Math.max(1, 10 * mag);   // counts: never a fractional tick
  }
  function barPath(x, y, w, h, r) {
    // rounded data end (top), square at the baseline
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }
  /** Time buckets from `days` ago to now, at the viewer's midnight / hour. */
  function bucketList(days, bucketS) {
    const now = Date.now() / 1000;
    const end = Math.floor((now + TZ) / bucketS) * bucketS - TZ;
    const n = Math.round(days * 86400 / bucketS);
    return Array.from({ length: n }, (_, i) => end - (n - 1 - i) * bucketS);
  }

  /** Horizontal bars: rows [{key,label,parts:[{v,color,label}],sub}] */
  function barList(target, rows, { fmt = compact, onPick, dense = false } = {}) {
    target.replaceChildren();
    if (!rows.length) return empty(target, "No data for this period.");
    const max = Math.max(...rows.map((r) => r.parts.reduce((a, p) => a + p.v, 0))) || 1;
    const ul = el("ul", "bars" + (dense ? " dense" : ""));
    for (const r of rows) {
      const tot = r.parts.reduce((a, p) => a + p.v, 0);
      const li = el("li");
      const k = el("span", "k");
      if (r.color) { const key = el("span", "key"); key.style.background = r.color; k.append(key); }
      if (onPick && r.key) { const a = el("a", "who-link", r.label); a.href = "#"; a.onclick = (e) => { e.preventDefault(); onPick(r.key); }; k.append(a); }
      else k.append(el("span", "k-text", r.label));
      if (dense && r.sub) k.append(el("span", "k-sub", r.sub));
      const v = el("span", "v", fmt(tot)); v.title = full(tot);
      const track = el("div", "track");
      track.setAttribute("aria-hidden", "true");
      r.parts.filter((p) => p.v > 0).forEach((p) => {
        const f = el("span", "seg-fill"); f.style.width = `${Math.max(0.6, (p.v / max) * 100)}%`; f.style.background = p.color;
        f.addEventListener("pointermove", (e) => showTip(e, r.label, [{ color: p.color, label: p.label, value: full(p.v) }]));
        f.addEventListener("pointerleave", hideTip);
        track.append(f);
      });
      li.append(k, v, track);
      if (r.sub && !dense) li.append(el("span", "sub", r.sub));
      ul.append(li);
    }
    target.append(ul);
  }

  /** "1.2M" -> ["1.2", "M"], "312 ms" -> ["312", "ms"], "12,345" -> ["12,345", ""] */
  function valueParts(text) {
    const m = /^(.*\d)\s*([A-Za-z%/]+)$/.exec(String(text));
    return m ? [m[1], m[2]] : [String(text), ""];
  }
  function tile(label, value, sub, { live, title, delta } = {}) {
    const t = el("div", "tile kpi" + (live ? " live" : "") + (live && !Number(value) ? " zero" : ""));
    const lb = el("div", "label");
    if (live) { const d = el("span", "door" + (Number(value) ? " live" : " off")); d.setAttribute("aria-hidden", "true"); lb.append(d); }
    lb.append(document.createTextNode(label));
    t.append(lb);
    const [n, u] = valueParts(typeof value === "number" ? compact(value) : value);
    const v = el("div", "value figure");
    v.append(el("span", "n", n));
    if (u) v.append(el("span", "unit", u));
    if (title || typeof value === "number") v.title = title || full(value);
    t.append(v);
    if (delta) {
      // the change sits beside the figure it qualifies; the sub line says against what
      const d = el("span", `tag delta ${delta.dir} ${delta.dir === "up" ? "ok" : "signal"}`);
      d.append(icon(delta.dir === "up" ? ARROW_UP : ARROW_DOWN), el("span", null, delta.text));
      d.setAttribute("aria-label", `${delta.dir === "up" ? "Up" : "Down"} ${delta.text}`);
      v.append(d);
    }
    if (sub) t.append(el("div", "sub", sub));
    return t;
  }
  function deltaOf(now, prev, period) {
    if (!prev) return now ? null : null;
    const pct = Math.round(((now - prev) / prev) * 100);
    if (!isFinite(pct)) return null;
    return { dir: pct >= 0 ? "up" : "down", text: `${Math.abs(pct)}%`, period };
  }
  const rangeName = () => ({ 1: "24 hours", 7: "7 days", 30: "30 days", 90: "90 days", 365: "year" })[state.days] || `${state.days} days`;

  // ------------------------------------------------------------ activity text
  const KIND = {
    "session.start": ["Signed in", (d) => [d.device, d.country, d.ip].filter(Boolean).join(" · ")],
    "chat.reply": ["Reply", (d) => {
      const bits = [];
      if (d.status && d.status !== "done") bits.push(d.status === "cancelled" ? "stopped" : `error: ${d.error || "failed"}`);
      if (d.completion) bits.push(`${compact(d.completion)} tokens written`);
      if (d.prompt) bits.push(`${compact(d.prompt)} read${d.cached ? ` (${Math.round((d.cached / d.prompt) * 100)}% cached)` : ""}`);
      if (d.seconds) bits.push(duration(d.seconds));
      if (d.tps) bits.push(`${d.tps} tok/s`);
      if (d.tools?.length) {
        const c = {}; d.tools.forEach((t) => { c[t] = (c[t] || 0) + 1; });
        bits.push(Object.entries(c).map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)).join(", "));
      }
      if (d.profile) bits.push(`profile ${d.profile}`);
      return bits.join(" · ");
    }],
    "chat.stop": ["Stopped a reply"], "chat.delete": ["Deleted a chat"], "chat.delete_all": ["Deleted all chats"],
    "data.export": ["Downloaded all chats"], "settings.update": ["Changed settings"],
    "settings.civitai_key": ["Changed the Civitai key"],
    "memory.add": ["Saved a memory"], "memory.delete": ["Forgot memories"], "profile.delete": ["Deleted a profile"],
    "file.upload": ["Uploaded a file", (d) => [d.kind, d.size ? `${compact(d.size / 1024)} KB` : ""].filter(Boolean).join(" · ")],
    "image.queued": ["Queued images", (d) => [`${d.count} image${d.count === 1 ? "" : "s"}`, d.size, d.steps ? `${d.steps} steps` : "",
      d.source === "chat" ? "from chat" : ""].filter(Boolean).join(" · ")],
    "image.cancel": ["Canceled an image"], "image.queue_clear": ["Cleared the image queue"],
    "image.lora_add": ["Added a LoRA"], "image.lora_delete": ["Removed a LoRA"], "image.delete": ["Deleted an image"],
    "code.session_new": ["Started a Code session"], "code.session_delete": ["Deleted a Code session"],
    "code.prompt": ["Sent a Code prompt"], "code.approval": ["Answered a Code approval"], "code.stop": ["Stopped Code"],
    "code.repo_clone": ["Cloned a repository"], "code.repo_remove": ["Removed a repository"],
    "code.plugin_remove": ["Removed a Code plugin"], "code.projects": ["Changed Code projects"],
    "code.project_rename": ["Renamed a Code project"],
    "auth.login": ["Signed in", (d) => [d.method, d.ip].filter(Boolean).join(" · ")],
    "auth.logout": ["Signed out"],
    "auth.password_change": ["Changed password"],
    "auth.config": ["Updated auth settings"],
    "auth.invite_create": ["Created an invite", (d) => d.email || "any email"],
    "auth.user_create": ["Created an account", (d) => d.target || ""],
    "auth.user_update": ["Updated an account", (d) => formatUserChanges(d)],
    "auth.user_delete": ["Deleted an account", (d) => d.target || ""],
    "admin.user_update": ["Updated user roles", (d) => formatUserChanges(d)],
    "admin.user_remove": ["Cleared user roles", (d) => d.target || ""],
    "admin.api_key_revoke": ["Revoked an API key", (d) => d.target || ""],
    "admin.policy_update": ["Updated access policy", (d) => {
      const bits = [];
      if ("code_all" in d) bits.push(`Code: ${d.code_all ? "everyone" : "selected"}`);
      if ("api_all" in d) bits.push(`API: ${d.api_all ? "everyone" : "selected"}`);
      return bits.join(" · ");
    }],
  };
  function formatUserChanges(d) {
    const bits = [];
    if (d.target) bits.push(d.target);
    const ch = d.changes || {};
    const names = { is_admin: "Admin", can_code: "Code", can_api: "API", disabled: "Disabled" };
    for (const [k, label] of Object.entries(names)) {
      if (k in ch) bits.push(`${label} ${ch[k] ? "on" : "off"}`);
    }
    if ("name" in ch) bits.push("renamed");
    return bits.join(" · ");
  }
  function describe(a) {
    const k = KIND[a.kind];
    return { what: k ? k[0] : a.kind, detail: k && k[1] && a.detail ? k[1](a.detail) : "" };
  }
  function feedItems(target, items, { compactMode = false, append = false, lastDay = null } = {}) {
    if (!append) target.replaceChildren();
    let day = lastDay;
    for (const a of items) {
      const d = new Date(a.at * 1000).toDateString();
      if (!compactMode && d !== day) {
        day = d;
        const today = new Date().toDateString(), yest = new Date(Date.now() - 86400000).toDateString();
        target.append(el("li", "day", d === today ? "Today" : d === yest ? "Yesterday" :
          new Date(a.at * 1000).toLocaleDateString(UI_LANG, { weekday: "long", month: "long", day: "numeric" })));
      }
      const li = el("li", "item" + (a.kind === "chat.reply" && a.detail?.status === "error" ? " failed" : ""));
      const tm = el("time", null, compactMode ? ago(a.at).replace(" ago", "") : clock(a.at));
      tm.dateTime = new Date(a.at * 1000).toISOString(); tm.title = new Date(a.at * 1000).toLocaleString();
      const { what, detail } = describe(a);
      const body = el("div", "body");
      body.append(el("span", "what", what), document.createTextNode(" "), el("span", "who", who(a.owner)));
      li.append(tm, body);
      if (detail) li.append(el("div", "detail", detail));
      target.append(li);
    }
    if (!target.children.length) target.append(el("li", "empty", "No activity recorded yet."));
    return day;
  }

  // ------------------------------------------------------------ tables
  function table(target, cols, rows, { sortKey, onSort, onPick } = {}) {
    target.replaceChildren();
    if (!rows.length) return empty(target, "Nothing recorded yet.");
    const t = el("table"), thead = el("thead"), hr = el("tr"), tb = el("tbody");
    for (const c of cols) {
      const th = el("th", c.num ? "num" : null);
      th.scope = "col";
      if (c.sort && onSort) {
        const b = el("button", "sort", c.label); b.type = "button"; b.onclick = () => onSort(c.sort);
        if (sortKey && sortKey[0] === c.sort) {
          th.setAttribute("aria-sort", sortKey[1] > 0 ? "ascending" : "descending");
          b.append(icon(sortKey[1] > 0 ? ARROW_UP : ARROW_DOWN, "ico sort-ico"));
        }
        th.append(b);
      } else th.textContent = c.label;
      hr.append(th);
    }
    thead.append(hr);
    for (const r of rows) {
      const tr = el("tr");
      if (onPick) { tr.className = "pick"; tr.tabIndex = 0; tr.onclick = () => onPick(r); tr.onkeydown = (e) => { if (e.key === "Enter") onPick(r); }; }
      for (const c of cols) {
        const td = el("td", c.num ? "num" : c.cls || null);
        const v = c.cell(r);
        if (v instanceof Node) td.append(v); else td.textContent = v ?? "—";
        tr.append(td);
      }
      tb.append(tr);
    }
    t.append(thead, tb);
    target.append(t);
  }
  function onlineCell(on, label, sub) {
    const c = el("span", "cell-main");
    const d = el("span", "dot" + (on ? " on" : ""));
    d.setAttribute("aria-hidden", "true");
    const txt = el("span", "cell-text");
    txt.append(el("span", "primary", label));
    if (sub) txt.append(el("span", "secondary", sub));
    if (on) txt.append(el("span", "sr-only", " (connected now)"));
    c.append(d, txt);
    return c;
  }

  // ------------------------------------------------------------ tabs
  async function loadOverview() {
    const o = await get("overview", { days: state.days });
    addAccounts(o.online.map((s) => s.owner));
    const u = o.usage, p = o.usage_prev;
    const replies = (o.kinds.find((k) => k.kind === "chat.reply") || {}).n || 0;
    const images = o.kinds.filter((k) => k.kind === "image.queued").reduce((a, k) => a + k.n, 0);
    const code = o.kinds.filter((k) => k.kind === "code.prompt").reduce((a, k) => a + k.n, 0);
    const w = o.work;
    const busy = w.replies.length + w.images.length + w.code.filter((c) => c.busy).length;
    $("tiles").replaceChildren(
      tile("Connected now", o.online_people, `${o.online.length} session${o.online.length === 1 ? "" : "s"}`, { live: true }),
      tile(`People, last ${rangeName()}`, o.people, `${o.people_total} total`),
      tile(`Tokens, last ${rangeName()}`, u.total, `vs previous ${rangeName()}`, { delta: deltaOf(u.total, p.total) }),
      tile("Tokens today", o.usage_today.total, `${compact(o.usage_today.completion)} written`),
      tile("Replies", replies, `last ${rangeName()}`),
      tile("Images queued", images, code ? `${compact(code)} Code prompts` : `last ${rangeName()}`),
    );
    // running now
    const work = $("work"); work.replaceChildren();
    const status = el("p", "work-status");
    const door = el("span", "door" + (busy ? " live" : " off")); door.setAttribute("aria-hidden", "true");
    const parts = [];
    if (w.replies.length) parts.push(`writing ${w.replies.length} repl${w.replies.length === 1 ? "y" : "ies"}`);
    if (w.images.length) parts.push(`${w.images.length} image${w.images.length === 1 ? "" : "s"} in the queue`);
    const codeBusy = w.code.filter((c) => c.busy).length;
    if (codeBusy) parts.push(`${codeBusy} Code session${codeBusy === 1 ? "" : "s"} working`);
    const sentence = parts.length ? parts.join(", ") : "";
    status.append(door, el("span", busy ? "" : "idle", busy ? sentence.charAt(0).toUpperCase() + sentence.slice(1) + "." : "The model is idle."));
    const groups = el("div", "work-groups");
    const group = (title, items, row) => {
      const g = el("div", "work-group");
      const h = el("h3"); h.append(el("span", "n figure", String(items.length)), el("span", "t", title));
      g.append(h);
      if (!items.length) { g.append(el("p", "empty", "None")); return g; }
      const ul = el("ul", "rows");
      for (const it of items) { const li = el("li"); const [main, side] = row(it); li.append(el("span", "main", main), el("span", "side", side)); ul.append(li); }
      g.append(ul); return g;
    };
    groups.append(
      group("Replies being written", w.replies, (r) => [who(r.owner), `${compact(r.tokens)} tokens · ${duration(o.now - r.started)}${r.tools ? ` · ${r.tools} tools` : ""}`]),
      group("Images", w.images, (r) => [who(r.owner), r.status === "running" ? `step ${r.step} of ${r.steps}` : "queued"]),
      group("Code sessions open", w.code, (r) => [`${r.owner || "Opened before the last restart"} · ${r.project || "project"}`, r.pending ? `${r.pending} waiting for approval` : r.busy ? "working" : "idle"]),
    );
    work.append(status, groups);
    // services
    const sv = $("services"); sv.replaceChildren();
    for (const s of o.services) {
      const li = el("li");
      const st = el("span", "state " + (s.ok ? "ok" : "down"));
      const dot = el("span", "dot"); dot.setAttribute("aria-hidden", "true");
      st.append(dot, document.createTextNode(s.ok ? "Up" : "Down"));
      const name = el("span", "name", s.name); name.append(el("span", "detail", s.detail || ""));
      li.append(name, el("span", "ms", s.ms != null && s.ok ? `${s.ms} ms` : ""), st);
      sv.append(li);
    }
    const dk = o.disk;
    $("disk").textContent = `Disk: ${dk.free_gb} GB free of ${dk.total_gb} GB · app data ${compact(dk.data_mb)} MB · image drive ${dk.image_free_gb} GB free.`;
    // online
    const ol = $("onlineList");
    if (!o.online.length) empty(ol, "No active sessions.");
    else {
      const ul = el("ul", "rows people-rows");
      for (const s of o.online) {
        const li = el("li");
        const m = el("span", "main"); m.append(onlineCell(true, who(s.owner)));
        li.append(m, el("span", "side", [s.device, s.area, s.country].filter(Boolean).join(" · ")));
        ul.append(li);
      }
      ol.replaceChildren(ul);
    }
    feedItems($("recent"), o.recent, { compactMode: true });
  }

  async function loadUsage() {
    const d = await get("usage", { days: state.days, ...(state.owner ? { owner: state.owner } : {}) });
    addAccounts(d.by_owner.map((r) => r.key));
    const t = d.totals;
    const freshTotal = t.prompt - t.cached;
    $("usageTiles").replaceChildren(
      tile("All tokens", t.total, `${full(t.calls)} model call${t.calls === 1 ? "" : "s"}`),
      tile("Written", t.completion, "tokens the model generated"),
      tile("Read", t.prompt, t.prompt ? `${Math.round((t.cached / t.prompt) * 100)}% from cache` : "prompt tokens"),
      tile("Read, not cached", freshTotal, "prompt tokens processed"),
    );
    const m = state.measure;
    const measureOf = (r) => (m === "completion" ? r.completion : m === "fresh" ? (r.prompt - r.cached) : r.prompt + r.completion) || 0;
    $("usageChartTitle").textContent = { total: "All tokens", completion: "Tokens written", fresh: "Tokens read (not cached)" }[m]
      + (d.bucket === 3600 ? " per hour" : " per day");
    const map = new Map();
    for (const r of d.series) {
      const k = `${r.t}|${sourceOf(r.source)}`;
      map.set(k, (map.get(k) || 0) + measureOf(r));
    }
    const present = new Set(d.series.map((r) => sourceOf(r.source)));
    const series = SOURCES.filter((s) => present.has(s.key));
    columns($("usageChart"), { buckets: bucketList(state.days, d.bucket), series: series.length ? series : SOURCES.slice(0, 1),
      get: (tt, key) => map.get(`${tt}|${key}`), bucketS: d.bucket, unit: "Tokens" });
    const rowFor = (r, label, color) => ({
      key: r.key, label, color,
      parts: [{ v: r.prompt - r.cached, color: "var(--series-1)", label: "read" }, { v: r.completion, color: "var(--series-2)", label: "written" }]
        .map((p) => ({ ...p, v: Math.max(0, p.v || 0) })),
      sub: `${full(r.calls)} call${r.calls === 1 ? "" : "s"} · ${compact(r.completion)} written · ${compact(r.prompt)} read${r.prompt ? ` (${Math.round((r.cached / r.prompt) * 100)}% cached)` : ""}`,
    });
    const simple = (r, label, color) => ({ ...rowFor(r, label, color), parts: [{ v: (r.prompt || 0) + (r.completion || 0), color: color || ONE, label: "tokens" }] });
    barList($("byOwner"), d.by_owner.map((r) => simple(r, who(r.key))), { onPick: (o) => { setOwner(o); go("activity"); } });
    const bySrc = {};
    for (const r of d.by_source) {
      const k = sourceOf(r.key);
      const a = bySrc[k] || (bySrc[k] = { key: k, calls: 0, prompt: 0, cached: 0, completion: 0 });
      for (const f of ["calls", "prompt", "cached", "completion"]) a[f] += r[f] || 0;
    }
    barList($("bySource"), SOURCES.filter((s) => bySrc[s.key]).map((s) => simple(bySrc[s.key], s.label, s.color)));
    barList($("byModel"), d.by_model.map((r) => simple(r, r.key || d.model_id || "model")));
  }

  async function loadPeople() {
    const d = await get("users", { days: state.days });
    addAccounts(d.users.map((u) => u.owner));
    const [key, dir] = state.sort.people;
    const rows = d.users.slice().sort((a, b) => (key === "owner" ? String(a.owner).localeCompare(String(b.owner)) * dir
      : ((a[key] || 0) - (b[key] || 0)) * dir));
    table($("peopleTable"), [
      { label: "Account", sort: "owner", cls: "first", cell: (u) => onlineCell(u.online, u.owner) },
      { label: "Last seen", sort: "last_seen", cell: (u) => (u.online ? "Now" : ago(u.last_seen)) },
      { label: "First seen", sort: "first_seen", cell: (u) => (u.first_seen ? new Date(u.first_seen * 1000).toLocaleDateString() : "—") },
      { label: "Sessions", sort: "sessions", num: true, cell: (u) => full(u.sessions) },
      { label: "Replies", sort: "replies", num: true, cell: (u) => full(u.replies) },
      { label: "Images", sort: "images", num: true, cell: (u) => full(u.images) },
      { label: "Code", sort: "code", num: true, cell: (u) => full(u.code) },
      { label: "Tokens", sort: "tokens", num: true, cell: (u) => compact(u.tokens) },
      { label: "Requests", sort: "requests", num: true, cell: (u) => compact(u.requests) },
    ], rows, {
      sortKey: state.sort.people,
      onSort: (k) => { state.sort.people = [k, state.sort.people[0] === k ? -state.sort.people[1] : -1]; loadPeople(); },
      onPick: (u) => { setOwner(u.owner); go("activity"); },
    });
    // devices first: the chart beside them grows to the height of their tile
    barList($("devices"), d.devices.map((r) => ({ key: null, label: r.device || "Unknown",
      parts: [{ v: r.sessions, color: ONE, label: "sessions" }], sub: `${r.people} ${r.people === 1 ? "person" : "people"}` })), { fmt: full, dense: true });
    const days = Math.min(state.days, 30);
    const byT = new Map(d.daily.map((r) => [r.t, r.people]));
    columns($("dailyChart"), { buckets: bucketList(days, 86400), series: [{ key: "p", label: "People", color: ONE }],
      get: (t) => byT.get(t) || 0, fmt: full, unit: "People" });
  }

  async function loadSessions() {
    const d = await get("sessions", { ...(state.owner ? { owner: state.owner } : {}), ...(state.onlyOnline ? { active: 1 } : {}) });
    addAccounts(d.sessions.map((s) => s.owner));
    const revocable = new Set(d.revocable || []);
    const cols = [
      { label: "Account", cls: "first", cell: (s) => onlineCell(s.online, s.owner) },
      { label: "Device", cell: (s) => s.device || "—" },
      { label: "From", cell: (s) => { const c = el("span"); c.append(document.createTextNode(s.country || "")); if (s.ip) { if (s.country) c.append(el("span", "small-muted", " · ")); c.append(el("span", "small-muted mono", s.ip)); } return c; } },
      { label: "Last in", cell: (s) => s.area || "—" },
      { label: "Signed in", cls: "tnum", cell: (s) => dateTime(s.first_seen) },
      { label: "Last seen", cls: "tnum", cell: (s) => (s.online ? "Now" : ago(s.last_seen)) },
      { label: "Length", num: true, cell: (s) => duration(s.last_seen - s.first_seen) },
      { label: "Requests", num: true, cell: (s) => full(s.requests) },
    ];
    if (d.auth_mode === "builtin") {
      cols.push({
        label: "",
        cell: (s) => {
          if (!revocable.has(s.id)) return el("span", "small-muted", "Ended");
          const b = el("button", "btn small", "Revoke");
          b.type = "button";
          b.addEventListener("click", async () => {
            b.disabled = true;
            try { await authReq("DELETE", `sessions/${encodeURIComponent(s.id)}`); loadSessions(); }
            catch (e) { b.disabled = false; $("loadErrorText").textContent = e.message; setBanner(true); }
          });
          return b;
        },
      });
    }
    table($("sessionsTable"), cols, d.sessions);
  }

  // ------------------------------------------------------------ users & access
  let authBanner = null;
  let rerenderUserTable = null;
  function showAuthNotice(text, copyUrl = null, isError = false) {
    const box = $("authNotice");
    if (!text) { box.hidden = true; box.replaceChildren(); authBanner = null; return; }
    authBanner = { text, copyUrl, isError };
    box.className = "auth-notice" + (isError ? " error" : "");
    box.replaceChildren();
    const top = el("div", "auth-notice-top");
    top.append(el("span", null, text));
    const close = el("button", "btn-quiet small", "Dismiss");
    close.type = "button";
    close.addEventListener("click", () => showAuthNotice(null));
    top.append(close);
    box.append(top);
    if (copyUrl) {
      const row = el("div", "copy-row");
      row.append(el("code", "copy-value", copyUrl));
      const cp = el("button", "btn small", "Copy link");
      cp.type = "button";
      cp.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(copyUrl); cp.textContent = "Copied"; setTimeout(() => { cp.textContent = "Copy link"; }, 1800); }
        catch { cp.textContent = "Select & copy"; }
      });
      row.append(cp);
      box.append(row);
    }
    box.hidden = false;
  }

  function bindUserSearch(totalCount, renderFn) {
    const search = $("userSearch");
    rerenderUserTable = renderFn;
    search.hidden = totalCount < 6;
    if (search.hidden) {
      state.userSearch = "";
      search.value = "";
    } else if (search.value !== state.userSearch) {
      search.value = state.userSearch;
    }
    renderFn();
  }

  function makeRoleChecks(opts = {}) {
    const wrap = el("div", "auth-checks");
    const mk = (k, label, lockedOn = false) => {
      const l = el("label", "auth-check" + (lockedOn ? " disabled" : ""));
      const c = el("input"); c.type = "checkbox"; c.dataset.role = k;
      if (lockedOn) { c.checked = true; c.disabled = true; }
      l.append(c, document.createTextNode(lockedOn ? `${label} (everyone)` : label));
      return [l, c];
    };
    const [lA, cA] = mk("is_admin", "Admin", false);
    const [lC, cC] = mk("can_code", "Code", !!opts.codeAll);
    const [lK, cK] = mk("can_api", "API", !!opts.apiAll);
    wrap.append(lA, lC, lK);
    return {
      wrap,
      values: () => ({
        is_admin: cA.checked,
        ...(opts.codeAll ? {} : { can_code: cC.checked }),
        ...(opts.apiAll ? {} : { can_api: cK.checked }),
      }),
      reset: () => {
        cA.checked = false;
        if (!opts.codeAll) cC.checked = false;
        if (!opts.apiAll) cK.checked = false;
      },
    };
  }

  async function loadUsers() {
    const cfg = await configReady;
    const mode = cfg?.auth_mode || state.authMode || "local";
    if (mode === "builtin") return loadBuiltinUsers();
    if (mode === "cloudflare") return loadCloudflareUsers();
    return loadLocalUsers();
  }

  function loadLocalUsers() {
    $("usersSummary").textContent = "Local single-user mode";
    $("userSearch").hidden = true;
    $("usersSecondaryLeft").hidden = true;
    $("usersSecondaryRight").hidden = true;
    showAuthNotice(null);
    empty($("authUsersTable"), "User management is available when Built-in auth or Cloudflare Access is enabled.");
  }

  async function loadCloudflareUsers() {
    const d = await adminReq("GET", "accounts");
    addAccounts(d.users.map((u) => u.email));
    $("usersSecondaryLeft").hidden = false;
    $("usersSecondaryRight").hidden = false;
    $("usersLeftTitle").textContent = "Add user";
    $("usersLeftHint").textContent = "Pre-assign roles to an email address before their first sign-in.";
    $("usersRightTitle").textContent = "Access policy";
    $("usersRightHint").textContent = "Changes save to webui.json and take effect immediately.";

    const adminCount = d.users.filter((u) => u.is_admin).length;
    $("usersSummary").textContent = `${d.users.length} account${d.users.length === 1 ? "" : "s"} · ${adminCount} admin${adminCount === 1 ? "" : "s"} · Cloudflare Access`;
    if (authBanner) showAuthNotice(authBanner.text, authBanner.copyUrl, authBanner.isError);

    const rolePill = (u, field, label) => {
      const inherited = (field === "can_code" && d.policy.code_all) || (field === "can_api" && d.policy.api_all);
      const on = !!u[field];
      const b = el("button", "pill auth-role" + (on ? " on" : "") + (inherited ? " inherited" : ""), label);
      b.type = "button";
      b.setAttribute("aria-pressed", String(on));
      if (inherited) {
        b.disabled = true;
        b.title = `${label} is enabled for everyone under Access policy.`;
      } else if (field === "is_admin" && u.email === d.self_email) {
        b.disabled = true;
        b.title = "You can't remove your own admin access.";
      } else if (field === "is_admin" && on && adminCount <= 1) {
        b.disabled = true;
        b.title = "Keep at least one admin account.";
      }
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await adminReq("PUT", `accounts/${encodeURIComponent(u.email)}`, { [field]: !on });
          const revokedNote = field === "can_api" && on && u.has_api_key ? " Their personal API key was revoked." : "";
          showAuthNotice(`${on ? "Removed" : "Granted"} ${label} ${on ? "from" : "to"} ${u.email}.${revokedNote}`);
          await loadCloudflareUsers();
        } catch (e) { showAuthNotice(e.message, null, true); b.disabled = false; }
      });
      return b;
    };

    const renderTable = () => {
      const q = state.userSearch.trim().toLowerCase();
      const rows = q ? d.users.filter((u) => u.email.toLowerCase().includes(q)) : d.users;
      if (!rows.length) return empty($("authUsersTable"), q ? "No accounts match that filter." : "No accounts recorded yet.");
      table($("authUsersTable"), [
        {
          label: "Account", cls: "first",
          cell: (u) => {
            const c = el("span", "cell-main");
            const dot = el("span", "dot" + (u.online ? " on" : ""));
            dot.setAttribute("aria-hidden", "true");
            const w = el("div", "auth-acct");
            const top = el("span", "auth-acct-email", u.email);
            if (u.email === d.self_email) top.append(document.createTextNode(" "), el("span", "tag accent", "You"));
            if (!u.last_seen) top.append(document.createTextNode(" "), el("span", "tag", "Not signed in yet"));
            if (u.online) top.append(el("span", "sr-only", " (connected now)"));
            w.append(top);
            c.append(dot, w);
            return c;
          },
        },
        {
          label: "Permissions",
          cell: (u) => {
            const g = el("div", "auth-tags");
            g.append(rolePill(u, "is_admin", "Admin"), rolePill(u, "can_code", "Code"), rolePill(u, "can_api", "API"));
            return g;
          },
        },
        {
          label: "API key",
          cell: (u) => {
            if (u.shared_api_key) return el("span", "tag", "Shared key");
            if (u.has_api_key) {
              const t = el("span", "tag ok", "Personal key");
              if (u.api_key_created) t.title = `Created ${dateTime(u.api_key_created)}`;
              return t;
            }
            return el("span", "small-muted", "—");
          },
        },
        { label: "Sessions", num: true, cell: (u) => full(u.sessions) },
        { label: "Last seen", cls: "tnum", cell: (u) => (u.online ? "Now" : u.last_seen ? ago(u.last_seen) : "Never") },
        {
          label: "Actions",
          cell: (u) => {
            const g = el("div", "auth-actions");
            if (u.has_api_key) {
              const revKey = el("button", "btn small", "Revoke key");
              revKey.type = "button";
              revKey.addEventListener("click", async () => {
                if (!await Dialog.confirm(`Revoke ${u.email}'s personal API key? Existing API clients using it will stop working immediately.`, { title: "Revoke API key", ok: "Revoke", danger: true })) return;
                revKey.disabled = true;
                try {
                  await adminReq("POST", `accounts/${encodeURIComponent(u.email)}/revoke-api-key`, {});
                  showAuthNotice(`Revoked personal API key for ${u.email}.`);
                  await loadCloudflareUsers();
                } catch (e) { showAuthNotice(e.message, null, true); revKey.disabled = false; }
              });
              g.append(revKey);
            }
            if (u.email !== d.self_email && u.configured) {
              const clr = el("button", "btn-danger small", "Clear roles");
              clr.type = "button";
              if (u.is_admin && adminCount <= 1) {
                clr.disabled = true;
                clr.title = "Keep at least one admin account.";
              }
              clr.addEventListener("click", async () => {
                if (!await Dialog.confirm(`Clear all configured roles for ${u.email} and revoke any personal API key? They can still sign in if Cloudflare Access allows them.`, { title: "Clear roles", ok: "Clear roles", danger: true })) return;
                clr.disabled = true;
                try {
                  await adminReq("DELETE", `accounts/${encodeURIComponent(u.email)}`);
                  showAuthNotice(`Cleared configured roles for ${u.email}.`);
                  await loadCloudflareUsers();
                } catch (e) { showAuthNotice(e.message, null, true); clr.disabled = false; }
              });
              g.append(clr);
            }
            if (!g.childElementCount) g.append(el("span", "small-muted", "—"));
            return g;
          },
        },
      ], rows);
    };
    bindUserSearch(d.users.length, renderTable);

    // Left tile: Assign roles by email
    const onb = $("authOnboarding");
    onb.replaceChildren();
    const addSec = el("div", "auth-sub");
    addSec.append(el("h3", "auth-sub-title", "Assign roles by email"));
    const addForm = el("form", "auth-inline-form");
    const addEmail = el("input", "input"); addEmail.type = "email"; addEmail.placeholder = "person@example.com"; addEmail.required = true;
    const addRoles = makeRoleChecks({ codeAll: d.policy.code_all, apiAll: d.policy.api_all });
    const addBtn = el("button", "btn btn-primary small", "Assign roles"); addBtn.type = "submit";
    const addRow = el("div", "auth-form-row"); addRow.append(addEmail, addBtn);
    addForm.append(addRow, addRoles.wrap);
    addForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      addBtn.disabled = true;
      try {
        const target = addEmail.value.trim();
        await adminReq("POST", "accounts", { email: target, ...addRoles.values() });
        addEmail.value = ""; addRoles.reset();
        showAuthNotice(`Saved roles for ${target}.`);
        await loadCloudflareUsers();
      } catch (err) { showAuthNotice(err.message, null, true); addBtn.disabled = false; }
    });
    addSec.append(addForm, el("p", "field-hint", "Cloudflare Access decides who can sign in at all. Use this form to pre-assign Admin, Code, or API access for an email address."));
    onb.append(addSec);

    // Right tile: Wildcard access policy
    const cfgBox = $("authConfigBox");
    cfgBox.replaceChildren();
    const polForm = el("form", "auth-stack");

    const codeLbl = el("label", "switch-row");
    const codeCb = el("input", "switch"); codeCb.type = "checkbox"; codeCb.checked = !!d.policy.code_all;
    const codeTxt = el("span", "switch-text");
    codeTxt.append(el("span", "field-label", "Allow Code mode for everyone"), el("span", "field-hint", "When off, only accounts with Code enabled above can use Code mode."));
    codeLbl.append(codeCb, codeTxt);
    polForm.append(codeLbl);

    const apiLbl = el("label", "switch-row");
    const apiCb = el("input", "switch"); apiCb.type = "checkbox"; apiCb.checked = !!d.policy.api_all;
    const apiTxt = el("span", "switch-text");
    apiTxt.append(el("span", "field-label", "Allow personal API keys for everyone"), el("span", "field-hint", "When off, only accounts with API enabled can hold personal keys (other keys are revoked)."));
    apiLbl.append(apiCb, apiTxt);
    polForm.append(apiLbl);

    const saveBtn = el("button", "btn btn-primary", "Save policy");
    saveBtn.type = "submit";
    polForm.append(saveBtn);
    polForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      saveBtn.disabled = true;
      try {
        const r = await adminReq("PUT", "policy", { code_all: codeCb.checked, api_all: apiCb.checked });
        const note = r.revoked_keys ? ` Revoked ${r.revoked_keys} personal API key${r.revoked_keys === 1 ? "" : "s"}.` : "";
        showAuthNotice(`Saved access policy.${note}`);
        await loadCloudflareUsers();
      } catch (err) { showAuthNotice(err.message, null, true); saveBtn.disabled = false; }
    });
    cfgBox.append(polForm);
  }

  async function loadBuiltinUsers() {
    const d = await authReq("GET", "overview");
    addAccounts(d.users.map((u) => u.email));
    $("usersSecondaryLeft").hidden = false;
    $("usersSecondaryRight").hidden = false;
    $("usersLeftTitle").textContent = "Add & invite accounts";
    $("usersLeftHint").textContent = "Create accounts directly, pre-approve emails, or generate one-time invite links.";
    $("usersRightTitle").textContent = "Access & SSO";
    $("usersRightHint").textContent = "Changes take effect immediately.";

    const activeAdmins = d.users.filter((u) => u.is_admin && !u.disabled).length;
    $("usersSummary").textContent = `${d.users.length} account${d.users.length === 1 ? "" : "s"} · ${activeAdmins} admin${activeAdmins === 1 ? "" : "s"} · ${d.config.access_mode === "open" ? "Open access" : "Whitelist mode"}`;
    if (authBanner) showAuthNotice(authBanner.text, authBanner.copyUrl, authBanner.isError);

    const rolePill = (u, field, label) => {
      const on = !!u[field];
      const b = el("button", "pill auth-role" + (on ? " on" : ""), label);
      b.type = "button";
      b.setAttribute("aria-pressed", String(on));
      if (field === "is_admin" && u.id === d.self_id) {
        b.disabled = true;
        b.title = "You can't remove your own admin access.";
      } else if (field === "is_admin" && on && !u.disabled && activeAdmins <= 1) {
        b.disabled = true;
        b.title = "Keep at least one active admin account.";
      }
      b.addEventListener("click", async () => {
        b.disabled = true;
        try {
          await authReq("PUT", `users/${encodeURIComponent(u.id)}`, { [field]: !on });
          showAuthNotice(`${on ? "Removed" : "Granted"} ${label} ${on ? "from" : "to"} ${u.email}.`);
          await loadBuiltinUsers();
        } catch (e) { showAuthNotice(e.message, null, true); b.disabled = false; }
      });
      return b;
    };

    const renderTable = () => {
      const q = state.userSearch.trim().toLowerCase();
      const rows = q ? d.users.filter((u) => u.email.toLowerCase().includes(q) || (u.name || "").toLowerCase().includes(q)) : d.users;
      if (!rows.length) return empty($("authUsersTable"), q ? "No accounts match that filter." : "No accounts yet.");
      table($("authUsersTable"), [
        {
          label: "Account", cls: "first",
          cell: (u) => {
            const w = el("div", "auth-acct");
            const top = el("span", "auth-acct-email", u.email);
            if (u.id === d.self_id) top.append(document.createTextNode(" "), el("span", "tag accent", "You"));
            if (u.disabled) top.append(document.createTextNode(" "), el("span", "tag danger", "Disabled"));
            w.append(top);
            if (u.name) w.append(el("span", "small-muted", u.name));
            return w;
          },
        },
        {
          label: "Sign-in",
          cell: (u) => {
            const g = el("div", "auth-tags");
            if (u.has_password) g.append(el("span", "tag", "Password"));
            for (const id of u.identities || []) g.append(el("span", "tag", id.name || id.provider));
            if (!g.childElementCount) g.append(el("span", "small-muted", "None"));
            return g;
          },
        },
        {
          label: "Permissions",
          cell: (u) => {
            const g = el("div", "auth-tags");
            g.append(rolePill(u, "is_admin", "Admin"), rolePill(u, "can_code", "Code"), rolePill(u, "can_api", "API"));
            return g;
          },
        },
        { label: "Sessions", num: true, cell: (u) => full(u.active_sessions) },
        { label: "Last seen", cls: "tnum", cell: (u) => ago(u.last_seen) },
        {
          label: "Actions",
          cell: (u) => {
            const g = el("div", "auth-actions");
            const nameBtn = el("button", "btn small", "Edit name");
            nameBtn.type = "button";
            nameBtn.addEventListener("click", async () => {
              const next = await Dialog.prompt({
                title: "Edit display name", label: "Display name", value: u.name || "",
                placeholder: "Optional name", ok: "Save",
                validate: (v) => (v.length <= 80 ? "" : "Keep names under 80 characters."),
              });
              if (next === null) return;
              nameBtn.disabled = true;
              try {
                await authReq("PUT", `users/${encodeURIComponent(u.id)}`, { name: next });
                showAuthNotice(`Updated display name for ${u.email}.`);
                await loadBuiltinUsers();
              } catch (e) { showAuthNotice(e.message, null, true); nameBtn.disabled = false; }
            });
            g.append(nameBtn);

            const resetBtn = el("button", "btn small", "Reset link");
            resetBtn.type = "button";
            resetBtn.addEventListener("click", async () => {
              resetBtn.disabled = true;
              try {
                const r = await authReq("POST", `users/${encodeURIComponent(u.id)}/reset-link`, {});
                showAuthNotice(`One-time password reset link for ${u.email} (valid 24 hours):`, r.url);
                await loadBuiltinUsers();
              } catch (e) { showAuthNotice(e.message, null, true); resetBtn.disabled = false; }
            });
            g.append(resetBtn);

            if (u.active_sessions > 0) {
              const kickBtn = el("button", "btn small", "Sign out");
              kickBtn.type = "button";
              kickBtn.addEventListener("click", async () => {
                kickBtn.disabled = true;
                try {
                  await authReq("POST", `users/${encodeURIComponent(u.id)}/revoke-sessions`, {});
                  showAuthNotice(`Signed out all devices for ${u.email}.`);
                  await loadBuiltinUsers();
                } catch (e) { showAuthNotice(e.message, null, true); kickBtn.disabled = false; }
              });
              g.append(kickBtn);
            }

            if (u.id !== d.self_id) {
              const disBtn = el("button", u.disabled ? "btn small" : "btn-danger small", u.disabled ? "Enable" : "Disable");
              disBtn.type = "button";
              disBtn.addEventListener("click", async () => {
                disBtn.disabled = true;
                try {
                  await authReq("PUT", `users/${encodeURIComponent(u.id)}`, { disabled: !u.disabled });
                  showAuthNotice(`${u.disabled ? "Re-enabled" : "Disabled"} ${u.email}.`);
                  await loadBuiltinUsers();
                } catch (e) { showAuthNotice(e.message, null, true); disBtn.disabled = false; }
              });
              g.append(disBtn);

              const delBtn = el("button", "btn-danger small", "Delete");
              delBtn.type = "button";
              delBtn.addEventListener("click", async () => {
                if (!await Dialog.confirm(`Delete account ${u.email}? Their sign-in access and sessions will be removed immediately.`, { ok: "Delete", danger: true })) return;
                delBtn.disabled = true;
                try {
                  await authReq("DELETE", `users/${encodeURIComponent(u.id)}`);
                  showAuthNotice(`Deleted account ${u.email}.`);
                  await loadBuiltinUsers();
                } catch (e) { showAuthNotice(e.message, null, true); delBtn.disabled = false; }
              });
              g.append(delBtn);
            }
            return g;
          },
        },
      ], rows);
    };
    bindUserSearch(d.users.length, renderTable);

    // Add & invite accounts panel
    const onb = $("authOnboarding");
    onb.replaceChildren();

    // Direct create account form
    const anySsoActive = Object.values(d.config.sso || {}).some((s) => s.active);
    const createSec = el("div", "auth-sub");
    createSec.append(el("h3", "auth-sub-title", "Create account"));
    const createForm = el("form", "auth-inline-form");
    const cEmail = el("input", "input"); cEmail.type = "email"; cEmail.placeholder = "person@example.com"; cEmail.required = true;
    const cName = el("input", "input"); cName.type = "text"; cName.placeholder = "Display name (optional)"; cName.maxLength = 80;
    const cPw = el("input", "input"); cPw.type = "password"; cPw.autocomplete = "new-password";
    cPw.placeholder = anySsoActive ? "Password (optional if using SSO)" : "Password (min 10 chars)";
    if (!anySsoActive) cPw.required = true;
    const cRoles = makeRoleChecks();
    const cBtn = el("button", "btn btn-primary small", "Create account"); cBtn.type = "submit";
    const cRow1 = el("div", "auth-form-row"); cRow1.append(cEmail, cName);
    const cRow2 = el("div", "auth-form-row"); cRow2.append(cPw, cBtn);
    createForm.append(cRow1, cRow2, cRoles.wrap);
    createForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      cBtn.disabled = true;
      try {
        const created = await authReq("POST", "users", {
          email: cEmail.value.trim(),
          name: cName.value.trim(),
          password: cPw.value || null,
          ...cRoles.values(),
        });
        cEmail.value = ""; cName.value = ""; cPw.value = ""; cRoles.reset();
        showAuthNotice(`Created account ${created.email}.`);
        await loadBuiltinUsers();
      } catch (err) { showAuthNotice(err.message, null, true); cBtn.disabled = false; }
    });
    createSec.append(createForm);
    onb.append(createSec);

    // Invite form
    const invSec = el("div", "auth-sub");
    invSec.append(el("h3", "auth-sub-title", "Create one-time invite link"));
    const invForm = el("form", "auth-inline-form");
    const invEmail = el("input", "input"); invEmail.type = "email"; invEmail.placeholder = "Lock to email (optional)";
    const invDays = el("input", "input auth-days"); invDays.type = "number"; invDays.min = "1"; invDays.max = "30"; invDays.value = "7"; invDays.title = "Expires in days";
    const invRoles = makeRoleChecks();
    const invBtn = el("button", "btn small", "Create invite"); invBtn.type = "submit";
    const invRow = el("div", "auth-form-row"); invRow.append(invEmail, invDays, invBtn);
    invForm.append(invRow, invRoles.wrap);
    invForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      invBtn.disabled = true;
      try {
        const r = await authReq("POST", "invites", { email: invEmail.value.trim() || null, expires_days: Number(invDays.value) || 7, ...invRoles.values() });
        invEmail.value = ""; invRoles.reset();
        showAuthNotice(`Invite link created${r.email ? ` for ${r.email}` : ""}:`, r.url);
        await loadBuiltinUsers();
      } catch (err) { showAuthNotice(err.message, null, true); invBtn.disabled = false; }
    });
    invSec.append(invForm);

    if (d.invites.length) {
      const ul = el("ul", "rows auth-list");
      for (const inv of d.invites) {
        const li = el("li");
        const left = el("div", "auth-list-meta");
        left.append(
          el("span", "auth-acct-email", inv.email || "Any email (single-use)"),
          el("span", "small-muted", `${inv.purpose === "reset" ? "Password reset" : "Invite"} · expires ${dateTime(inv.expires_at)}`),
        );
        const rev = el("button", "btn-quiet small", "Revoke"); rev.type = "button";
        rev.addEventListener("click", async () => {
          rev.disabled = true;
          try { await authReq("DELETE", `invites/${encodeURIComponent(inv.id)}`); await loadBuiltinUsers(); }
          catch (err) { showAuthNotice(err.message, null, true); rev.disabled = false; }
        });
        li.append(left, rev);
        ul.append(li);
      }
      invSec.append(ul);
    }
    onb.append(invSec);

    // Whitelist form
    const wlSec = el("div", "auth-sub");
    wlSec.append(el("h3", "auth-sub-title", "Email whitelist"));
    wlSec.append(el("p", "field-hint", "Pre-approved emails can sign in immediately with GitHub/Discord or create a password."));
    const wlForm = el("form", "auth-inline-form");
    const wlEmail = el("input", "input"); wlEmail.type = "email"; wlEmail.placeholder = "person@example.com"; wlEmail.required = true;
    const wlRoles = makeRoleChecks();
    const wlBtn = el("button", "btn small", "Add email"); wlBtn.type = "submit";
    const wlRow = el("div", "auth-form-row"); wlRow.append(wlEmail, wlBtn);
    wlForm.append(wlRow, wlRoles.wrap);
    wlForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      wlBtn.disabled = true;
      try {
        await authReq("POST", "whitelist", { email: wlEmail.value.trim(), ...wlRoles.values() });
        wlEmail.value = ""; wlRoles.reset();
        showAuthNotice("Added to whitelist.");
        await loadBuiltinUsers();
      } catch (err) { showAuthNotice(err.message, null, true); wlBtn.disabled = false; }
    });
    wlSec.append(wlForm);

    if (d.whitelist.length) {
      const ul = el("ul", "rows auth-list");
      for (const w of d.whitelist) {
        const li = el("li");
        const left = el("div", "auth-list-meta");
        const roles = [w.is_admin && "Admin", w.can_code && "Code", w.can_api && "API"].filter(Boolean).join(", ");
        left.append(el("span", "auth-acct-email", w.email), el("span", "small-muted", roles || "Standard account"));
        const rem = el("button", "btn-quiet small", "Remove"); rem.type = "button";
        rem.addEventListener("click", async () => {
          rem.disabled = true;
          try { await authReq("DELETE", `whitelist/${encodeURIComponent(w.email)}`); await loadBuiltinUsers(); }
          catch (err) { showAuthNotice(err.message, null, true); rem.disabled = false; }
        });
        li.append(left, rem);
        ul.append(li);
      }
      wlSec.append(ul);
    } else {
      wlSec.append(el("p", "small-muted", "No pending whitelisted emails."));
    }
    onb.append(wlSec);

    // Access & SSO configuration panel
    const cfgBox = $("authConfigBox");
    cfgBox.replaceChildren();
    const cfgForm = el("form", "auth-stack");

    const modeSeg = el("div", "segmented");
    let chosenMode = d.config.access_mode;
    const bWl = el("button", null, "Whitelist"); bWl.type = "button";
    const bOpen = el("button", null, "Open access"); bOpen.type = "button";
    const paintMode = () => {
      bWl.setAttribute("aria-pressed", String(chosenMode === "whitelist"));
      bOpen.setAttribute("aria-pressed", String(chosenMode === "open"));
    };
    bWl.addEventListener("click", () => { chosenMode = "whitelist"; paintMode(); });
    bOpen.addEventListener("click", () => { chosenMode = "open"; paintMode(); });
    paintMode();
    modeSeg.append(bWl, bOpen);
    const modeField = el("div", "field");
    modeField.append(el("span", "field-label", "Registration policy"), modeSeg,
      el("span", "field-hint", "Whitelist restricts sign-up to invited or pre-approved emails. Open access lets anyone sign up."));
    cfgForm.append(modeField);

    const pwLbl = el("label", "switch-row");
    const pwCb = el("input", "switch"); pwCb.type = "checkbox"; pwCb.checked = !!d.config.password_enabled;
    const pwTxt = el("span", "switch-text");
    pwTxt.append(el("span", "field-label", "Allow password sign-in"), el("span", "field-hint", "Users can sign in with email and password alongside SSO."));
    pwLbl.append(pwCb, pwTxt);
    cfgForm.append(pwLbl);

    const daysIn = el("input", "input"); daysIn.type = "number"; daysIn.min = "1"; daysIn.max = "365"; daysIn.value = String(d.config.session_days || 30);
    const daysField = el("label", "field");
    daysField.append(el("span", "field-label", "Session duration (days)"), daysIn);
    cfgForm.append(daysField);

    const ssoInputs = {};
    for (const [pid, sc] of Object.entries(d.config.sso || {})) {
      const block = el("div", "auth-sub");
      const head = el("div", "auth-sso-head");
      const swLbl = el("label", "switch-row");
      const cb = el("input", "switch"); cb.type = "checkbox"; cb.checked = !!sc.enabled;
      const t = el("span", "field-label", `${sc.name} SSO`);
      swLbl.append(cb, t);
      head.append(swLbl, el("span", "tag" + (sc.active ? " ok" : ""), sc.active ? "Active" : "Off"));
      block.append(head);

      const cbRow = el("div", "copy-row");
      cbRow.append(el("code", "copy-value", sc.callback_url));
      const cp = el("button", "btn-quiet small", "Copy URL"); cp.type = "button";
      cp.addEventListener("click", async () => {
        try { await navigator.clipboard.writeText(sc.callback_url); cp.textContent = "Copied"; setTimeout(() => { cp.textContent = "Copy URL"; }, 1600); }
        catch {}
      });
      cbRow.append(cp);
      const cbField = el("div", "field");
      cbField.append(el("span", "field-hint", `Callback URL for your ${sc.name} OAuth app`), cbRow);
      block.append(cbField);

      const cidIn = el("input", "input"); cidIn.type = "text"; cidIn.value = sc.client_id || ""; cidIn.placeholder = `${sc.name} Client ID`; cidIn.autocomplete = "off";
      const csecIn = el("input", "input"); csecIn.type = "password"; csecIn.placeholder = sc.secret_set ? "Saved — leave blank to keep" : `${sc.name} Client Secret`; csecIn.autocomplete = "new-password";
      const f1 = el("label", "field"); f1.append(el("span", "field-label", "Client ID"), cidIn);
      const f2 = el("label", "field"); f2.append(el("span", "field-label", "Client Secret"), csecIn);
      block.append(f1, f2);
      cfgForm.append(block);
      ssoInputs[pid] = { cb, cidIn, csecIn };
    }

    const saveBtn = el("button", "btn btn-primary", "Save auth settings");
    saveBtn.type = "submit";
    cfgForm.append(saveBtn);
    cfgForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      saveBtn.disabled = true;
      const ssoPatch = {};
      for (const [pid, refs] of Object.entries(ssoInputs)) {
        ssoPatch[pid] = { enabled: refs.cb.checked, client_id: refs.cidIn.value.trim() };
        if (refs.csecIn.value.trim()) ssoPatch[pid].client_secret = refs.csecIn.value.trim();
      }
      try {
        await authReq("PUT", "config", {
          access_mode: chosenMode,
          password_enabled: pwCb.checked,
          session_days: Number(daysIn.value) || 30,
          sso: ssoPatch,
        });
        showAuthNotice("Saved authentication settings.");
        await loadBuiltinUsers();
      } catch (err) { showAuthNotice(err.message, null, true); saveBtn.disabled = false; }
    });
    cfgBox.append(cfgForm);
  }

  let feedDay = null;
  async function loadActivity(more = false) {
    const d = await get("activity", { limit: 100, ...(state.owner ? { owner: state.owner } : {}), ...(state.kind ? { kind: state.kind } : {}),
      ...(more && state.feedBefore ? { before: state.feedBefore } : {}) });
    addAccounts(d.activity.map((a) => a.owner));
    const ks = $("kind");
    const have = new Set([...ks.options].map((o) => o.value));
    const groups = new Set(d.kinds.map((k) => k.kind.split(".")[0]));
    for (const g of groups) if (!have.has(g)) { const o = el("option", null, { chat: "Chat", session: "Sign-ins", image: "Images", code: "Code", file: "Uploads", settings: "Settings", memory: "Memory", profile: "Profiles", data: "Exports", auth: "Users & access", admin: "Admin" }[g] || g); o.value = g; ks.append(o); }
    feedDay = feedItems($("feed"), d.activity, { append: more, lastDay: more ? feedDay : null });
    state.feedBefore = d.activity.length ? d.activity[d.activity.length - 1].id : null;
    $("moreFeed").hidden = d.activity.length < 100;
  }

  async function loadTelemetry() {
    const d = await get("telemetry", { days: state.days });
    const total = d.series.reduce((a, r) => a + r.n, 0);
    const errors = d.series.reduce((a, r) => a + (r.errors || 0), 0);
    const refused = d.series.reduce((a, r) => a + (r.refused || 0), 0);
    const timed = d.routes.filter((r) => r.avg_ms > 0);
    const avg = timed.reduce((a, r) => a + r.avg_ms * r.n, 0) / Math.max(1, timed.reduce((a, r) => a + r.n, 0));
    $("reqTiles").replaceChildren(
      tile("Requests", total, `last ${d.days === 1 ? "24 hours" : `${d.days} days`}`),
      tile("Server errors", errors, total ? `${((errors / total) * 100).toFixed(2)}% of requests` : ""),
      tile("Refused", refused, "4xx: not found, signed out, conflicts"),
      tile("Average time", `${Math.round(avg)} ms`, "per request, streams left out", { title: `${avg.toFixed(1)} ms` }),
    );
    const byT = new Map(d.series.map((r) => [r.t, r]));
    columns($("reqChart"), {
      buckets: bucketList(d.days, d.bucket),
      series: [{ key: "ok", label: "Answered", color: "var(--series-1)" }, { key: "refused", label: "Refused (4xx)", color: "var(--series-3)" },
        { key: "errors", label: "Server errors (5xx)", color: "var(--series-error)" }],
      get: (t, k) => { const r = byT.get(t); if (!r) return 0; return k === "ok" ? r.n - (r.errors || 0) - (r.refused || 0) : r[k] || 0; },
      fmt: full, bucketS: d.bucket, unit: "Requests",
    });
    table($("routesTable"), [
      { label: "Route", cls: "first", cell: (r) => { const c = el("span", "route"); c.append(el("span", "method", r.method), el("code", null, r.route)); return c; } },
      { label: "Requests", num: true, cell: (r) => full(r.n) },
      { label: "4xx", num: true, cell: (r) => full(r.refused || 0) },
      { label: "5xx", num: true, cell: (r) => full(r.errors || 0) },
      { label: "Average", num: true, cell: (r) => (/\/(events|stream)$/.test(r.route) ? "stream" : msText(r.avg_ms || 0)) },
      { label: "p95", num: true, cell: (r) => (r.p95_ms > 0 ? msText(r.p95_ms) : "—") },
      { label: "Slowest", num: true, cell: (r) => (r.max_ms > 0 ? msText(r.max_ms) : "—") },
    ], d.routes);
  }

  // ------------------------------------------------------------ System: this computer
  const GiB = 2 ** 30;
  /** Memory in binary units (as Activity Monitor shows it). */
  function memText(n) {
    if (n == null) return "—";
    if (n >= GiB) return `${(n / GiB).toFixed(n >= 100 * GiB ? 0 : 1)} GB`;
    return `${Math.round(n / 2 ** 20)} MB`;
  }
  /** Disk sizes and traffic in decimal units (as Finder and network tools show them). */
  function sizeText(n, digits = 1) {
    if (n == null) return "—";
    for (const [d, s] of [[1e12, "TB"], [1e9, "GB"], [1e6, "MB"], [1e3, "KB"]]) {
      if (n >= d) { const v = n / d; return `${v >= 100 ? Math.round(v) : v.toFixed(digits).replace(/\.0$/, "")} ${s}`; }
    }
    return `${Math.round(n)} B`;
  }
  const rateText = (n) => (n == null ? "—" : `${sizeText(n)}/s`);
  const pctText = (n) => (n == null ? "—" : `${Math.round(n)}%`);

  /** A small line under a KPI figure: the last few minutes of one measure. */
  function spark(values, max) {
    const pts = values.filter((v) => v != null);
    if (pts.length < 2) return null;
    const W = 120, H = 28;
    const top = max || Math.max(...pts) || 1;
    const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: "none", class: "spark", "aria-hidden": "true" });
    const x = (i) => (i / (values.length - 1)) * W;
    const y = (v) => H - 1 - (Math.min(v, top) / top) * (H - 2);
    let d = "";
    values.forEach((v, i) => { if (v != null) d += `${d && values[i - 1] != null ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`; });
    s.append(svg("path", { d: d + "", class: "spark-line" }));
    return s;
  }

  /** Lines over time. rows: [[t, ...]]; series: [{i, label, color}]; max: a fixed top (100 for %) or null. */
  function lines(target, { rows, series, max = null, fmt, axisFmt = fmt, window, now, unit, area = false }) {
    target.replaceChildren();
    const vals = rows.flatMap((r) => series.map((s) => r[s.i])).filter((v) => v != null);
    if (rows.length < 2 || !vals.length) return empty(target, "Collecting readings: the chart fills in over the next minute.");
    if (series.length > 1) {
      const lg = el("ul", "legend");
      for (const s of series) { const li = el("li"); const k = el("span", "key"); k.style.background = s.color; li.append(k, document.createTextNode(s.label)); lg.append(li); }
      target.append(lg);
    }
    const W = Math.max(280, target.clientWidth || 640);
    const H = target.classList.contains("tall") ? (W < 520 ? 200 : 260) : target.classList.contains("short") ? 120 : (W < 520 ? 160 : 190);
    const T = 10, B = 24;
    let top = max;
    if (top == null) { const m = Math.max(...vals) || 1; const st = niceStep(m); top = Math.ceil(m / st) * st || 1; }
    const step = max != null ? max / 4 : niceStep(top);
    let L = 0;
    for (let v = 0; v <= top + 1e-9; v += step) L = Math.max(L, 9 + 6.6 * axisFmt(v).length);
    const t0 = now - window;
    const x = (t) => L + (W - L) * ((t - t0) / window);
    const y = (v) => T + (H - T - B) * (1 - Math.min(v, top) / top);
    const s = svg("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H, role: "img", "aria-label": `${unit} over the last ${windowName(window)}` });
    for (let v = 0; v <= top + 1e-9; v += step) {
      s.append(svg("line", { x1: L, x2: W, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid-line" }));
      const tx = svg("text", { x: 0, y: y(v) + 4 }); tx.textContent = axisFmt(v); s.append(tx);
    }
    // time labels on round minutes / hours
    const tickS = [60, 300, 600, 900, 1800, 3600, 7200, 10800, 21600].find((k) => window / k <= Math.max(2, Math.floor((W - L) / 80))) || 21600;
    for (let t = Math.ceil((t0 + TZ) / tickS) * tickS - TZ; t <= now; t += tickS) {
      if (x(t) < L + 16 || x(t) > W - 16) continue;
      const tx = svg("text", { x: x(t), y: H - 6, "text-anchor": "middle" }); tx.textContent = clock(t); s.append(tx);
    }
    // a gap of more than 3 readings breaks the line (the server was off, or the sampler was slow)
    const gap = Math.max(90, window / 120);
    const marks = svg("g", { class: "marks" });
    for (const sr of series) {
      let d = "", lastT = null, seg = [];
      const segs = [];
      for (const r of rows) {
        const v = r[sr.i];
        if (v == null || (lastT != null && r[0] - lastT > gap)) { if (seg.length) segs.push(seg); seg = []; }
        if (v != null) seg.push([x(r[0]), y(v)]);
        lastT = r[0];
      }
      if (seg.length) segs.push(seg);
      for (const sg of segs) {
        d += "M" + sg.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L");
        if (area && sg.length > 1) {
          marks.append(svg("path", { d: `M${sg[0][0].toFixed(1)},${y(0)}L` + sg.map(([a, b]) => `${a.toFixed(1)},${b.toFixed(1)}`).join("L") + `L${sg[sg.length - 1][0].toFixed(1)},${y(0)}Z`,
            class: "area", fill: sr.color }));
        }
      }
      marks.append(svg("path", { d, class: "line", stroke: sr.color }));
    }
    s.append(marks);
    // hover: the nearest reading, with a rule and dots
    const rule = svg("line", { y1: T, y2: H - B, class: "rule", visibility: "hidden" });
    const dots = series.map((sr) => svg("circle", { r: 3.5, class: "dot-mark", fill: sr.color, visibility: "hidden" }));
    s.append(rule, ...dots);
    const hit = svg("rect", { x: L, y: 0, width: W - L, height: H - B, class: "hit", tabindex: "0", "aria-label": `${unit}: hover or use arrow keys to read values` });
    let at = rows.length - 1;
    const pick = (i, ev) => {
      at = Math.max(0, Math.min(rows.length - 1, i));
      const r = rows[at];
      rule.setAttribute("x1", x(r[0])); rule.setAttribute("x2", x(r[0])); rule.setAttribute("visibility", "visible");
      series.forEach((sr, j) => {
        const v = r[sr.i];
        dots[j].setAttribute("visibility", v == null ? "hidden" : "visible");
        if (v != null) { dots[j].setAttribute("cx", x(r[0])); dots[j].setAttribute("cy", y(v)); }
      });
      const box = s.getBoundingClientRect();
      const px = box.left + (x(r[0]) / W) * box.width;
      showTip(ev && ev.clientX != null ? ev : { right: px, top: box.top + 8 }, new Date(r[0] * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }),
        series.map((sr) => ({ color: sr.color, label: sr.label, value: fmt(r[sr.i]) })));
    };
    const nearest = (ev) => {
      const box = s.getBoundingClientRect();
      const t = t0 + (((ev.clientX - box.left) / box.width) * W - L) / (W - L) * window;
      let best = 0;
      rows.forEach((r, i) => { if (Math.abs(r[0] - t) < Math.abs(rows[best][0] - t)) best = i; });
      return best;
    };
    const hide = () => { rule.setAttribute("visibility", "hidden"); dots.forEach((d) => d.setAttribute("visibility", "hidden")); hideTip(); };
    hit.addEventListener("pointermove", (ev) => pick(nearest(ev), ev));
    hit.addEventListener("pointerleave", hide);
    hit.addEventListener("focus", () => pick(at));
    hit.addEventListener("blur", hide);
    hit.addEventListener("keydown", (ev) => {
      const d = ev.key === "ArrowRight" ? 1 : ev.key === "ArrowLeft" ? -1 : 0;
      if (d) { ev.preventDefault(); pick(at + d); }
    });
    s.append(hit);
    const plot = el("div", "plot"); plot.append(s);
    target.append(plot);
  }
  const windowName = (w) => ({ 900: "15 minutes", 3600: "hour", 21600: "6 hours", 86400: "24 hours" })[w] || `${Math.round(w / 60)} minutes`;

  /** One bar split into parts of a whole: [{v, color, label}], the rest left empty. */
  function meter(total, parts, cls = "") {
    const track = el("div", "meter " + cls);
    track.setAttribute("role", "img");
    track.setAttribute("aria-label", parts.map((p) => `${p.label} ${Math.round((p.v / total) * 100)}%`).join(", "));
    for (const p of parts) {
      if (!(p.v > 0)) continue;
      const f = el("span", "seg-fill"); f.style.width = `${Math.min(100, (p.v / total) * 100)}%`; f.style.background = p.color;
      f.addEventListener("pointermove", (e) => showTip(e, p.label, [{ color: p.color, label: p.text || "", value: `${Math.round((p.v / total) * 100)}%` }]));
      f.addEventListener("pointerleave", hideTip);
      track.append(f);
    }
    return track;
  }
  function legendRows(items) {
    const ul = el("ul", "legend sys-legend");
    for (const it of items) {
      const li = el("li"); const k = el("span", "key"); k.style.background = it.color;
      li.append(k, document.createTextNode(`${it.label} `), el("b", null, it.value));
      ul.append(li);
    }
    return ul;
  }

  function formatModelMem(m) {
    const vram = Number(m.est_vram_gb || 0);
    const ram = Number(m.est_ram_gb || 0);
    const total = Number(m.est_total_gb || 0);
    if (vram > 0 && ram > 0) return `${vram.toFixed(1)} GB VRAM · ${ram.toFixed(1)} GB RAM`;
    if (vram > 0) return `${vram.toFixed(1)} GB VRAM`;
    if (ram > 0) return `${ram.toFixed(1)} GB RAM`;
    if (total > 0) return `${total.toFixed(1)} GB`;
    return "—";
  }

  function runtimeStateTag(st) {
    const cls = st === "loaded" ? "tag ok"
      : st === "sleeping" ? "tag signal"
      : (st === "loading" || st === "unloading") ? "tag accent"
      : "tag";
    return el("span", cls, st);
  }

  async function runtimeAction(action, modelId, btns) {
    for (const b of btns) b.disabled = true;
    try {
      const r = await fetch(`/api/models/${action}`, {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId }),
      });
      let d = null;
      try { d = await r.json(); } catch {}
      if (!r.ok) throw new Error(d?.error || `The server returned ${r.status}.`);
      await loadRuntime();
    } catch (e) {
      const hint = $("runtimeHint");
      if (hint) hint.textContent = e.message || `Failed to ${action} ${modelId}`;
      for (const b of btns) b.disabled = false;
    }
  }

  /** Which LoRA the Unfiltered switch applies. Switching takes effect on the next request (no reload),
   *  but an adapter added to models.json after the model started needs it reloaded first. */
  function runtimeLoraCell(m) {
    const lora = m.lora;
    if (!lora || !Array.isArray(lora.adapters) || !lora.adapters.length) return "—";
    const id = m.id || m.model_id || "";
    const wrap = el("span", "cell-text");
    if (!lora.switchable || lora.adapters.length < 2) {
      wrap.append(el("span", "primary", lora.adapters[0].name));
      return wrap;
    }
    const seg = el("div", "segmented");
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", `Unfiltered LoRA for ${m.name || id}`);
    const btns = lora.adapters.map((a) => {
      const b = el("button", null, a.name);
      b.type = "button";
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(a.id === lora.active));
      b.addEventListener("click", () => {
        if (a.id !== lora.active) switchLora(id, a.id, btns);
      });
      return b;
    });
    seg.append(...btns);
    wrap.append(seg);
    const active = lora.adapters.find((a) => a.id === lora.active);
    const notes = [];
    if (active && active.strength !== 1) notes.push(`strength ${active.strength}`);
    if (active && active.loaded === false) notes.push("unload and load the model to apply");
    if (notes.length) wrap.append(el("span", "secondary", notes.join(" · ")));
    return wrap;
  }

  async function switchLora(modelId, adapterId, btns) {
    for (const b of btns) b.disabled = true;
    try {
      const r = await fetch("/api/models/lora", {
        method: "POST",
        cache: "no-store",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: modelId, adapter: adapterId }),
      });
      let d = null;
      try { d = await r.json(); } catch {}
      if (!r.ok) throw new Error(d?.error || `The server returned ${r.status}.`);
      if (d && Array.isArray(d.models)) renderRuntime(d); else await loadRuntime();
    } catch (e) {
      const hint = $("runtimeHint");
      if (hint) hint.textContent = e.message || "Couldn't switch the LoRA";
      for (const b of btns) b.disabled = false;
    }
  }

  function renderRuntime(rt) {
    const leases = Array.isArray(rt.active_gpu_leases) ? rt.active_gpu_leases.length : (Number(rt.active_gpu_leases) || 0);
    const queued = Number(rt.queued_turns || 0);
    const mem = rt.memory || {};
    const stats = rt.stats || {};
    const parts = [`GPU leases: ${leases}`, `queued: ${queued}`];
    if (Number(mem.zram_gb) > 0) parts.push(`zram ${Number(mem.zram_gb).toFixed(1)} GB`);
    if (mem.swap_used_gb != null && (Number(mem.swap_total_gb) > 0 || Number(mem.swap_used_gb) > 0)) {
      parts.push(`swap ${Number(mem.swap_used_gb).toFixed(1)} GB`);
    }
    if (mem.pressure) parts.push(`pressure ${mem.pressure}`);
    parts.push(`swaps ${full(stats.swaps || 0)}`);
    parts.push(`yields ${full(stats.gpu_yields || 0)}`);
    $("runtimeHint").textContent = parts.join(" · ");

    table($("runtimeModels"), [
      {
        label: "Model",
        cell: (m) => {
          const id = m.id || m.model_id || "";
          const name = m.name || id || "—";
          const wrap = el("span", "cell-text");
          wrap.append(el("span", "primary", name));
          const sub = [id && id !== name ? id : "", id && id === rt.default ? "default" : "", m.pinned ? "pinned" : "", m.remote ? "goes outside" : "", m.last_error || ""].filter(Boolean).join(" · ");
          if (sub) wrap.append(el("span", "secondary", sub));
          return wrap;
        },
      },
      { label: "Engine", cell: (m) => m.engine || "—" },
      { label: "State", cell: (m) => runtimeStateTag((m.state || "unloaded").toLowerCase()) },
      { label: "Unfiltered LoRA", cell: runtimeLoraCell },
      { label: "Active turns", num: true, cell: (m) => full(m.active_turns || 0) },
      { label: "Est. memory", num: true, cell: formatModelMem },
      {
        label: "Actions",
        cell: (m) => {
          const id = m.id || m.model_id || "";
          const st = (m.state || "unloaded").toLowerCase();
          const row = el("div", "btn-row");
          const loadBtn = el("button", "btn small", "Load");
          const sleepBtn = el("button", "btn small", "Sleep");
          const unloadBtn = el("button", "btn small", "Unload");
          const defaultBtn = el("button", "btn small", "Make default");
          for (const b of [loadBtn, sleepBtn, unloadBtn, defaultBtn]) b.type = "button";
          defaultBtn.disabled = !id || id === rt.default;
          loadBtn.disabled = !id || st === "loaded" || st === "loading";
          sleepBtn.disabled = !id || st === "sleeping" || st === "unloaded" || st === "unloading";
          unloadBtn.disabled = !id || st === "unloaded" || st === "unloading";
          // a provider's model has nothing to load, sleep or unload on this computer
          if (m.remote) loadBtn.disabled = sleepBtn.disabled = unloadBtn.disabled = true;
          const btns = [loadBtn, sleepBtn, unloadBtn, defaultBtn];
          loadBtn.addEventListener("click", () => runtimeAction("load", id, btns));
          sleepBtn.addEventListener("click", () => runtimeAction("sleep", id, btns));
          unloadBtn.addEventListener("click", () => runtimeAction("unload", id, btns));
          defaultBtn.addEventListener("click", () => runtimeAction("default", id, btns));
          row.append(loadBtn, sleepBtn, unloadBtn, defaultBtn);
          return row;
        },
      },
    ], rt.models);
  }

  async function loadRuntime() {
    const panel = $("runtimePanel");
    if (!panel) return;
    try {
      const r = await fetch("/api/runtime/status", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) { panel.hidden = true; paintModelStatus(null, r.status); return; }
      const rt = await r.json();
      if (!rt || !Array.isArray(rt.models)) { panel.hidden = true; paintModelStatus(null, 0); return; }
      panel.hidden = false;
      renderRuntime(rt);
      paintModelStatus(rt);
    } catch {
      panel.hidden = true;
      paintModelStatus(null, 0);
    }
  }

  // ------------------------------------------------------------ providers
  // Admin > System > Providers: connect an API key (OpenAI, Anthropic, ...), choose which of its models to offer
  // and who may use them. Routes: GET/POST /api/admin/providers, GET /api/admin/providers/<id>/models,
  // POST/DELETE /api/admin/providers/<id>. Keys never come back from the server; only a hint ("…abcd").
  const PROV_HINT = "Use models from OpenAI, Anthropic and others with an API key";
  const prov = { list: [], presets: [] };

  function provHint(text, error) {
    const h = $("providersHint");
    if (!h) return;
    h.textContent = text || PROV_HINT;
    h.classList.toggle("bad", !!error);
  }

  function provForm() { return $("providerForm"); }
  /** Show `node` as the one open form; it springs in the first time and swaps at once after that. */
  function provShow(node) {
    const box = provForm();
    const wasHidden = box.hidden;
    box.replaceChildren(node);
    box.hidden = false;
    $("providerAdd").disabled = true;
    if (wasHidden) Anim.enter(box, "item");
    const first = node.querySelector("input:not([type=checkbox]), select");
    if (first && !matchMedia("(pointer: coarse)").matches) first.focus({ preventScroll: true });
  }
  function provClose() {
    const box = provForm();
    $("providerAdd").disabled = false;
    if (box.hidden) return;
    Anim.leave(box, "item", { then: () => { box.hidden = true; box.replaceChildren(); } });
  }

  function provField(label, control, hint) {
    const f = el("label", "field");
    f.append(el("span", "field-label", label), control);
    if (hint) f.append(el("span", "field-hint", hint));
    return f;
  }
  function provInput(type, placeholder) {
    const i = el("input", "input");
    i.type = type; i.placeholder = placeholder || "";
    i.autocomplete = type === "password" ? "new-password" : "off";
    i.autocapitalize = "off"; i.spellcheck = false;
    if (type === "url") i.inputMode = "url";
    return i;
  }

  function provConnect() {
    const presets = prov.presets;
    const form = el("form", "prov-body");
    form.noValidate = true;
    form.append(el("h3", "prov-title", "Connect provider"));

    const pick = el("select", "input");
    for (const p of presets) { const o = el("option", null, p.label); o.value = p.id; pick.append(o); }
    const name = provInput("text", "Groq"); name.maxLength = 60;
    const url = provInput("url", "https://api.example.com/v1");
    const key = provInput("password", "Paste the API key");
    const keyHelp = el("span", "field-hint");
    const link = el("a", null, "Get a key"); link.target = "_blank"; link.rel = "noopener noreferrer";
    const warn = el("p", "prov-warn");
    const err = el("p", "prov-err"); err.hidden = true; err.setAttribute("role", "alert");

    const nameF = provField("Name", name), urlF = provField("Base URL", url, "An OpenAI-compatible address, usually ending in /v1");
    const keyF = el("label", "field");
    keyF.append(el("span", "field-label", "API key"), key, keyHelp);
    const paint = () => {
      const p = presets.find((x) => x.id === pick.value) || presets[0] || {};
      const custom = !!p.custom;
      nameF.hidden = urlF.hidden = !custom;
      const who = custom ? (name.value.trim() || "the provider") : p.label;
      warn.textContent = `Chats with these models are sent to ${who} and billed to this key. The key stays on this computer and is never shown again.`;
      keyHelp.replaceChildren();
      if (p.key_url) { link.href = p.key_url; keyHelp.append(link); } else keyHelp.append("Create one in the provider's dashboard");
    };
    pick.addEventListener("change", paint);
    name.addEventListener("input", paint);

    const cancel = el("button", "btn-quiet", "Cancel"); cancel.type = "button";
    const go = el("button", "btn-primary", "Connect"); go.type = "submit";
    const acts = el("div", "btn-row"); acts.append(cancel, go);
    form.append(provField("Provider", pick), nameF, urlF, keyF, warn, err, acts);
    paint();

    cancel.addEventListener("click", provClose);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const p = presets.find((x) => x.id === pick.value) || {};
      const k = key.value.trim();
      err.hidden = true;
      const fail = (m) => { err.textContent = m; err.hidden = false; };
      if (!k) return fail("Paste the API key first.");
      const body = { preset: p.id, key: k };
      if (p.custom) {
        body.label = name.value.trim(); body.base_url = url.value.trim();
        if (!body.label) return fail("Enter a name for this provider.");
        if (!body.base_url) return fail("Enter the provider's base URL.");
      }
      go.disabled = cancel.disabled = true;
      go.textContent = "Checking key";
      try {
        const d = await adminReq("POST", "providers", body);
        const pr = d.provider && typeof d.provider === "object" ? d.provider : { id: d.provider };
        key.value = "";
        await provLoad();
        const row = prov.list.find((x) => x.id === pr.id) || pr;
        provModels(row, d.available || [], row.models || pr.models || [], d.names);
        loadRuntime();
      } catch (x) {
        fail(x.message || "Couldn't connect.");
        go.disabled = cancel.disabled = false;
        go.textContent = "Connect";
      }
    });
    provShow(form);
  }

  /** The model checklist and the access choice, for a provider that is connected. */
  function provModels(p, available, enabled, names = {}) {
    const form = el("form", "prov-body");
    form.noValidate = true;
    form.append(el("h3", "prov-title", `Models from ${p.label || p.id}`));
    // models offered earlier that the provider no longer lists stay visible, so they can be switched off
    const ids = [...new Set([...available, ...enabled])];
    const on = new Set(enabled);
    const rows = ids.map((id) => {
      const lab = el("label", "prov-model");
      const cb = el("input"); cb.type = "checkbox"; cb.checked = on.has(id);
      cb.addEventListener("change", () => { cb.checked ? on.add(id) : on.delete(id); count(); });
      // the readable name (server-made: "Claude Opus 5.5"), with the id the provider uses under it
      const name = (names && names[id]) || id;
      const txt = el("span", "prov-model-text");
      txt.append(el("span", "prov-model-name", name));
      if (name !== id) txt.append(el("span", "prov-model-id", id));
      lab.append(cb, txt);
      return { id, lab, name };
    });
    const find = el("input", "input"); find.type = "search"; find.placeholder = "Filter models";
    find.autocomplete = "off"; find.spellcheck = false; find.setAttribute("aria-label", "Filter models");
    const tally = el("span", "prov-count");
    const all = el("button", "btn-quiet small", "Select shown"); all.type = "button";
    const none = el("button", "btn-quiet small", "Clear shown"); none.type = "button";
    const tools = el("div", "prov-tools"); tools.append(find, all, none);
    const list = el("div", "prov-list"); list.setAttribute("role", "group"); list.setAttribute("aria-label", "Models");
    list.append(...rows.map((r) => r.lab));
    const none0 = el("p", "empty", ids.length ? "No models match." : "This provider listed no models."); none0.hidden = true;
    list.append(none0);
    const shown = () => rows.filter((r) => !r.lab.hidden);
    function count() { tally.textContent = `${on.size} of ${ids.length} selected`; }
    find.addEventListener("input", () => {
      const q = find.value.trim().toLowerCase();
      for (const r of rows) r.lab.hidden = !!q && !r.id.toLowerCase().includes(q) && !r.name.toLowerCase().includes(q);
      none0.hidden = rows.length > 0 && shown().length > 0;
    });
    const setShown = (v) => { for (const r of shown()) { r.lab.firstChild.checked = v; v ? on.add(r.id) : on.delete(r.id); } count(); };
    all.addEventListener("click", () => setShown(true));
    none.addEventListener("click", () => setShown(false));
    none0.hidden = rows.length > 0;
    count();
    const pickRow = el("div", "prov-pick"); pickRow.append(tally);
    form.append(tools, list, pickRow);

    // access
    let access = p.access === "everyone" ? "everyone" : "admins";
    const accSeg = el("div", "segmented"); accSeg.setAttribute("role", "radiogroup"); accSeg.setAttribute("aria-label", "Who can use these models");
    const accHint = el("span", "field-hint");
    const ACC = { admins: ["Admins only", "Only admins can choose these models."],
      everyone: ["Everyone", "Every account that can use Chat can choose these models. Their use is billed to this key."] };
    const accBtns = Object.entries(ACC).map(([v, [label]]) => {
      const b = el("button", null, label); b.type = "button"; b.setAttribute("role", "radio"); b.dataset.v = v;
      b.addEventListener("click", () => { access = v; paintAcc(); });
      return b;
    });
    const paintAcc = () => {
      for (const b of accBtns) { const o = b.dataset.v === access; b.setAttribute("aria-checked", String(o)); b.tabIndex = o ? 0 : -1; }
      accHint.textContent = ACC[access][1];
    };
    accSeg.append(...accBtns); paintAcc();
    const accF = el("div", "field"); accF.append(el("span", "field-label", "Who can use them"), accSeg, accHint);
    const warn = el("p", "prov-warn", `Chats with these models are sent to ${p.label || p.id} and billed to this key.`);
    const err = el("p", "prov-err"); err.hidden = true; err.setAttribute("role", "alert");
    const cancel = el("button", "btn-quiet", "Cancel"); cancel.type = "button";
    const save = el("button", "btn-primary", "Save"); save.type = "submit";
    const acts = el("div", "btn-row"); acts.append(cancel, save);
    form.append(accF, warn, err, acts);

    cancel.addEventListener("click", provClose);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      err.hidden = true; save.disabled = cancel.disabled = true;
      try {
        await adminReq("POST", `providers/${encodeURIComponent(p.id)}`, { models: ids.filter((id) => on.has(id)), access });
        provClose();
        await provLoad();
        loadRuntime();
      } catch (x) {
        err.textContent = x.message || "Couldn't save."; err.hidden = false;
        save.disabled = cancel.disabled = false;
      }
    });
    provShow(form);
  }

  async function provPickModels(p, btn) {
    btn.disabled = true;
    provHint("");
    try {
      const d = await adminReq("GET", `providers/${encodeURIComponent(p.id)}/models`);
      provModels(p, d.available || [], d.models || p.models || [], d.names);
    } catch (x) {
      provHint(x.message || "Couldn't list this provider's models", true);
    } finally { btn.disabled = false; }
  }

  async function provRemove(p, btn) {
    const ok = await Dialog.confirm(
      `${p.label || p.id} and its key are removed from this computer. Its models disappear from Chat, Code and the API, and chats that used them switch to the default model.`,
      { title: `Remove ${p.label || p.id}`, ok: "Remove", danger: true });
    if (!ok) return;
    btn.disabled = true;
    provHint("");
    try {
      await adminReq("DELETE", `providers/${encodeURIComponent(p.id)}`);
      provClose();
      await provLoad();
      loadRuntime();
    } catch (x) {
      provHint(x.message || "Couldn't remove the provider", true);
      btn.disabled = false;
    }
  }

  function provRender() {
    const target = $("providersList");
    if (!prov.list.length) {
      empty(target, "No providers connected. Add an API key from OpenAI, Anthropic, Google Gemini, OpenRouter or any OpenAI-compatible service to use its models in Chat and Code. Chats with those models are sent to the provider.");
      return;
    }
    table(target, [
      { label: "Provider", cell: (p) => {
        const w = el("span", "cell-text");
        w.append(el("span", "primary", p.label || p.id));
        if (p.base_url) w.append(el("span", "secondary", p.base_url));
        return w;
      } },
      { label: "Key", cell: (p) => (p.key_hint ? el("span", "prov-key", p.key_hint) : "—") },
      { label: "Models", num: true, cell: (p) => full((p.models || []).length) },
      { label: "Access", cell: (p) => (p.access === "everyone" ? "Everyone" : "Admins") },
      { label: "Actions", cell: (p) => {
        const row = el("div", "btn-row");
        const m = el("button", "btn small", "Models"); m.type = "button"; m.setAttribute("aria-label", `Models for ${p.label || p.id}`);
        const r = el("button", "btn small", "Remove"); r.type = "button"; r.setAttribute("aria-label", `Remove ${p.label || p.id}`);
        m.addEventListener("click", () => provPickModels(p, m));
        r.addEventListener("click", () => provRemove(p, r));
        row.append(m, r);
        return row;
      } },
    ], prov.list);
  }

  async function provLoad() {
    const panel = $("providersPanel");
    if (!panel) return;
    try {
      const d = await adminReq("GET", "providers");
      prov.list = Array.isArray(d.providers) ? d.providers : [];
      prov.presets = Array.isArray(d.presets) ? d.presets : [];
      panel.hidden = false;
      provHint("");
      provRender();
    } catch (x) {
      // an older server has no provider routes: leave the panel out rather than show an error on every visit
      if (panel.hidden) return;
      provHint(x.message || "Couldn't load providers", true);
    }
  }
  $("providerAdd")?.addEventListener("click", () => {
    if (!prov.presets.length) { provHint("Couldn't load the provider list. Reload the page and try again.", true); return; }
    provHint("");
    provConnect();
  });

  /** The title bar's model: which one is loaded, and a dot for its state, on every tab. */
  const MODEL_STATE_WORD = { loading: "loading", unloading: "unloading", sleeping: "sleeping", loaded: "loaded" };
  function paintModelStatus(rt, httpStatus) {
    const a = $("modelStatus");
    if (!a) return;
    const paint = (cls, name, label) => {
      a.hidden = false;
      a.className = `model-status ${cls}`;
      a.querySelector(".model-status-name").textContent = name;
      a.setAttribute("aria-label", `${label}. Open the model list`);
    };
    if (!rt) {
      // 404/403/503: no broker here, or no admin view of it: nothing to show. Other failures: say so.
      if (httpStatus === 404 || httpStatus === 403 || httpStatus === 503) { a.hidden = true; return; }
      return paint("unknown", "Model status unavailable", "Model status unavailable");
    }
    const models = rt.models || [];
    // without a Model Broker the list is only the configuration: there is no live state to show
    if (!models.length || models.every((m) => (m.state || "configured") === "configured")) { a.hidden = true; return; }
    const nameOf = (m) => m.name || m.model_id || m.id || "Model";
    const rank = { loading: 0, unloading: 1, loaded: 2, sleeping: 3 };
    const live = models.filter((m) => m.state in rank).sort((x, y) => rank[x.state] - rank[y.state]);
    if (live.length) {
      const m = live[0];
      const name = nameOf(m) + (live.length > 1 ? ` +${live.length - 1}` : "");
      const busy = m.state === "loaded" && live.some((x) => Number(x.active_turns) > 0);
      return paint(m.state === "loaded" ? "ok" : "wait", name,
        `${live.map(nameOf).join(", ")}: ${busy ? "answering" : MODEL_STATE_WORD[m.state]}`);
    }
    const failed = models.find((m) => m.last_error && (m.state || "unloaded") === "unloaded");
    if (failed) return paint("error", nameOf(failed), `${nameOf(failed)}: load failed. ${failed.last_error}`);
    paint("idle", "No model loaded", "No model loaded");
  }
  async function pollModelStatus() {
    if (document.visibilityState !== "visible" || state.tab === "system") return;   // System's refresh paints it
    try {
      const r = await fetch("/api/runtime/status", { cache: "no-store", credentials: "same-origin" });
      paintModelStatus(r.ok ? await r.json() : null, r.status);
    } catch {
      paintModelStatus(null, 0);
    }
  }
  $("modelStatus")?.addEventListener("click", (e) => {
    e.preventDefault();
    const go = () => $("runtimePanel")?.scrollIntoView({ block: "start", behavior: "smooth" });
    if (state.tab === "system") go(); else { location.hash = "system"; setTimeout(go, 400); }
  });

  async function loadSystem() {
    const runtimePromise = loadRuntime();
    provLoad();
    const d = await get("system", { window: state.window });
    const c = d.current || {}, mem = c.memory || {}, host = d.host || {};
    const F = Object.fromEntries(d.fields.map((f, i) => [f, i]));
    const rows = d.history;
    state.host = host.name || "";
    if (state.tab === "system") $("headScope").textContent = state.host;
    const recent = rows.filter((r) => r[0] >= d.now - 300);
    const col = (k) => recent.map((r) => r[F[k]]);
    const gpu = (c.gpus || [])[0];
    const gpuMem = gpu ? (gpu.mem_total ? `${memText(gpu.mem_used)} of ${memText(gpu.mem_total)} memory`
      : gpu.mem_alloc != null ? `${memText(gpu.mem_alloc)} memory allocated` : gpu.name) : "";
    const busiest = (d.disks || []).slice().sort((a, b) => b.used / b.total - a.used / a.total)[0];
    const withSpark = (t, values, max) => { const sp = spark(values, max); if (sp) t.append(sp); return t; };
    const tiles = [
      withSpark(tile("CPU", pctText(c.cpu), host.load ? `load ${host.load.map((v) => v.toFixed(1)).join(" · ")}` : `${host.cores} cores`), col("cpu"), 100),
      gpu ? withSpark(tile("GPU", pctText(gpu.util), gpuMem), col("gpu"), 100) : tile("GPU", "—", "No GPU reading on this computer"),
      withSpark(tile("Memory", mem.total ? pctText((mem.used / mem.total) * 100) : "—", mem.total ? `${memText(mem.used)} of ${memText(mem.total)} used` : ""), col("mem"), mem.total),
      withSpark(tile("Download", rateText(c.rx), "received, all interfaces"), col("rx")),
      withSpark(tile("Upload", rateText(c.tx), "sent, all interfaces"), col("tx")),
      busiest ? tile("Disk free", sizeText(busiest.free, 0), `${busiest.label}: ${Math.round((busiest.used / busiest.total) * 100)}% full`) : tile("Disk free", "—", ""),
    ];
    $("sysTiles").replaceChildren(...tiles);
    if (busiest && busiest.used / busiest.total > 0.9) tiles[5].classList.add("warn");

    lines($("cpuChart"), { rows, window: d.window, now: d.now, unit: "CPU and GPU use", max: 100, fmt: pctText,
      series: [{ i: F.cpu, label: "CPU", color: "var(--series-1)" }, ...(gpu ? [{ i: F.gpu, label: "GPU", color: "var(--series-3)" }] : [])] });

    // memory: what the LLM, image models and Shiel's own backend hold, then everything else
    const KINDS = [
      { key: "llm", field: "mem_llm", label: "LLM", color: "var(--series-1)" },
      { key: "img", field: "mem_img", label: "Image models", color: "var(--series-2)" },
      { key: "svc", field: "mem_svc", label: "Backend", color: "var(--series-5)" },
    ];
    const parts = mem.parts || null;
    const kindSeries = parts ? KINDS.filter((k) => F[k.field] != null).map((k) => ({ i: F[k.field], label: k.label, color: k.color })) : [];
    lines($("memChart"), { rows, window: d.window, now: d.now, unit: "Memory used", max: mem.total || null, area: !kindSeries.length,
      fmt: memText, axisFmt: (v) => (mem.total ? `${Math.round(v / GiB)} GB` : memText(v)),
      series: [{ i: F.mem, label: "Used", color: kindSeries.length ? "var(--c-one)" : "var(--series-1)" }, ...kindSeries] });
    $("memHint").textContent = mem.total ? `${memText(mem.total)} total` : "";
    const mb = $("memBreak"); mb.replaceChildren();
    const extraRows = () => [
      ...(mem.wired != null ? [{ label: "Wired", value: memText(mem.wired), color: "transparent" }] : []),
      ...(mem.compressed != null ? [{ label: "Compressed", value: memText(mem.compressed), color: "transparent" }] : []),
      ...(mem.swap_total ? [{ label: "Swap", value: `${memText(mem.swap_used)} of ${memText(mem.swap_total)}`, color: "transparent" }] : []),
    ];
    if (mem.total && parts) {
      // Resident sizes count mapped model weights, which the system may also list as cached files: take
      // them out of the cached share so the bar still adds up to the computer's memory.
      const free = Math.max(0, mem.total - mem.used - (mem.cached || 0));
      const sized = KINDS.map((k) => ({ ...k, v: Number(parts[k.key]?.bytes) || 0, n: Number(parts[k.key]?.count) || 0 }));
      const known = sized.reduce((a, k) => a + k.v, 0);
      const held = Math.min(mem.total - free, Math.max(mem.used, known));
      const other = Math.max(0, held - known);
      const cached = Math.max(0, mem.total - held - free);
      const procs = (n) => `${full(n)} ${n === 1 ? "process" : "processes"}`;
      const segs = [
        ...sized.map((k) => ({ v: k.v, color: k.color, label: k.label, text: `${memText(k.v)} · ${procs(k.n)}` })),
        { v: other, color: "var(--series-3)", label: "Other processes", text: memText(other) },
        { v: cached, color: "var(--series-4)", label: "Cached files", text: memText(cached) },
      ];
      mb.append(meter(mem.total, segs), legendRows([
        ...segs.map((p) => ({ label: p.label, value: memText(p.v), color: p.color })),
        { label: "Free", value: memText(free), color: "var(--c-fill)" },
        ...extraRows(),
      ]));
    } else if (mem.total) {
      const cached = Math.min(mem.cached || 0, Math.max(0, mem.total - mem.used));
      const free = Math.max(0, mem.total - mem.used - cached);
      mb.append(meter(mem.total, [
        { v: mem.used, color: "var(--series-1)", label: "Used", text: memText(mem.used) },
        { v: cached, color: "var(--series-4)", label: "Cached files", text: memText(cached) },
      ]), legendRows([
        { label: "Used", value: memText(mem.used), color: "var(--series-1)" },
        { label: "Cached files", value: memText(cached), color: "var(--series-4)" },
        { label: "Free", value: memText(free), color: "var(--c-fill)" },
        ...extraRows(),
      ]));
    }

    // network
    const rateAxis = (v) => (v ? sizeText(v, 0) + "/s" : "0");
    lines($("netChart"), { rows, window: d.window, now: d.now, unit: "Network traffic", fmt: rateText, axisFmt: rateAxis,
      series: [{ i: F.rx, label: "Download", color: "var(--series-1)" }, { i: F.tx, label: "Upload", color: "var(--series-3)" }] });
    $("netHint").textContent = `↓ ${rateText(c.rx)} · ↑ ${rateText(c.tx)}`;
    const ifs = $("netIfs"); ifs.replaceChildren();
    for (const i of (c.interfaces || []).filter((i) => i.rx_total || i.tx_total).slice(0, 4)) {
      const li = el("li");
      const main = el("span", "main"); main.append(el("span", null, i.name), el("span", "small-muted", ` · ${sizeText(i.rx_total)} in, ${sizeText(i.tx_total)} out since start-up`));
      li.append(main, el("span", "side", `↓ ${rateText(i.rx)}  ↑ ${rateText(i.tx)}`));
      ifs.append(li);
    }

    // disks
    const dk = $("disks"); dk.replaceChildren();
    const ROLE = { data: "app data", images: "image models" };
    const ul = el("ul", "bars disk-list");
    for (const x of d.disks || []) {
      const frac = x.used / x.total;
      const li = el("li");
      const k = el("span", "k"); k.append(el("span", "k-text", x.label));
      for (const r of x.holds || []) k.append(el("span", "tag", ROLE[r] || r));
      const v = el("span", "v", `${sizeText(x.free, 0)} free`);
      const bar = meter(x.total, [{ v: x.used, color: frac > 0.9 ? "var(--series-error)" : "var(--c-one)", label: x.label, text: `${sizeText(x.used)} used` }], "track");
      li.append(k, v, bar, el("span", "sub", `${sizeText(x.used)} used of ${sizeText(x.total)} · ${Math.round(frac * 100)}% full · ${x.mount}`));
      ul.append(li);
    }
    if (ul.children.length) dk.append(ul); else empty(dk, "No disks to show.");
    lines($("ioChart"), { rows, window: d.window, now: d.now, unit: "Disk reads and writes", fmt: rateText, axisFmt: rateAxis,
      series: [{ i: F.read, label: `Read ${rateText(c.read)}`, color: "var(--series-1)" }, { i: F.write, label: `Written ${rateText(c.write)}`, color: "var(--series-3)" }] });

    // facts
    const facts = [
      ["Name", host.name], ["System", host.os],
      ["Processor", [host.cpu, host.cores ? `${host.cores} cores` : ""].filter(Boolean).join(" · ")],
      ...(c.gpus || []).map((g) => ["Graphics", [g.name, g.cores ? `${g.cores} cores` : ""].filter(Boolean).join(" · ")]),
      ["Memory", mem.total ? memText(mem.total) : "—"],
      ["Up for", host.boot ? duration(d.now - host.boot) : "—"],
      ["Load average", host.load ? `${host.load.map((v) => v.toFixed(2)).join(" · ")} (1, 5, 15 min)` : "—"],
    ];
    const dl = $("hostFacts"); dl.replaceChildren();
    for (const [k, v] of facts) dl.append(el("dt", null, k), el("dd", null, v || "—"));
    const memNote = $("memNote");
    if (memNote) {
      memNote.textContent = /^macOS\b/i.test(host.os || "")
        ? "Memory “used” counts apps, wired, and compressed memory, the way Activity Monitor does; files the system keeps cached (model weights read from disk among them) are shown apart."
        : "Memory “used” is MemTotal minus MemAvailable (what apps and the kernel hold); files the system keeps cached (model weights read from disk among them) are shown apart.";
      if (mem.parts) memNote.textContent += " LLM, Image models and Backend are the resident size of those processes, model weights they have read included; Backend is the web UI, API proxy, Code agents and web search.";
    }
    await runtimePromise;
  }

  const LOADERS = { overview: loadOverview, usage: loadUsage, people: loadPeople, users: loadUsers, sessions: loadSessions, activity: loadActivity, telemetry: loadTelemetry, system: loadSystem };

  // ------------------------------------------------------------ state & controls
  function addAccounts(list) {
    let added = false;
    for (const a of list) if (a && !state.accounts.has(a)) { state.accounts.add(a); added = true; }
    if (!added) return;
    const sel = $("account"), cur = sel.value;
    sel.replaceChildren(el("option", null, "All accounts")); sel.options[0].value = "";
    for (const a of [...state.accounts].sort()) { const o = el("option", null, a); o.value = a; sel.append(o); }
    sel.value = cur;
  }
  function setOwner(o) { state.owner = o || ""; addAccounts([o]); $("account").value = state.owner; paintHead(); }
  function go(tab) { if (location.hash !== `#${tab}`) location.hash = tab; else show(); }

  /** The head tile: "Tokens  last 30 days" — what this tab shows, and over which span. */
  function paintHead() {
    const tab = state.tab;
    const ranged = tab === "overview" || tab === "usage" || tab === "people" || tab === "telemetry";
    let scope = "";
    if (ranged) scope = `last ${tab === "telemetry" && state.days > 30 ? "30 days" : rangeName()}`;
    if ((tab === "usage" || tab === "sessions" || tab === "activity") && state.owner) scope = scope ? `${state.owner}, ${scope}` : state.owner;
    else if (tab === "sessions" || tab === "activity") scope = "all accounts";
    if (tab === "system") scope = state.host || "";
    $("headTitle").firstChild.textContent = `${TAB_NAMES[tab]} `;
    $("headScope").textContent = scope;
    document.title = `${TAB_NAMES[tab]} · Admin · Shiel`;
  }

  let busy = false, queued = null;   // queued: "quiet" or "loud" (a loud refresh dims while it waits)
  /** quiet: a background refresh (the 15 s timer); it never dims what is on screen. */
  async function refresh(quiet = false) {
    if (busy) { queued = queued === "loud" || !quiet ? "loud" : "quiet"; return; }
    busy = true;
    const tab = state.tab;
    const main = $("main");
    const panel = document.querySelector(`.tab[data-panel="${tab}"]`);
    paintHead();
    if (!loaded.has(tab)) { panel.dataset.state = "loading"; skeleton(panel); }
    if (!quiet) main.classList.add("loading");
    try {
      await LOADERS[tab]();
      loaded.add(tab);
      delete panel.dataset.state;
      setBanner(false);
      $("updated").textContent = `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}`;
    } catch (e) {
      const first = !loaded.has(tab);
      if (first) panel.dataset.state = "error";
      $("loadErrorText").textContent = first
        ? `Couldn't load ${TAB_NAMES[tab]}. ${e.message}`
        : `Couldn't refresh ${TAB_NAMES[tab]}. ${e.message} The figures below are from the last update.`;
      setBanner(true);
    } finally {
      main.classList.remove("loading");
      busy = false;
      if (queued) { const q = queued; queued = null; refresh(q === "quiet"); }
    }
  }
  // The error banner enters when it appears and leaves when it clears; a refresh that fails again while it is
  // up (every 15 s) only changes its text.
  function setBanner(on) {
    const b = $("loadError");
    if (on) { if (b.hidden || b.inert) { b.hidden = false; Anim.enter(b, "item"); } }
    else if (!b.hidden && !b.inert) Anim.leave(b, "item", { then: () => { b.hidden = true; } });
  }

  let shownTab = null;   // the tab on screen; a switch from it slides the new panel in (nothing on the first paint)
  function show() {
    const tab = (location.hash || "#overview").slice(1);
    const was = shownTab;
    state.tab = LOADERS[tab] ? tab : "overview";
    shownTab = state.tab;
    document.body.dataset.tab = state.tab;
    for (const a of document.querySelectorAll("#tabs a")) {
      if (a.dataset.tab === state.tab) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
    }
    document.querySelector("#tabs a[aria-current]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    tabsEdge();
    for (const p of document.querySelectorAll(".tab")) p.hidden = p.dataset.panel !== state.tab;
    if (was && was !== state.tab) {
      const order = [...document.querySelectorAll("#tabs a")].map((a) => a.dataset.tab);
      const next = document.querySelector(`.tab[data-panel="${state.tab}"]`);
      Anim.enter(next, "slideX", { dir: order.indexOf(state.tab) > order.indexOf(was) ? "right" : "left" });
    }
    $("account").parentElement.hidden = state.tab === "overview" || state.tab === "people" || state.tab === "users" || state.tab === "telemetry" || state.tab === "system";
    Anim.cancel($("loadError")); $("loadError").hidden = true;
    state.feedBefore = null;
    refresh();
  }
  function seg(groupId, attr, cur, onPick) {
    const g = $(groupId);
    const paint = (v) => g.querySelectorAll("button").forEach((b) => {
      const on = b.dataset[attr] === String(v);
      b.setAttribute("aria-checked", String(on)); b.tabIndex = on ? 0 : -1;
    });
    paint(cur);
    const pick = (b) => { paint(b.dataset[attr]); onPick(b.dataset[attr]); };
    g.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      pick(b);
    });
    // radio group keys: arrows move the choice
    g.addEventListener("keydown", (e) => {
      const bs = [...g.querySelectorAll("button")];
      const i = bs.indexOf(document.activeElement);
      if (i < 0) return;
      const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const b = bs[(i + d + bs.length) % bs.length];
      b.focus(); pick(b);
    });
  }

  seg("range", "days", state.days, (v) => { state.days = Number(v); refresh(); });
  seg("sysWindow", "w", state.window, (v) => { state.window = Number(v); refresh(); });
  seg("measure", "m", state.measure, (v) => { state.measure = v; refresh(); });
  $("account").addEventListener("change", (e) => { state.owner = e.target.value; state.feedBefore = null; refresh(); });
  $("userSearch").addEventListener("input", (e) => { state.userSearch = e.target.value; if (rerenderUserTable) rerenderUserTable(); });
  $("kind").addEventListener("change", (e) => { state.kind = e.target.value; state.feedBefore = null; refresh(); });
  $("onlyOnline").addEventListener("change", (e) => { state.onlyOnline = e.target.checked; refresh(); });
  $("live").addEventListener("change", (e) => { state.live = e.target.checked; if (state.live) refresh(true); });
  $("retry").addEventListener("click", () => refresh());
  $("moreFeed").addEventListener("click", () => loadActivity(true).catch((e) => {
    $("loadErrorText").textContent = `Couldn't load older activity. ${e.message}`; setBanner(true);
  }));
  exportLink($("exportUsage"), "usage"); exportLink($("exportSessions"), "sessions");
  exportLink($("exportActivity"), "activity"); exportLink($("exportRequests"), "requests");
  // the tab row fades at its right edge while there is more to scroll to (.scroll-x in shiel.css)
  const tabsEl = $("tabs");
  function tabsEdge() {
    tabsEl.classList.toggle("scrolled", tabsEl.scrollLeft > 2);
    tabsEl.classList.toggle("at-end", tabsEl.scrollLeft + tabsEl.clientWidth >= tabsEl.scrollWidth - 2);
  }
  tabsEl.addEventListener("scroll", tabsEdge, { passive: true });
  window.addEventListener("resize", tabsEdge);
  window.addEventListener("hashchange", show);
  let lastW = innerWidth;
  window.addEventListener("resize", () => { if (Math.abs(innerWidth - lastW) > 40) { lastW = innerWidth; refresh(true); } });
  let ticks = 0;
  setInterval(() => {
    // System refreshes every 5 s, the other tabs every 15 s
    ticks++;
    if (state.tab !== "system" && ticks % 3) return;
    // the activity log only refreshes at its newest page, and the Users tab holds unsaved forms
    if (state.live && document.visibilityState === "visible" && state.tab !== "users" && !(state.tab === "activity" && $("feed").children.length > 101)) refresh(true);
  }, 5000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.live) refresh(true);
    pollModelStatus();
  });
  // the title bar's model stays current on every tab, Live or paused
  pollModelStatus();
  setInterval(pollModelStatus, 5000);

  // reveal the Users tab when built-in auth or Cloudflare Access is enabled
  const configReady = fetch("/api/config", { cache: "no-store", credentials: "same-origin" })
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => {
      state.authMode = c?.auth_mode || "local";
      if (state.authMode === "builtin" || state.authMode === "cloudflare") { $("usersTab").hidden = false; tabsEdge(); }
      return c;
    })
    .catch(() => null);
  // theme: the account's Theme setting, like the app
  fetch("/api/settings", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((s) => {
    const t = s?.display?.theme;
    if (t === "light" || t === "dark") document.documentElement.dataset.theme = t;
  }).catch(() => {});
  show();
})();
