// Routines, reminders and the to-do list on the page (docs/superpowers/specs/2026-12-08-chat-routines-design.md).
// Exposes window.Routines, used by app.js (the confirm card and the to-do step in a reply, a routine chat's
// scheduled messages and header), settings.js (Settings → Routines), panel-chat.js (Up next) and learning.js
// (routine and reminder proposals waiting for OK).
//
// The page never works out a schedule: every change in the time picker asks POST /api/routines/preview for
// the description ("Weekdays at 7:30") and the next run times, and shows what comes back.
//
// Data: GET /api/routines {routines, reminders, earlier, tz, zone, zone_ok, devices, clock}, kept here and
// shared (Routines.load / Routines.on). Times from the server are epoch ms; a value under 1e12 is read as
// seconds, so either works.
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
  const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
  const MAX = { title: 60, routine: 2000, reminder: 200 };
  const req = (...a) => window.Api.req(...a);

  // ------------------------------------------------------------ zone, clock and times
  function zone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ""; } catch { return ""; } }
  // "12" or "24": the clock this browser's locale shows
  function clock() {
    try {
      const hc = new Intl.DateTimeFormat(undefined, { hour: "numeric" }).resolvedOptions().hourCycle;
      return hc === "h11" || hc === "h12" ? "12" : "24";
    } catch { return "24"; }
  }
  const toMs = (v) => (typeof v === "number" && Number.isFinite(v) ? (v < 1e12 ? v * 1000 : v) : null);
  function fmt(t, tz, extra) {
    const v = toMs(t);
    if (v == null) return "";
    const o = { ...extra, hour: clock() === "12" ? "numeric" : "2-digit", minute: "2-digit" };
    if (tz) o.timeZone = tz;
    try { return new Date(v).toLocaleString(undefined, o); }
    catch { delete o.timeZone; return new Date(v).toLocaleString(undefined, o); }   // a zone this browser doesn't know
  }
  // "Tue 9 Dec, 07:30"
  const when = (t, tz) => fmt(t, tz, { weekday: "short", day: "numeric", month: "short" });
  // "Tue 07:30" in the coming week, else with the date
  const soon = (t, tz) => {
    const v = toMs(t);
    return v != null && v > Date.now() - 864e5 && v < Date.now() + 6 * 864e5 ? fmt(v, tz, { weekday: "short" }) : when(v, tz);
  };
  // "07:30"
  const timeOf = (t, tz) => fmt(t, tz, {});
  // a schedule's "HH:MM" in the reader's clock ("07:30" or "7:30 AM"); no zone math, it's a wall time
  function wall(hhmm) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm || "");
    if (!m) return "";
    const d = new Date(2000, 0, 3, +m[1], +m[2]);
    return d.toLocaleTimeString(undefined, { hour: clock() === "12" ? "numeric" : "2-digit", minute: "2-digit" });
  }
  // today in a zone as YYYY-MM-DD (a starting value for the date field, not schedule math)
  function today(tz) {
    try { return new Intl.DateTimeFormat("en-CA", { timeZone: tz || undefined, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()); }
    catch { return new Date().toISOString().slice(0, 10); }
  }
  const dayName = (code, style = "short") => new Date(2024, 0, 1 + DAYS.indexOf(code)).toLocaleDateString(UI_LANG, { weekday: style });   // 1 Jan 2024 was a Monday

  // ------------------------------------------------------------ shared data
  let data = null, loading = null;
  const listeners = new Set();
  function emit() { for (const fn of [...listeners]) try { fn(data); } catch (e) { console.error(e); } }
  function load(force = false) {
    if (loading) return loading;
    if (data && !force) return Promise.resolve(data);
    loading = req("GET", `/api/routines?clock=${clock()}`).then((d) => { data = d || {}; emit(); return data; }).finally(() => { loading = null; });
    return loading;
  }
  const all = () => (data ? [...(data.routines || []), ...(data.reminders || [])] : []);
  const get = (id) => all().find((r) => r.id === id) || null;
  // a routine or reminder changed (PUT/POST answered with its document): keep the shared copy in step
  function put(doc) {
    if (!data || !doc?.id) return load(true).catch(() => {});
    const key = doc.kind === "reminder" ? "reminders" : "routines";
    const list = data[key] || (data[key] = []);
    const i = list.findIndex((r) => r.id === doc.id);
    if (i >= 0) list[i] = { ...list[i], ...doc }; else list.push(doc);
    emit();
    return Promise.resolve(data);
  }
  const preview = (schedule, tz, kind) => req("POST", "/api/routines/preview", { schedule, tz: tz || zone(), kind, clock: clock() });

  // ------------------------------------------------------------ small builders
  function button(cls, label, fn) {
    const b = el("button", cls, label); b.type = "button";
    if (fn) b.addEventListener("click", fn);
    return b;
  }
  function select(options, value) {
    const s = el("select", "input");
    for (const [v, t] of options) { const o = el("option", null, t); o.value = String(v); s.append(o); }
    s.value = String(value);
    return s;
  }
  let uid = 0;
  function field(label, control, cls) {
    const f = el("div", "field" + (cls ? " " + cls : ""));
    const id = control.id || (control.id = "rt-" + ++uid);
    const l = el("label", "field-label", label); l.htmlFor = id;
    f.append(l, control);
    return f;
  }
  // a segmented control of radios (as Settings builds them)
  function segmented(name, options, value, onChange, label) {
    const g = el("div", "segmented");
    g.setAttribute("role", "radiogroup");
    if (label) g.setAttribute("aria-label", label);
    const inputs = [];
    for (const [v, t] of options) {
      const lab = el("label");
      const r = el("input"); r.type = "radio"; r.name = name; r.value = v; r.checked = v === value;
      r.addEventListener("change", () => r.checked && onChange(v));
      lab.append(r, el("span", null, t));
      g.append(lab);
      inputs.push(r);
    }
    g.set = (v) => { for (const r of inputs) r.checked = r.value === v; };
    return g;
  }
  function switchRow(label, checked, onChange) {
    const row = el("label", "switch-row");
    const text = el("span", "switch-text");
    text.append(el("span", "field-label", label));
    const input = el("input"); input.type = "checkbox"; input.className = "switch"; input.checked = checked;
    input.setAttribute("role", "switch");
    input.addEventListener("change", () => onChange(input.checked));
    row.append(text, input);
    return row;
  }
  const grow = (ta) => { ta.style.height = "auto"; ta.style.height = ta.scrollHeight + 2 + "px"; };

  // ------------------------------------------------------------ the time picker
  // Builds a stored schedule from plain fields. Returns {node, build() -> {schedule} | {missing}, setKind}.
  function picker(sched, kind, tz, onChange) {
    const s0 = sched || {};
    const st = {
      repeat: ["once", "daily", "weekly", "monthly", "hourly"].includes(s0.repeat) ? s0.repeat : kind === "routine" ? "weekly" : "once",
      date: s0.date || today(tz),
      time: s0.time || "",
      days: Array.isArray(s0.days) && s0.days.length ? [...s0.days] : ["mon", "tue", "wed", "thu", "fri"],
      every: s0.repeat === "weekly" ? s0.every || 1 : 1,
      monthBy: s0.repeat === "monthly" && s0.weekday ? "weekday" : "day",
      day: s0.repeat === "monthly" && s0.day ? s0.day : 1,
      week: s0.repeat === "monthly" && s0.week ? s0.week : 1,
      weekday: s0.repeat === "monthly" && s0.weekday ? s0.weekday : "mon",
      hours: s0.repeat === "hourly" ? s0.every || 1 : 1,
      from: s0.repeat === "hourly" ? s0.from || "" : "",
      to: s0.repeat === "hourly" ? s0.to || "" : "",
    };
    const keep = { repeat: s0.repeat, ends: s0.ends, anchor: s0.anchor, every: s0.every };   // what the picker doesn't edit
    const box = el("div", "rt-picker");
    const changed = () => onChange();

    const repeat = select([["once", "Once"], ["daily", "Every day"], ["weekly", "Every week"], ["monthly", "Every month"], ["hourly", "Every few hours"]], st.repeat);
    repeat.addEventListener("change", () => { st.repeat = repeat.value; paint(); changed(); });
    const date = el("input", "input"); date.type = "date"; date.value = st.date;
    date.addEventListener("change", () => { st.date = date.value; changed(); });
    const time = el("input", "input"); time.type = "time"; time.value = st.time;
    time.addEventListener("change", () => { st.time = time.value; changed(); });

    // weekly: which days (toggle buttons), and every 1-4 weeks
    const days = el("div", "segmented rt-days");
    days.setAttribute("role", "group");
    for (const d of DAYS) {
      const b = button(null, dayName(d, "narrow"));
      b.setAttribute("aria-label", dayName(d, "long"));
      b.setAttribute("aria-pressed", String(st.days.includes(d)));
      b.addEventListener("click", () => {
        st.days = st.days.includes(d) ? st.days.filter((x) => x !== d) : DAYS.filter((x) => x === d || st.days.includes(x));
        b.setAttribute("aria-pressed", String(st.days.includes(d)));
        changed();
      });
      days.append(b);
    }
    const daysField = el("div", "field rt-days-field");
    const daysLabel = el("span", "field-label", "Days"); daysLabel.id = "rt-" + ++uid;
    days.setAttribute("aria-labelledby", daysLabel.id);
    daysField.append(daysLabel, days);
    const every = select([[1, "Every week"], [2, "Every 2 weeks"], [3, "Every 3 weeks"], [4, "Every 4 weeks"]], st.every);
    every.addEventListener("change", () => { st.every = +every.value; changed(); });

    // monthly: a day of the month, or the nth weekday
    const monthBy = segmented("rt-mb-" + ++uid, [["day", "Date"], ["weekday", "Weekday"]], st.monthBy, (v) => { st.monthBy = v; paint(); changed(); }, "Repeat by");
    const dayOpts = [...Array.from({ length: 31 }, (_, i) => [i + 1, String(i + 1)]), [-1, "Last day"]];
    const dom = select(dayOpts, st.day);
    dom.addEventListener("change", () => { st.day = +dom.value; changed(); });
    const week = select([[1, "First"], [2, "Second"], [3, "Third"], [4, "Fourth"], [-1, "Last"]], st.week);
    week.addEventListener("change", () => { st.week = +week.value; changed(); });
    const wd = select(DAYS.map((d) => [d, dayName(d, "long")]), st.weekday);
    wd.addEventListener("change", () => { st.weekday = wd.value; changed(); });

    // hourly (routines only): every 1-24 hours, optionally between two times
    const hours = select(Array.from({ length: 24 }, (_, i) => [i + 1, i ? `Every ${i + 1} hours` : "Every hour"]), st.hours);
    hours.addEventListener("change", () => { st.hours = +hours.value; changed(); });
    const from = el("input", "input"); from.type = "time"; from.value = st.from;
    from.addEventListener("change", () => { st.from = from.value; changed(); });
    const to = el("input", "input"); to.type = "time"; to.value = st.to;
    to.addEventListener("change", () => { st.to = to.value; changed(); });

    const f = {
      repeat: field("Repeat", repeat), date: field("Date", date), time: field("Time", time),
      days: daysField, every: field("How often", every),
      monthBy: (() => { const w = el("div", "field"); const l = el("span", "field-label", "Repeat by"); w.append(l, monthBy); return w; })(),
      dom: field("Day", dom), week: field("Which", week), wd: field("Weekday", wd),
      hours: field("How often", hours), from: field("From", from), to: field("Until", to),
    };
    const row1 = el("div", "rt-pick-row"), row2 = el("div", "rt-pick-row");
    row1.append(f.repeat, f.every, f.hours, f.date);
    row2.append(f.days, f.monthBy, f.dom, f.week, f.wd, f.from, f.to, f.time);
    box.append(row1, row2);

    function paint() {
      const r = st.repeat;
      f.date.hidden = r !== "once";
      f.days.hidden = f.every.hidden = r !== "weekly";
      f.monthBy.hidden = r !== "monthly";
      f.dom.hidden = r !== "monthly" || st.monthBy !== "day";
      f.week.hidden = f.wd.hidden = r !== "monthly" || st.monthBy !== "weekday";
      f.hours.hidden = f.from.hidden = f.to.hidden = r !== "hourly";
      f.time.hidden = r === "hourly";
      row2.hidden = ![...row2.children].some((c) => !c.hidden);
      // reminders don't repeat more often than daily: the option goes unless it's the one chosen
      repeat.querySelector('option[value="hourly"]').hidden = kind !== "routine" && r !== "hourly";
    }
    paint();

    function build() {
      const r = st.repeat;
      let s;
      if (r === "hourly") {
        if (!!st.from !== !!st.to) return { missing: "Choose both times, or neither" };
        s = { repeat: "hourly", every: st.hours, ...(st.from && st.to ? { from: st.from, to: st.to } : {}) };
      } else {
        if (!st.time) return { missing: "Choose a time" };
        if (r === "once") {
          if (!st.date) return { missing: "Choose a date" };
          s = { repeat: "once", date: st.date, time: st.time };
        } else if (r === "daily") s = { repeat: "daily", time: st.time };
        else if (r === "weekly") {
          if (!st.days.length) return { missing: "Choose at least one day" };
          s = { repeat: "weekly", days: [...st.days], time: st.time, every: st.every };
          // "every other week" counts from its anchor: kept while the gap is unchanged (code sets a new one)
          if (keep.repeat === "weekly" && keep.anchor && keep.every === st.every && st.every > 1) s.anchor = keep.anchor;
        } else s = st.monthBy === "weekday"
          ? { repeat: "monthly", weekday: st.weekday, week: st.week, time: st.time }
          : { repeat: "monthly", day: st.day, time: st.time };
      }
      if (r !== "once" && keep.ends && keep.repeat === r) s.ends = keep.ends;
      return { schedule: s };
    }
    return {
      node: box, build,
      setKind(k) { kind = k; paint(); },
      focus() { (st.repeat === "hourly" ? hours : time).focus(); },
    };
  }

  // ------------------------------------------------------------ the form (confirm card, Settings New / Edit)
  // init: {kind, title, text, schedule, tz, zone, describe, upcoming, problems, mode, web, flagged}
  // opts: kindSwitch (Reminder | Routine), pushNote (say when no device takes notifications), onKind(kind),
  //       idPrefix (radio group names)
  // Returns {node, value(), check() -> "" | problem, settle() (a preview in flight), kind, describe}.
  function form(init, opts = {}) {
    let kind = init.kind === "routine" ? "routine" : "reminder";
    const tz = init.tz || zone();
    const cur = {
      schedule: init.schedule || null, describe: init.describe || "",
      upcoming: Array.isArray(init.upcoming) ? init.upcoming : [],
      problems: Array.isArray(init.problems) ? init.problems.filter(Boolean) : [],
      mode: init.mode === "fast" ? "fast" : "balanced",
      web: init.web !== false,
    };
    const box = el("div", "rt-form");
    const kindHint = el("p", "field-hint rt-kind-hint");
    if (opts.kindSwitch) {
      const k = el("div", "field rt-kind");
      const seg = segmented("rt-kind-" + ++uid, [["reminder", "Reminder"], ["routine", "Routine"]], kind, (v) => setKind(v), "Kind");
      k.append(seg, kindHint);
      box.append(k);
    }

    const title = el("input"); title.type = "text"; title.maxLength = MAX.title; title.value = init.title || "";
    title.autocomplete = "off";
    const titleField = field("Title", title);

    const text = el("textarea", "rt-text"); text.rows = 2; text.value = init.text || "";
    const textField = field("", text);
    const textLabel = textField.querySelector("label");
    const left = el("span", "field-hint rt-left"); left.setAttribute("aria-live", "polite");
    textField.append(left);
    const count = () => { const n = text.maxLength - text.value.length; left.textContent = n < 60 ? `${Math.max(0, n)} characters left` : ""; };
    // the words start folded to two lines; a flagged card shows all of them (they may hold a planted instruction)
    let open = !!init.flagged;
    textField.classList.toggle("open", open);
    const unfold = () => { if (!open) { open = true; textField.classList.add("open"); } grow(text); };
    text.addEventListener("focus", unfold);
    text.addEventListener("input", () => { count(); grow(text); });
    box.append(titleField, textField);

    // When: code's description, the next runs, Change opens the picker
    const whenBox = el("div", "field rt-when");
    const whenLabel = el("span", "field-label", "When"); whenLabel.id = "rt-" + ++uid;
    const whenLine = el("div", "rt-when-line");
    const describe = el("span", "rt-describe");
    describe.setAttribute("aria-live", "polite");
    const change = button("btn-quiet small", "Change");
    change.setAttribute("aria-expanded", "false");
    whenLine.append(describe, change);
    const next = el("p", "field-hint rt-next");
    const problems = el("p", "learn-err rt-problems"); problems.setAttribute("role", "alert");
    const pick = picker(cur.schedule, kind, tz, () => schedulePreview());
    pick.node.hidden = true;
    whenBox.setAttribute("role", "group"); whenBox.setAttribute("aria-labelledby", whenLabel.id);
    whenBox.append(whenLabel, whenLine, next, problems, pick.node);
    box.append(whenBox);
    // pickerOn is the logical state; pick.node stays displayed while Disclose springs it shut. Only a click animates.
    let pickerOn = false;
    const showPicker = (on, animate) => {
      pickerOn = on;
      change.setAttribute("aria-expanded", String(on));
      change.textContent = on ? "Done" : "Change";
      if (on) {
        pick.node.hidden = false;
        if (animate) window.Disclose?.open(pick.node);
        else window.Disclose?.cancel(pick.node);
      } else if (animate && window.Disclose && !pick.node.hidden) {
        window.Disclose.close(pick.node, () => { if (!pickerOn) pick.node.hidden = true; });
      } else {
        window.Disclose?.cancel(pick.node);
        pick.node.hidden = true;
      }
    };
    change.addEventListener("click", () => {
      const on = !pickerOn;
      showPicker(on, true);
      if (on) pick.focus(); else change.focus();
    });

    // routines only: how it answers, and the web
    const routineOpts = el("div", "rt-routine-opts");
    const answers = el("div", "field");
    const ansLabel = el("span", "field-label", "Answers");
    const ans = segmented("rt-mode-" + ++uid, [["fast", "Fast"], ["balanced", "Balanced"]], cur.mode, (v) => { cur.mode = v; }, "Answers");
    answers.append(ansLabel, ans);
    routineOpts.append(answers, switchRow("Search the web", cur.web, (v) => { cur.web = v; }));
    box.append(routineOpts);

    const note = el("p", "field-hint rt-note");
    box.append(note);

    // no device takes notifications: say so, with today's subscribe flow
    if (opts.pushNote) {
      const push = el("div", "rt-push");
      push.hidden = true;
      const msg = el("p", "field-hint", "Turn on notifications to get this on your phone");
      const on = button("btn-quiet small", "Turn on", async () => {
        const P = window.Push;
        // the browser asks for permission only from a tap; where it can't here, Settings explains what to do
        if (!P || !P.supported || P.needsInstall || P.permission() === "denied") { window.nav?.("settings/notifications"); return; }
        on.disabled = true;
        try { await P.enable(); push.hidden = true; window.appShell?.toast("Notifications are on for this device."); load(true).catch(() => {}); }
        catch (e) { window.appShell?.toast(e.message, { error: true, ms: 7000 }); }
        finally { on.disabled = false; }
      });
      push.append(msg, on);
      box.append(push);
      const paintPush = (d) => { push.hidden = !(d && d.devices === 0); };
      paintPush(data);
      let shown = false;   // drop the listener once the card has left the page
      const off = on2((d) => { if (box.isConnected) shown = true; else if (shown) { off(); return; } paintPush(d); });
      load().catch(() => {});
    }

    function paintWhen() {
      describe.textContent = cur.schedule ? cur.describe || "Set" : "Not set";
      describe.classList.toggle("unset", !cur.schedule);
      const z = tz && tz !== zone() && init.zone ? ` (${init.zone})` : "";
      next.textContent = cur.upcoming.length ? `Next: ${cur.upcoming.slice(0, 3).map((t) => when(t, tz)).join(" · ")}${z}` : "";
      next.hidden = !cur.upcoming.length;
      problems.textContent = cur.problems.join(" ");
      problems.hidden = !cur.problems.length;
      const t = cur.schedule?.time ? wall(cur.schedule.time) : "";
      note.textContent = `Runs while the computer running Shiel is on. If it's asleep${t ? ` at ${t}` : ""}, this runs when it wakes and says it was late.`;
    }
    function setKind(k) {
      kind = k;
      const r = k === "routine";
      if (textLabel) textLabel.textContent = r ? "Each time, Shiel answers" : "Sends";
      text.maxLength = MAX[k];
      kindHint.textContent = r ? "Shiel writes a new reply each time" : "Shiel sends this text";
      routineOpts.hidden = !r;
      pick.setKind(k);
      count();
      opts.onKind?.(k);
      if (ready && (cur.schedule || pickerOn)) schedulePreview(0);
    }

    // every change: ask the server what it means
    let timer = 0, seq = 0, inflight = null;
    function schedulePreview(ms = 250) {
      clearTimeout(timer);
      const b = pick.build();
      if (!b.schedule) {
        cur.schedule = null; cur.upcoming = []; cur.problems = [b.missing];
        inflight = null;
        paintWhen();
        return;
      }
      const n = ++seq;
      inflight = new Promise((res) => {
        timer = setTimeout(async () => {
          try {
            const r = await preview(b.schedule, tz, kind);
            if (n !== seq) return;
            cur.schedule = r.ok === false ? null : r.schedule || b.schedule;
            cur.describe = r.describe || "";
            cur.upcoming = Array.isArray(r.upcoming) ? r.upcoming : [];
            cur.problems = Array.isArray(r.problems) ? r.problems.filter(Boolean) : [];
          } catch (e) {
            if (n !== seq) return;
            cur.schedule = null; cur.upcoming = []; cur.problems = [e.message || "Couldn't check that time. Try again."];
          } finally {
            if (n === seq) { paintWhen(); inflight = null; }
            res();
          }
        }, ms);
      });
    }

    let ready = false;
    setKind(kind);
    ready = true;
    paintWhen();
    count();
    // a schedule that didn't check out: the picker is open with the problem shown
    if (!cur.schedule || cur.problems.length) showPicker(true);
    if (open) requestAnimationFrame(() => grow(text));

    return {
      node: box,
      get kind() { return kind; },
      get describe() { return cur.describe; },
      value: () => ({ kind, title: title.value.trim(), text: text.value.trim(), schedule: cur.schedule, tz, mode: cur.mode, web: cur.web }),
      async settle() { if (inflight) await inflight; },
      check() {
        if (!title.value.trim()) return "Add a title.";
        if (!text.value.trim()) return kind === "routine" ? "Write what Shiel should answer each time." : "Write the text to send.";
        if (!cur.schedule) { showPicker(true, true); return cur.problems[0] ? `${cur.problems[0].replace(/\.?$/, ".")}` : "Choose when."; }
        return "";
      },
      focus() { title.focus(); },
    };
  }

  // ------------------------------------------------------------ the confirm card
  const answered = new Map();   // proposal id -> {status, kind, describe}: answered on this page
  const cards = new Map();      // proposal id -> its card, so a reply that keeps streaming doesn't rebuild it
  function decidedText(status, kind, summary) {
    if (summary && /^(Reminder set|Routine started|Not set)\b/.test(summary)) return summary;
    if (status === "dismissed") return "Not set";
    return `${kind === "routine" ? "Routine started" : "Reminder set"}${summary ? `: ${summary}` : ""}`;
  }
  function doneLine(text, pid, focus = false) {
    const line = el("div", "learn-done rt-done");
    line.dataset.pid = pid || "";
    line.setAttribute("role", "status"); line.tabIndex = -1;
    line.append(el("span", null, text));
    if (focus) queueMicrotask(() => { if (line.isConnected && document.activeElement === document.body) line.focus({ preventScroll: true }); });
    return line;
  }

  // p: a waiting proposal of kind routine or reminder. opts.chatId: the chat it shows in; opts.source: say which
  // chat it came from (Settings); opts.onDone(p, status, result).
  function card(p, opts = {}) {
    const have = cards.get(p.id);
    if (have && have.dataset.state === "pending") return have;
    const pl = p.payload || {};
    const box = el("div", "learn-card rt-card" + (p.flagged ? " flagged" : ""));
    box.dataset.pid = p.id; box.dataset.state = "pending"; box.dataset.key = p.id + ":pending";
    const qid = "rt-q-" + ++uid;
    box.setAttribute("role", "group"); box.setAttribute("aria-labelledby", qid);
    const head = el("p", "learn-q"); head.id = qid;
    const dot = el("span", "learn-dot"); dot.setAttribute("aria-hidden", "true");
    const q = el("span");
    head.append(dot, q);
    box.append(head);
    if (opts.source && p.source_chat) {
      const src = el("p", "learn-src", "From ");
      const a = el("a", null, window.appShell?.chatTitle?.(p.source_chat) || p.source_title || "a chat");
      a.href = "#c=" + encodeURIComponent(p.source_chat);
      src.append(a);
      box.append(src);
    }
    if (pl.source?.kind === "import" || typeof pl.enabled_in_source === "boolean") {
      const from = pl.source?.from === "hermes" ? "Hermes" : "another app";
      box.append(el("p", "learn-src", `Imported from ${from}${typeof pl.enabled_in_source === "boolean" ? (pl.enabled_in_source ? ". It was on there" : ". It was off there") : ""}`));
    }
    for (const w of Array.isArray(pl.warnings) ? pl.warnings : []) if (w) box.append(el("p", "learn-src", String(w)));
    const primary = button("btn-primary small", "");
    const f = form({ ...pl, kind: p.kind === "routine" || pl.kind === "routine" ? "routine" : "reminder", flagged: !!p.flagged },
      { kindSwitch: true, pushNote: true, onKind: (k) => {
        q.textContent = k === "routine" ? "Start this routine?" : "Set this reminder?";
        primary.textContent = k === "routine" ? "Start routine" : "Set reminder";
      } });
    box.append(f.node);
    if (p.flagged) {
      box.append(el("p", "learn-caution", "This came up while Shiel was reading reference material. Only set it if you asked for it."));
    }
    const err = el("p", "learn-err"); err.setAttribute("role", "alert"); err.hidden = true;
    const acts = el("div", "btn-row learn-acts");
    const later = button("btn-quiet small", "Not now");
    acts.append(primary, later);
    box.append(acts, err);
    const fail = (e) => { err.textContent = e.message || "Request failed. Try again."; err.hidden = false; };
    const busy = (on) => { for (const b of box.querySelectorAll("button, input, select, textarea")) b.disabled = on; box.setAttribute("aria-busy", String(on)); };
    function finish(status, r, describeText) {
      box.dataset.state = status;
      answered.set(p.id, { status, kind: f.kind, describe: describeText });
      cards.delete(p.id);
      const line = doneLine(decidedText(status, f.kind, status === "approved" ? describeText : ""), p.id, true);
      box.replaceWith(line);
      // the reply's step now says what was answered (app.js reads st.decided / st.summary)
      if (r?.chat) window.appShell?.proposalAnswered?.(r.chat, p.id);
      window.Learning?.refresh();
      if (status === "approved") load(true).catch(() => {});
      opts.onDone?.(p, status, r?.result);
    }
    primary.addEventListener("click", async () => {
      err.hidden = true;
      await f.settle();
      const problem = f.check();
      if (problem) { fail(new Error(problem)); return; }
      const v = f.value();
      busy(true);
      try {
        const r = await req("POST", `/api/proposals/${encodeURIComponent(p.id)}/approve`,
          { edit: { title: v.title, text: v.text, kind: v.kind, schedule: v.schedule, mode: v.mode, web: v.web } });
        finish("approved", r, r?.result?.describe || f.describe);
      } catch (e) { busy(false); fail(e); }
    });
    later.addEventListener("click", async () => {
      err.hidden = true; busy(true);
      try {
        let r = null;
        try { r = await window.Api.dismissProposal(p.id); }
        catch (e) { if (e.status !== 404) throw e; }   // already answered somewhere else
        finish("dismissed", r, "");
      } catch (e) { busy(false); fail(e); }
    });
    cards.set(p.id, box);
    return box;
  }

  // What a reply's schedule step shows: the card while it waits, one line once answered (the server writes
  // st.decided and st.summary into the stored step). null when the step has no proposal.
  function stepNode(st, opts = {}) {
    const p = st.proposal;
    if (!p?.id) return null;
    const a = answered.get(p.id);
    if (st.decided) return doneLine(decidedText(st.decided, a?.kind || p.kind, st.decided === "approved" ? st.summary || a?.describe : ""), p.id);
    if (a) return doneLine(decidedText(a.status, a.kind, a.status === "approved" ? a.describe : ""), p.id);
    if (p.status && p.status !== "pending" && p.status !== "waiting") return doneLine(decidedText(p.status === "approved" ? "approved" : "dismissed", p.kind, ""), p.id);
    return card(p, opts);
  }

  // ------------------------------------------------------------ the to-do step
  const todoNodes = new Map();   // step id -> its line (keeps Undo's state while the reply re-renders)
  function todoNode(st) {
    if (st.ok === false || st.running || !["add", "done"].includes(st.action) || !Array.isArray(st.todos) || !st.todos.length) return null;
    const have = todoNodes.get(st.id);
    if (have) return have;
    const items = st.todos.filter((t) => t && t.id != null);
    const line = el("div", "rt-todo");
    const ico = el("span", "rt-todo-ico"); ico.innerHTML = CHECK;
    const texts = items.map((t) => t.text).filter(Boolean);
    const what = el("span", "rt-todo-text", `${st.action === "add" ? "Added to your list" : "Checked off"}: ${texts.join(", ")}`);
    const acts = el("span", "rt-todo-acts");
    line.append(ico, what, acts);
    const err = el("span", "learn-err"); err.hidden = true; err.setAttribute("role", "alert");
    const undone = () => { acts.replaceChildren(el("span", "rt-undone", "Undone")); };
    if (st.undone) undone();
    else {
      const undo = button("btn-quiet small", "Undo", async () => {
        undo.disabled = true; err.hidden = true;
        try {
          for (const t of items) {
            const path = `/api/todos/${encodeURIComponent(t.id)}`;
            if (st.action === "add") {
              try { await req("DELETE", path); } catch (e) { if (e.status !== 404) throw e; }   // already gone
            } else await req("PUT", path, { done: false });
          }
          st.undone = true;
          undone();
          emitTodos();
        } catch (e) { undo.disabled = false; err.textContent = e.message || "Couldn't undo. Try again."; err.hidden = false; }
      });
      undo.setAttribute("aria-label", `Undo: ${what.textContent}`);
      acts.append(undo, err);
    }
    todoNodes.set(st.id, line);
    return line;
  }
  // the to-do list changed here: Up next and Settings follow
  const todoListeners = new Set();
  function emitTodos() { for (const fn of [...todoListeners]) try { fn(); } catch (e) { console.error(e); } }

  // ------------------------------------------------------------ a routine chat
  // A scheduled message: one compact line ("Weekday plan · Tue 9 Dec, 07:30 · ran late at 09:12"), the prompt
  // under it as a disclosure. A skipped run says so and has no reply.
  function runLine(m) {
    const r = m.routine || {};
    const doc = get(r.id);
    const tz = doc?.tz;
    const due = when(r.due, tz);
    if (r.missed) {
      const p = el("p", "rt-run rt-missed");
      const ico = el("span", "rt-run-ico"); ico.innerHTML = CLOCK;
      p.append(ico, el("span", null, `Skipped ${due}: the computer running Shiel was off or asleep`));
      return p;
    }
    const d = el("details", "rt-run");
    const sum = el("summary");
    const ico = el("span", "rt-run-ico"); ico.innerHTML = CLOCK;
    const lateBy = typeof r.late_ms === "number" ? r.late_ms : 0;   // ms; "ran late" past 10 minutes (spec GRACE_S)
    const parts = [r.title || doc?.title || "Routine", due];
    if (lateBy > 600000 && toMs(r.due) != null) parts.push(`ran late at ${timeOf(toMs(r.due) + lateBy, tz)}`);
    sum.append(ico, el("span", "rt-run-text", parts.filter(Boolean).join(" · ")));
    const chev = el("span", "rt-run-chev");
    chev.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>';
    sum.append(chev);
    d.append(sum, el("p", "rt-run-prompt", m.text || ""));
    return d;
  }

  // The chat title bar of a routine chat: its schedule and Pause / Resume. host: the bar's state box.
  let headChat = null, headHost = null, headBox = null, asked = false;
  function header(chat, host) {
    headChat = chat; headHost = host;
    if (!host) return;
    const id = chat?.routine;
    if (!id) { headBox?.remove(); return; }
    if (!data && !asked) { asked = true; load().catch(() => {}); }
    const r = get(id);
    if (!r) { headBox?.remove(); return; }
    if (!headBox) {
      headBox = el("span", "chat-routine");
      const t = el("span", "chat-routine-when");
      const b = button("btn-quiet small chat-routine-btn", "");
      b.addEventListener("click", async () => {
        const doc = get(headChat?.routine);
        if (!doc) return;
        b.disabled = true;
        try { const r2 = await req("PUT", `/api/routines/${encodeURIComponent(doc.id)}`, { enabled: !doc.enabled }); await put(r2?.id ? r2 : { ...doc, enabled: !doc.enabled, paused_reason: doc.enabled ? "user" : null }); }
        catch (e) { window.appShell?.toast(e.message, { error: true }); }
        finally { b.disabled = false; }
      });
      headBox.append(t, b);
    }
    if (headBox.parentNode !== host) host.prepend(headBox);
    const [t, b] = headBox.children;
    const said = r.enabled ? r.describe || "" : r.paused_reason === "failed" ? "Paused after failed runs" : "Paused";
    if (t.textContent !== said) t.textContent = said;
    const lbl = r.enabled ? "Pause" : "Resume";
    if (b.textContent !== lbl) b.textContent = lbl;
    b.setAttribute("aria-label", `${lbl} ${r.title || "this routine"}`);
  }
  listeners.add(() => { if (headHost) header(headChat, headHost); });

  // ------------------------------------------------------------ to-dos
  const todos = {
    list: () => req("GET", "/api/todos"),
    add: (text) => req("POST", "/api/todos", { text }).then((r) => { emitTodos(); return r; }),
    set: (id, done) => req("PUT", `/api/todos/${encodeURIComponent(id)}`, { done }).then((r) => { emitTodos(); return r; }),
    remove: (id) => req("DELETE", `/api/todos/${encodeURIComponent(id)}`).then((r) => { emitTodos(); return r; }),
    clearDone: () => req("DELETE", "/api/todos?done=1").then((r) => { emitTodos(); return r; }),
    on(fn) { todoListeners.add(fn); return () => todoListeners.delete(fn); },
  };

  function on2(fn) { listeners.add(fn); return () => listeners.delete(fn); }

  window.Routines = {
    zone, clock, toMs, when, soon, timeOf, wall, CLOCK,
    load, get, put, all, preview, on: on2,
    get data() { return data; },
    form, card, stepNode, todoNode, runLine, header, decidedText, todos,
  };
})();
