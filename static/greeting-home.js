/* The phone greeting's ways back in, shared by Chat (app.js) and Code (code.js).

   On a phone the sidebar is behind a swipe, so a new chat or session greets you with the few you
   touched last: a short hairline list under the starters, newest first, with a live mark on any that
   is running, waiting for an answer or finished unseen, and a link to the whole list. chat.css shows
   it only at phone widths (≤ 860px); the sidebar covers wider screens.

   GreetHome.recent(section, { label, items, allLabel, onAll })
     section: the (empty) element to fill; it is hidden when there is nothing to show
     items:   [{ id, title, href, at, sub, mark, onOpen }], already sorted and cut to length
              at: ms since the epoch; sub: a quiet second word (a repo); mark: an Activity state
     onAll:   opens the full list (the drawer)
   GreetHome.when(ms) → "Now", "5m", "3h", "Yesterday", "Mon", "Dec 3", "Dec 3, 2025"
   GreetHome.fadeRow(row): keeps a .scroll-x row's edge fades in step with its scroll position

   Stepping aside (touch screens only): while the composer has focus or text, the greeting fades out with a
   short upward drift and stays hidden (`data-aside` on the .empty, which chat.css turns into opacity 0 and
   no pointer events); with the composer blurred and empty it fades back. It is Anim's `item` preset with a
   12px upward drift (the same spring both ways), so it runs on the compositor beside the keyboard glide in
   app.js, continues from where it is when focus flips mid-fade, and is a plain cross-fade under reduced
   motion. Only opacity and translate change, never layout, so the composer and the top bar do not move.
   The state is re-read whenever the greeting is shown again, so a draft cleared in code cannot leave it hidden.
   While the page itself is fading the greeting out (a message was sent), focus changes leave it alone: the blur
   that follows a send must not bring it back over the new messages. */
(() => {
  "use strict";
  const UI_LANG = document.documentElement.lang || "en";   // names of days and months follow the UI language, not the browser's
  const MIN = 6e4, HOUR = 36e5, DAY = 864e5;

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function when(at) {
    if (!at) return "";
    const now = Date.now(), d = new Date(at), age = now - at;
    if (age < MIN) return "Now";
    if (age < HOUR) return `${Math.floor(age / MIN)}m`;
    const today = new Date(now); today.setHours(0, 0, 0, 0);
    if (at >= today.getTime()) return `${Math.floor(age / HOUR)}h`;
    if (at >= today.getTime() - DAY) return "Yesterday";
    if (at >= today.getTime() - 6 * DAY) return d.toLocaleDateString(UI_LANG, { weekday: "short" });
    const sameYear = d.getFullYear() === today.getFullYear();
    return d.toLocaleDateString(UI_LANG, sameYear ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
  }

  let uid = 0;
  function recent(section, { label = "Recent", items = [], allLabel = "", onAll } = {}) {
    if (!section) return;
    section.hidden = !items.length;
    if (!items.length) { section.replaceChildren(); return; }
    if (!section.id) section.id = `greet-recent-${++uid}`;
    const head = el("div", "greet-recent-head");
    const h = el("h2", "greet-recent-label", label);
    h.id = section.id + "-label";
    head.append(h);
    if (allLabel && onAll) {
      const all = el("button", "greet-all", allLabel);
      all.type = "button";
      all.addEventListener("click", onAll);
      head.append(all);
    }
    section.setAttribute("aria-labelledby", h.id);
    const ul = el("ul", "greet-recent-list");
    for (const it of items) {
      const li = el("li");
      const a = el("a", "greet-row");
      a.href = it.href;
      if (it.onOpen) a.addEventListener("click", (e) => {
        if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        it.onOpen();
      });
      const title = el("span", "greet-row-title", it.title || "Untitled");
      const meta = el("span", "greet-row-meta");
      if (it.sub) meta.append(el("span", "greet-row-sub", it.sub));
      const t = when(it.at);
      if (t) {
        const time = el("time", "greet-row-when", t);
        time.dateTime = new Date(it.at).toISOString();
        meta.append(time);
      }
      a.append(title, meta);
      // running / waiting for an answer / finished unseen: the same mark as the sidebar row
      if (it.mark && window.actMark) a.append(window.actMark(it.mark, it.kind || "chat"));
      li.append(a);
      ul.append(li);
    }
    section.replaceChildren(head, ul);
  }

  function fadeRow(row) {
    if (!row || row.dataset.fade) return;
    row.dataset.fade = "1";
    const paint = () => {
      row.classList.toggle("scrolled", row.scrollLeft > 2);
      row.classList.toggle("at-end", row.scrollWidth - row.clientWidth - row.scrollLeft < 2);
    };
    row.addEventListener("scroll", paint, { passive: true });
    new ResizeObserver(paint).observe(row);
    new MutationObserver(paint).observe(row, { childList: true });
    paint();
  }

  // ---------------------------------------------------------------- stepping aside
  const TOUCH = window.matchMedia ? matchMedia("(hover: none) and (pointer: coarse)") : { matches: false };
  const DRIFT = -12;             // px, up: what the greeting always did when it stepped aside
  const asideOf = new WeakMap(); // greeting -> true while it is (or is on its way to being) aside
  const stepping = new WeakSet(); // greetings mid step-aside fade (our own Anim.leave, not the page's)
  const watched = new WeakSet();

  // want: aside or not. `fx`: animate (a focus change); otherwise apply at once (the greeting was just shown).
  function setAside(g, want, fx) {
    const A = window.Anim, has = g.hasAttribute("data-aside");
    // The page is taking the greeting away (a message was sent: app.js fades it out, then hides it). The send
    // usually blurs the emptied box, and stepping back in here would cancel that fade, leaving the greeting on
    // top of the new messages. Leave it alone: showing it again re-reads the composer (see sync).
    if (g.inert && !g.hidden && !stepping.has(g)) return;
    const now = !!asideOf.get(g);
    if (!fx || !A || g.hidden) {
      asideOf.set(g, want);
      if (want === has) return;
      if (want) { A.cancel(g); g.setAttribute("data-aside", ""); }
      else g.removeAttribute("data-aside");
      return;
    }
    if (want === now) return;
    asideOf.set(g, want);
    if (want) {
      stepping.add(g);
      A.leave(g, "item", { dy: DRIFT, then: () => { stepping.delete(g); g.setAttribute("data-aside", ""); },
                           onCancel: () => stepping.delete(g) });
    } else {
      stepping.delete(g);
      g.removeAttribute("data-aside");
      A.enter(g, "item", { dy: DRIFT });   // mid-exit it continues from where it is: no restart, no blink
    }
  }

  function sync(ta, fx, focused) {
    const view = ta.closest(".view"), g = view && view.querySelector(".thread > .empty");
    if (!g) return;
    if (!watched.has(g)) {   // the greeting appearing again (a new chat, a switch) re-reads the composer
      watched.add(g);
      new MutationObserver(() => { if (!g.hidden) sync(ta, false); }).observe(g, { attributes: true, attributeFilter: ["hidden"] });
    }
    const focus = focused != null ? focused : document.activeElement === ta;
    setAside(g, TOUCH.matches && (focus || ta.value.length > 0), fx);
  }

  const composerBox = (e) => { const t = e.target; return t && t.tagName === "TEXTAREA" && t.closest(".composer") ? t : null; };
  document.addEventListener("focusin", (e) => { const ta = composerBox(e); if (ta) sync(ta, true, true); });
  document.addEventListener("focusout", (e) => { const ta = composerBox(e); if (ta) sync(ta, true, false); });
  document.addEventListener("input", (e) => { const ta = composerBox(e); if (ta) sync(ta, true); });

  window.GreetHome = { recent, when, fadeRow };
})();
