// track-list.js — the song list: drawing the rows, tapping and long-pressing songs, folders, search / sort / filter, the full-screen list.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { haptic } from "../platform/haptics.js";
import { t as tr, plural } from "../platform/i18n.js";
import { $, focusInto, focusBack } from "./dom.js";
import { engineParams, inFolder, commonRoot, subfolders, parentDir, SORT_KEYS, viewTracks } from "../core.js";
import { Part } from "./part.js";

// The list only renders rows within NEAR_SCREENS screens above and below the visible part (styles/list.css: .track is not rendered by default, only .near is).
// All rows have the same height, so which rows are in range is computed directly from the scroll position (row i to row j); each scroll only touches the rows entering or leaving the range, equally fast however many songs there are.
const NEAR_SCREENS = 3;
const FOLDER_ICON = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.5 7.2c0-1 .8-1.9 1.9-1.9h3.7c.5 0 1 .2 1.3.6l1 1.1c.3.4.8.6 1.3.6h5.9c1 0 1.9.8 1.9 1.9v7.3c0 1-.8 1.9-1.9 1.9H5.4c-1 0-1.9-.8-1.9-1.9z"/></svg>`;

export class TrackList extends Part {
  #view = { query: "", bpmMin: null, bpmMax: null, dir: null };    // search and filter on the list (affect display only); dir = the folder being viewed (null = top level)
  #rows = new Map();               // song (track object) → its row
  #dirRows = new Map();            // folder path → its row (the "up a level" row is not in it)
  #eq;                            // the bouncing bars over the cover of the row that is playing
  filesIcon = "";                 // the "Files" button's folder icon (the path written in index.html), put back when the list collapses
  trackEls = [];
  rowH = 68;
  rowTop = 0;
  nearLo = 0;
  nearHi = -1;
  nearExtra = [];
  rootOf = null;
  rootDir = "";
  nested = false;
  scanHide = 0;
  infoTimer = 0;
  relistTimer = 0;
  navTimer = 0;                   // removes the folder slide's classes when it is over
  filterTimer = 0;                // the same for the "results float up" animation
  headTimer = 0;                  // the top part goes back to automatic height once it has expanded

  // readable but not writable by other pieces (changes only through this class's methods)
  get rows() { return this.#rows; }
  get view() { return this.#view; }
  boot() {
    this.listEl = $("list");
    this.filesIcon = $("listIcon").getAttribute("d");
    $("miniListIcon").setAttribute("d", this.filesIcon);          // the copy of the button in the slim strip draws the same folder: the path is written once, in index.html
    this.#eq = document.createElement("div");
    this.#eq.className = "eq";
    this.#eq.setAttribute("aria-hidden", "true");
    this.#eq.innerHTML = "<i></i><i></i><i></i>";
    // The bouncing bars stop once scrolled out of view in the list (.eq.off, see styles/list.css): it is a constantly running animation, and as long as it runs the browser recomposites the whole page every frame
    // (all the glass included), even when it is not on screen. When the flowing wave is out of view as well (list expanded on a phone, scrolled down) these three little bars are the only thing moving
    if (typeof IntersectionObserver === "function") new IntersectionObserver((es) => { for (const e of es) this.#eq.classList.toggle("off", !e.isIntersecting); }).observe(this.#eq);
    // the list's scroll bar (drawn by us, see .scroll-ind in styles/list.css): appears while scrolling, fades a moment after stopping
    {
      const ind = $("scrollInd"), thumb = ind.firstElementChild, grip = ind.lastElementChild;
      let raf = 0, hideT = 0, geo = null, grab = null;
      const draw = () => {
        raf = 0;
        const view = this.listEl.clientHeight, total = this.listEl.scrollHeight;
        if (total <= view + 1) { ind.classList.remove("on"); return; }
        const cs = getComputedStyle(this.listEl), top = parseFloat(cs.getPropertyValue("--ind-t")) || 0;
        const bottom = (parseFloat(cs.scrollPaddingBottom) || 0) + (parseFloat(cs.getPropertyValue("--ind-b")) || 0);
        const track = Math.max(24, view - top - bottom), h = Math.max(28, Math.min(track, (track * view) / total));
        // this overlay normally sticks to the top of the list's visible area, but at the very top the padding pushes it down a few pixels: compensate by where it actually is, so the scroll bar does not jump at the start
        const base = ind.getBoundingClientRect().top - this.listEl.getBoundingClientRect().top;
        const y = top - base + (track - h) * Math.min(1, Math.max(0, this.listEl.scrollTop / (total - view)));
        thumb.style.height = `${h}px`; thumb.style.transform = `translateY(${y}px)`;
        grip.style.top = `${top - base}px`; grip.style.height = `${track}px`;      // the strip that takes the finger: as long as the whole track
        geo = { travel: Math.max(1, track - h), range: total - view };
        ind.classList.add("on");
        clearTimeout(hideT); if (!grab) hideT = setTimeout(() => ind.classList.remove("on"), 1200);
      };
      this.listEl.addEventListener("scroll", () => { if (!raf) raf = requestAnimationFrame(draw); }, { passive: true });
      // Holding and dragging the scroll bar: jump quickly anywhere in the list (swiping again and again is too slow with many songs). While the scroll bar is visible, hold the narrow strip on the right for 0.2 s:
      // the scroll bar thickens and buzzes, then it moves as far as the finger moves up and down (the list follows proportionally). Moving away before the hold completes = an ordinary swipe, not intercepted
      const HOLD = 200;
      let holdT = 0;
      const stop = () => { clearTimeout(holdT); holdT = 0; if (!grab) return; const was = grab.on; grab = null; ind.classList.remove("grab"); if (was) haptic("light"); clearTimeout(hideT); hideT = setTimeout(() => ind.classList.remove("on"), 1200); };
      grip.addEventListener("touchstart", (e) => {
        if (e.touches.length !== 1 || !geo) return;
        const t = e.touches[0];
        grab = { id: t.identifier, x: t.clientX, y0: t.clientY, top0: this.listEl.scrollTop, on: false, tap: true };
        clearTimeout(hideT);                                  // the scroll bar does not fade while a finger is on it
        clearTimeout(holdT);
        holdT = setTimeout(() => { holdT = 0; if (!grab) return; grab.on = true; grab.top0 = this.listEl.scrollTop; ind.classList.add("grab"); haptic("medium"); }, HOLD);
      }, { passive: true });
      grip.addEventListener("touchmove", (e) => {
        if (!grab) return;
        const t = [...e.touches].find((x) => x.identifier === grab.id);
        if (!t) return;
        if (!grab.on) { if (Math.abs(t.clientY - grab.y0) > 8) { grab.tap = false; stop(); } return; }      // swiped away before the hold completed: hand back to normal scrolling
        e.preventDefault();                                   // already grabbed: the page must not scroll with the finger
        this.listEl.scrollTop = Math.max(0, Math.min(geo.range, grab.top0 + ((t.clientY - grab.y0) / geo.travel) * geo.range));
      }, { passive: false });
      // just a tap (not held long enough, not moved): this strip covers the right of the songs, so pass the tap to the row underneath; otherwise tapping the BPM on the right right after scrolling would miss
      grip.addEventListener("touchend", (e) => {
        const g = grab;
        stop();
        if (!g || g.on || !g.tap) return;
        e.preventDefault();                                   // no click is generated on this strip
        grip.style.pointerEvents = "none";
        const under = document.elementFromPoint(g.x, g.y0);
        grip.style.pointerEvents = "";
        if (under && under !== grip && this.listEl.contains(under)) under.click();
      });
      grip.addEventListener("touchcancel", stop);
      grip.addEventListener("contextmenu", (e) => e.preventDefault());
    }
    this.listEl.addEventListener("scroll", () => this.updateNear(), { passive: true });
    new ResizeObserver(() => { this.measureRows(); this.updateNear(); }).observe(this.listEl);
    this.lib.onchange = (t, diff) => {
      if (!t) { if (diff) this.songsChanged(diff); else this.renderList(); return; }
      this.beats.fixBpm(t);
      this.renderRow(t);
      clearTimeout(this.infoTimer); this.infoTimer = setTimeout(this.updateLibInfo, 200);
      if ((this.settings.sortBy === "bpm" || this.settings.sortBy === "duration" || this.#view.bpmMin != null || this.#view.bpmMax != null) && t.status === "done") this.scheduleRelist();   // a BPM was measured: sorting / filtering results may have changed
      if (t === this.loader.current) {
        this.nowBar.showNow(t, false);
        this.playback.applyParams(); this.beatPanel.renderMetro();                 // a BPM was measured while playing (with sync off): update the badge; with sync on the multiplier changes too
        this.playback.applyGain();
        this.playback.updateMediaSession(t);
      }
    };
    this.WIDE = matchMedia("(min-width: 960px), (min-width: 640px) and (min-aspect-ratio: 4/5)");   // two columns (consistent with the rule in styles/responsive.css): the list already fills a whole column, so there is no "full-screen list"
    this.WIDE.addEventListener?.("change", () => { if (this.WIDE.matches) this.setListMode(false); $("listTools").inert = !this.WIDE.matches && !document.body.classList.contains("list-mode"); });
    $("listTools").inert = !this.WIDE.matches;
    $("listBtn").onclick = this.toggleListMode;
    $("search").oninput = () => { this.#view.query = $("search").value.trim(); $("searchClear").hidden = !$("search").value; clearTimeout(this.relistTimer); this.relistTimer = setTimeout(this.relistFiltered, 140); };
    // On phones, when the search field is tapped and the keyboard appears, the system pushes the whole page up (to reveal the field), but our page fills one screen and does not scroll;
    // the search field is already at the top, so the push only shoves it and the list off screen. Whenever the page gets pushed, pull it back
    {
      const pin = () => { if (window.scrollY || window.scrollX || document.documentElement.scrollTop || document.body.scrollTop) { window.scrollTo(0, 0); document.documentElement.scrollTop = 0; document.body.scrollTop = 0; } };
      window.addEventListener("scroll", pin, { passive: true });
      if (window.visualViewport) { window.visualViewport.addEventListener("scroll", pin); window.visualViewport.addEventListener("resize", pin); }
      $("search").addEventListener("focus", () => { pin(); setTimeout(pin, 120); setTimeout(pin, 400); });
    }
    $("search").onkeydown = (e) => { if (e.key === "Enter") $("search").blur(); if (e.key === "Escape") { e.stopPropagation(); if ($("search").value) { $("search").value = ""; $("search").oninput(); } else $("search").blur(); } };
    $("searchClear").onclick = () => { haptic("light"); $("search").value = ""; $("search").oninput(); $("search").focus(); };
    // the sort and filter menu
    this.sortMenu = $("sortMenu");
    this.sortBtn = $("sortBtn");
    this.sortBtn.onclick = () => { haptic("light"); this.sortMenuOpen() ? this.closeSortMenu() : this.openSortMenu(); };
    document.addEventListener("pointerdown", (e) => { if (this.sortMenuOpen() && !(e.target instanceof Element && e.target.closest("#sortMenu, #sortBtn"))) this.closeSortMenu(); }, true);
    {
      const host = $("sortOpts");
      for (const [key, name] of SORT_KEYS) {
        const b = document.createElement("button");
        b.className = "row opt"; b.setAttribute("role", "radio"); b.dataset.k = key;
        b.innerHTML = `<span>${name}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>`;
        b.onclick = () => { haptic("tick"); this.settings.sortBy = key; this.shell.saveSettings(); this.queue.rebuildOrder(); this.renderFilters(); this.renderList(); };
        host.appendChild(b);
      }
      $("sortDesc").onchange = () => { this.settings.sortDesc = $("sortDesc").checked; haptic("light"); this.shell.saveSettings(); this.queue.rebuildOrder(); this.renderFilters(); this.renderList(); };
      const num = (el) => { const v = parseFloat(el.value); return Number.isFinite(v) && v > 0 ? v : null; };
      $("bpmMin").oninput = $("bpmMax").oninput = () => { this.#view.bpmMin = num($("bpmMin")); this.#view.bpmMax = num($("bpmMax")); this.renderFilters(false); this.scheduleRelist(200); };
      $("foldersOn").onchange = () => { this.settings.folders = $("foldersOn").checked; haptic("light"); this.shell.saveSettings(); this.#view.dir = null; this.queue.rebuildOrder(); this.renderFilters(); this.renderList(); };
      $("filterClear").onclick = () => { haptic("light"); this.#view.query = ""; this.#view.bpmMin = this.#view.bpmMax = null; $("search").value = ""; $("searchClear").hidden = true; this.renderFilters(); this.renderList(); };
    }
  }
  /** measure a row's height and where the first row starts (remeasured when the font size, window or list layout changes) */
  measureRows() {
    const first = this.trackEls[0];
    if (!first) return;
    first.classList.add("near");
    const h = first.offsetHeight;
    if (h > 0) {
      this.rowH = h; this.rowTop = first.offsetTop;
      // unrendered rows are held open by contain-intrinsic-size, which means "the content's height" without the vertical padding: subtract it before writing it, so rendered and unrendered rows are equally tall
      const cs = getComputedStyle(first), inner = h - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0) - (parseFloat(cs.borderTopWidth) || 0) - (parseFloat(cs.borderBottomWidth) || 0);
      this.listEl.style.setProperty("--row-h", `${Math.max(1, inner)}px`);
    }
  }
  /** update "which rows to render" from the scroll position. top = the position to assume (default: the current one) */
  updateNear(top = this.listEl.scrollTop) {
    const n = this.trackEls.length;
    if (!n) { this.nearLo = 0; this.nearHi = -1; return; }
    const view = this.listEl.clientHeight || window.innerHeight, pad = NEAR_SCREENS * view;
    const lo = Math.max(0, Math.floor((top - this.rowTop - pad) / this.rowH)), hi = Math.min(n - 1, Math.ceil((top - this.rowTop + view + pad) / this.rowH));
    for (let i = Math.max(0, this.nearLo); i <= Math.min(n - 1, this.nearHi); i++) if (i < lo || i > hi) this.trackEls[i].classList.remove("near");
    for (const i of this.nearExtra) if ((i < lo || i > hi) && this.trackEls[i]) this.trackEls[i].classList.remove("near");
    this.nearExtra.length = 0;
    for (let i = lo; i <= hi; i++) if (i < this.nearLo || i > this.nearHi) this.trackEls[i].classList.add("near");
    this.nearLo = lo; this.nearHi = hi;
  }
  /** about to scroll to this row: render the rows around it first (without disturbing what is in view now), so it does not flash empty while scrolling there */
  nearRow(el) {
    const i = this.trackEls.indexOf(el);
    if (i < 0) return;
    const span = Math.ceil(((this.listEl.clientHeight || window.innerHeight) * 1.5) / this.rowH);
    for (let k = Math.max(0, i - span); k <= Math.min(this.trackEls.length - 1, i + span); k++) if (k < this.nearLo || k > this.nearHi) { this.trackEls[k].classList.add("near"); this.nearExtra.push(k); }
  }
  /**
   * Scroll the list so this row is visible. block: "center" = put it in the middle of the visible part; "nearest" = stay if already visible, otherwise scroll the minimum distance.
   * Only the list's own scroll position changes; el.scrollIntoView() is not used: it scrolls every scrollable ancestor along,
   * and when called just as the detail view closes and the list is floating up from below, the whole page (top bar, knobs, player) gets pushed up a few pixels and drops back (a "twitch upwards")
   */
  scrollRowTo(el, block = "center", smooth = false) {
    this.nearRow(el);
    const lr = this.listEl.getBoundingClientRect(), r = el.getBoundingClientRect(), cs = getComputedStyle(this.listEl);
    const top = r.top - lr.top + this.listEl.scrollTop, view = this.listEl.clientHeight, under = parseFloat(cs.scrollPaddingBottom) || 0, over = 12;      // under: the part covered by the floating controls; over: the small fade at the top
    let to = this.listEl.scrollTop;
    if (block === "center") to = top - (view - under - r.height) / 2;
    else if (top < this.listEl.scrollTop + over) to = top - over;
    else if (top + r.height > this.listEl.scrollTop + view - under) to = top + r.height - (view - under);
    to = Math.max(0, Math.min(this.listEl.scrollHeight - view, to));
    if (Math.abs(to - this.listEl.scrollTop) < 1) return;
    if (smooth) this.listEl.scrollTo({ top: to, behavior: "smooth" }); else this.listEl.scrollTop = to;
  }
  /** the songs currently shown in the list (after search, filter and sort) */
  // Folders: when the chosen folder has subfolders, the list is shown level by level (subfolders first, tap to enter; the top row goes up a level).
  // Searching or filtering by BPM is not levelled: it searches all songs in the current folder and below as one flat list. Levels can be turned off in settings, back to one big list.
  libRoot() {
    if (this.rootOf !== this.lib.tracks) {                       // a new batch of songs: recompute the top level
      this.rootOf = this.lib.tracks; this.rootDir = commonRoot(this.lib.tracks); this.nested = this.lib.tracks.some((t) => (t.dir || "") !== this.rootDir);
      this.#view.dir = null; this.queue.setPlayDir(null);
    }
    return this.rootDir;
  }
  folderMode() { return this.libRoot(), this.nested && this.settings.folders; }
  hereDir() { return this.#view.dir != null && inFolder(this.#view.dir, this.libRoot()) ? this.#view.dir : this.libRoot(); }      // the folder being viewed
  filtering() { return !!(this.#view.query || this.#view.bpmMin != null || this.#view.bpmMax != null); }
  browsing() { return this.folderMode() && !this.filtering(); }                                                  // whether it is currently shown by level
  /** the songs currently shown in the list (after search, filter and sort) */
  visibleTracks() { return viewTracks(this.lib.tracks, { query: this.#view.query, bpmMin: this.#view.bpmMin, bpmMax: this.#view.bpmMax, dir: this.folderMode() ? this.hereDir() : null, deep: !this.browsing(), sortBy: this.settings.sortBy, desc: this.settings.sortDesc }); }
  /** enter a folder (dir = 1 inwards, -1 outwards: the list's rows slide in from that side) */
  openFolder(path, dir = 1) {
    haptic("light");
    this.#view.dir = path === this.libRoot() ? null : path;
    this.stopListScroll();
    this.renderList();
    this.listEl.scrollTop = 0;
    this.listEl.classList.remove("nav-in", "nav-out");
    void this.listEl.offsetWidth;                                // restart the animation from the beginning
    this.listEl.classList.add(dir > 0 ? "nav-in" : "nav-out");
    clearTimeout(this.navTimer); this.navTimer = setTimeout(() => this.listEl.classList.remove("nav-in", "nav-out"), 420);
  }
  /**
   * When the content changes while the list is still scrolling with momentum (a flick that has not stopped): brake the scrolling first.
   * On iOS, setting scrollTop during momentum scrolling is ignored: the content becomes shorter but the scroll position stays where it was or keeps sliding down,
   * leaving the screen blank, as if the list had "disappeared" (occasionally when entering / leaving a folder while scrolling).
   * Fix: make it briefly "not scrollable" and back, which kills the momentum.
   */
  stopListScroll() {
    const prev = this.listEl.style.overflowY;
    this.listEl.style.overflowY = "hidden";
    void this.listEl.offsetHeight;
    this.listEl.scrollTop = 0;
    this.listEl.style.overflowY = prev;
  }
  folderRow(cls, icon, title, sub, go, fresh = 0) {
    const el = document.createElement("div");
    el.className = `track folder ${cls}`;
    el.innerHTML = `<div class="thumb">${icon}</div><div class="t-main"><div class="t-title"></div><div class="t-artist"></div></div><div class="t-go"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 5.5l6.5 6.5L9 18.5"/></svg></div>`;
    el.querySelector(".t-title").textContent = title;
    el.querySelector(".t-artist").textContent = sub;
    if (fresh) this.addMark(el);
    el.tabIndex = 0; el.setAttribute("role", "button");
    el.onclick = go;
    el.addEventListener("pointerdown", () => { el.dataset.held = ""; });      // see released()
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(ev, () => { delete el.dataset.held; });
    el.onkeydown = (e) => { if (e.key === "Enter" || e.code === "Space") { e.preventDefault(); go(); } };
    return el;
  }
  /** the second line of a folder's row: how many songs, and how many of them are new */
  folderSub(count, fresh) { return `${plural(count, "song")}${fresh ? ` · ${fresh} new` : ""}`; }
  newIn(dir) { return this.lib.tracks.reduce((n, t) => n + (t.fresh && inFolder(t.dir, dir) ? 1 : 0), 0); }
  /** the "new" mark: a dot before the title (.t-new in styles/list.css), shown while the row has the class fresh */
  addMark(el) {
    const dot = document.createElement("i");
    dot.className = "t-new"; dot.setAttribute("aria-hidden", "true");
    el.querySelector(".t-main").prepend(dot);
    el.classList.add("fresh");
  }
  /** this song has been played: if it was new, its mark goes away with a small animation (and that of its folder with its last new song) */
  songPlayed(t) {
    if (!this.lib.newSongs.played(t)) return;
    const fade = (el) => { el.classList.remove("fresh"); el.classList.add("heard"); };
    const el = this.#rows.get(t);
    if (el) { fade(el); el.setAttribute("aria-label", this.rowLabel(t)); }
    for (const [path, row] of this.#dirRows) {
      if (!inFolder(t.dir, path)) continue;
      const left = this.newIn(path);
      row.querySelector(".t-artist").textContent = this.folderSub(this.lib.tracks.filter((x) => inFolder(x.dir, path)).length, left);
      if (!left) fade(row);
    }
  }
  /** waits while a row is held down: the rows are rebuilt when the list changes, and the press would come to nothing */
  async released() { for (let i = 0; i < 40 && this.listEl.querySelector(".track.pressing, .track[data-held]"); i++) await new Promise((r) => setTimeout(r, 80)); }
  /**
   * The folder was read again and its songs changed (diff from Library.refresh). The folder being viewed, the search and the scroll position stay; rows that are still there glide to their new places,
   * new ones fade in between them and their marks pop out
   */
  songsChanged({ added, before }) {
    const top = () => this.listEl.getBoundingClientRect().top, entries = () => [...this.#rows, ...this.#dirRows], at = top(), was = new Map(), had = new Set(this.#dirRows.keys());
    for (const [key, el] of entries()) if (el.classList.contains("near")) was.set(key, el.getBoundingClientRect().top - at);
    const { dir } = this.#view, { playDir } = this.queue, alive = (d) => (d != null && this.lib.tracks.some((t) => inFolder(t.dir, d)) ? d : null);
    this.libRoot();                                              // works out the top level again, and leaves the folder being viewed: go back to it if it still has songs
    this.#view.dir = alive(dir); this.queue.setPlayDir(alive(playDir));
    this.queue.songsChanged(before);
    // the first row in view keeps its place on screen, unless the list is at its top (songs added there should be seen)
    const scrolled = this.listEl.scrollTop, anchor = scrolled > this.rowH / 2 ? [...was].sort((a, b) => a[1] - b[1]).find(([, y]) => y >= 0) : null;
    this.renderList({ follow: false }); this.renderFilters(false);
    const held = anchor && (this.#rows.get(anchor[0]) || this.#dirRows.get(anchor[0]));
    this.listEl.scrollTop = held ? held.offsetTop - anchor[1] : scrolled;
    if (held) this.listEl.scrollTop += held.getBoundingClientRect().top - top() - anchor[1];      // (offsetTop may count from another box than the list)
    this.updateNear();
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || typeof this.listEl.animate !== "function") return;
    const fresh = new Set(added), view = this.listEl.clientHeight, moves = [];
    for (const [key, el] of entries()) if (el.classList.contains("near")) moves.push([key, el, el.getBoundingClientRect().top - top()]);
    const seen = (y) => y > -this.rowH && y < view;
    let i = 0;
    for (const [key, el, y] of moves.sort((a, b) => a[2] - b[2])) {
      if (was.has(key)) {
        const from = was.get(key);
        if (Math.abs(from - y) > 0.5 && (seen(from) || seen(y))) el.animate([{ transform: `translateY(${from - y}px)` }, { transform: "none" }], { duration: 460, easing: "cubic-bezier(.22, 1, .36, 1)" });
      } else if (seen(y) && (typeof key === "string" ? !had.has(key) : fresh.has(key))) {
        const delay = 120 + Math.min(i++, 10) * 45;
        el.animate([{ opacity: 0, transform: "translateY(-12px) scale(.96)" }, { opacity: 1, transform: "none" }], { duration: 420, delay, easing: "cubic-bezier(.22, 1, .36, 1)", fill: "backwards" });
        const dot = el.querySelector(".t-new");
        if (dot) dot.animate([{ transform: "scale(0)" }, { transform: "scale(1.45)", offset: 0.55 }, { transform: "scale(1)" }], { duration: 480, delay: delay + 220, easing: "ease-out", fill: "backwards" });
      }
    }
  }
  /** follow = false: the list is not scrolled to the song playing */
  renderList({ follow = true } = {}) {
    // keyboards / screen readers: the row that has the focus is rebuilt like every other (a BPM arriving re-sorts the list); the focus goes to the new row of the same song or folder
    const active = document.activeElement, focused = [...this.#rows, ...this.#dirRows].find(([, el]) => el === active), onUp = this.listEl.contains(active) && active.classList.contains("up");
    this.#rows.clear(); this.#dirRows.clear();
    for (const el of [...this.listEl.querySelectorAll(".track")]) el.remove();
    $("empty").hidden = this.lib.tracks.length > 0;
    document.body.classList.toggle("no-songs", this.lib.tracks.length === 0);   // no songs yet: collapse the waveform bar and flatten the spectrum, making room for "Choose Folder"
    if (!this.lib.tracks.length && document.body.classList.contains("list-mode")) this.setListMode(false);
    for (const t of this.lib.tracks) this.beats.fixBpm(t);
    const shown = this.visibleTracks();
    const frag = document.createDocumentFragment();
    let folders = 0;
    if (this.browsing()) {
      const here = this.hereDir(), root = this.libRoot();
      if (here !== root) {                                    // the top row: up a level
        const up = parentDir(here), upName = up === root || !inFolder(up, root) ? "All Songs" : up.split("/").pop();
        frag.appendChild(this.folderRow("up", `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5.5L8.5 12l6.5 6.5"/></svg>`, here.split("/").pop(), upName === "All Songs" ? "Back to All Songs" : `Back to “${upName}”`, () => this.openFolder(inFolder(up, root) ? up : root, -1)));
      }
      for (const f of subfolders(this.lib.tracks, here)) { const fresh = this.newIn(f.path), el = this.folderRow("", FOLDER_ICON, f.name, this.folderSub(f.count, fresh), () => this.openFolder(f.path, 1), fresh); folders++; this.#dirRows.set(f.path, el); frag.appendChild(el); }
    }
    $("noMatch").hidden = !this.lib.tracks.length || shown.length > 0 || folders > 0;
    for (const t of shown) {
      const el = document.createElement("div");
      el.className = "track";
      el.innerHTML = `<div class="thumb"></div><div class="t-main"><div class="t-title"></div><div class="t-artist"></div></div><div class="t-bpm"></div>`;
      el.tabIndex = 0;
      // screen readers: the whole row is one button read as one sentence (title, artist, BPM, whether it is playing); its text pieces are not read separately.
      // the long-press menu (fine-tune BPM, export): for screen-reader users "double-tap and hold" is the long press; the hint is in rowHint. On keyboards the menu key or Shift+F10
      el.setAttribute("role", "button"); el.setAttribute("aria-describedby", "rowHint");
      el.onkeydown = (e) => {
        if (e.key === "Enter" || e.code === "Space") { e.preventDefault(); this.playFromList(t); }
        else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) { e.preventDefault(); this.rowMenu.openRowMenu(t, el); }
      };
      this.bindRow(el, t);
      if (t.fresh) this.addMark(el);
      this.#rows.set(t, el);
      this.renderRow(t, el);
      frag.appendChild(el);
    }
    this.listEl.insertBefore(frag, $("noMatch"));
    this.trackEls = [...this.listEl.querySelectorAll(".track")]; this.nearLo = 0; this.nearHi = -1; this.nearExtra.length = 0;
    this.measureRows(); this.updateNear();
    const again = focused ? this.#rows.get(focused[0]) || this.#dirRows.get(focused[0]) : onUp ? this.listEl.querySelector(".track.folder.up") : null;
    if (again) { this.nearRow(again); again.focus({ preventScroll: true }); }      // (a row is only rendered, and so only focusable, near the visible part)
    this.highlightCurrent(follow);
    this.updateLibInfo();
  }
  /** a song in the list was tapped: play it; "next / shuffle" then stay within the folder being viewed (including subfolders) */
  playFromList(t) {
    const dir = this.folderMode() && this.hereDir() !== this.libRoot() ? this.hereDir() : null;
    this.queue.playWithin(dir, t.id);
    this.loader.playTrack(t);
  }
  /** a row: tap = play this song; long press (or right click) = the menu (fine-tune BPM, export). While held the row grows slowly, and when time is up the menu pops out */
  bindRow(el, t) {
    let timer = 0, at = null, held = false;
    const cancel = () => { clearTimeout(timer); timer = 0; at = null; el.classList.remove("pressing"); };
    el.addEventListener("pointerdown", (e) => {
      held = false;                                 // recomputed on every press (right click too: without clearing, a second right click on the same row would not open the menu)
      if (e.button > 0) return;
      at = { x: e.clientX, y: e.clientY };
      clearTimeout(timer);
      el.classList.add("pressing");
      timer = setTimeout(() => { timer = 0; held = true; el.classList.remove("pressing"); haptic("medium"); this.rowMenu.openRowMenu(t, el); }, 520);
    });
    el.addEventListener("pointermove", (e) => { if (at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > 10) cancel(); });
    for (const ev of ["pointerup", "pointercancel", "pointerleave"]) el.addEventListener(ev, cancel);
    el.addEventListener("contextmenu", (e) => { e.preventDefault(); cancel(); if (!held) { held = true; this.rowMenu.openRowMenu(t, el); } });
    el.addEventListener("click", (e) => { if (held) { held = false; e.preventDefault(); return; } haptic("light"); this.playFromList(t); });
  }
  renderRow(t, el = this.#rows.get(t)) {
    if (!el) return;
    const th = el.querySelector(".thumb");
    th.style.backgroundImage = t.thumb ? `url("${t.thumb}")` : "";
    el.querySelector(".t-title").textContent = t.title;
    el.querySelector(".t-artist").textContent = t.artist || t.dir || "";
    if (this.sheets.separatedKeys.has(t.key)) { const b = document.createElement("span"); b.className = "t-stems"; b.textContent = "Separated"; el.querySelector(".t-artist").append(b); }      // songs separated into stems (the badge is not user content: written in the source language and translated by i18n.js like any other text)
    this.fillBpmCell(el, t);
    el.setAttribute("aria-label", this.rowLabel(t));
  }
  /** the sentence screen readers say: title, artist, BPM (or "waiting" and the like), off-beat, now playing */
  rowLabel(t) {
    const parts = [t.title];
    if (t.fresh) parts.push(tr("New"));
    if (t.artist || t.dir) parts.push(t.artist || t.dir);
    parts.push(t.unplayable ? tr("Unable to play") : t.bpm ? `${this.nowBar.fmt1(t.bpm)} BPM` : tr(this.beats.noBpm(t) ? "Not detected" : t.status === "analyzing" ? "Measuring…" : "Queued"));
    if (t.bpm > 0 && this.beats.halfOn(t)) parts.push(tr("Off-beat"));
    if (this.loader.current === t) parts.push(tr("Now Playing"));
    return parts.join(", ");
  }
  /** a row's BPM cell. The reason an analysis failed is free text (it can come from the folder's library file), so it is set as an attribute and never as markup */
  fillBpmCell(el, t) {
    const cell = el.querySelector(".t-bpm");
    cell.innerHTML = this.bpmCell(t);
    const fail = cell.querySelector(".fail");
    if (fail && t.error && !t.unplayable) fail.setAttribute("title", String(t.error));
  }
  bpmCell(t) {
    if (t.unplayable) return `<span class="fail unplayable">Unable to play</span>`;
    if (!t.bpm && this.beats.noBpm(t)) return `<span class="fail">— BPM</span>`;
    if (!t.bpm) return `<span class="pending">${t.status === "analyzing" ? "Measuring…" : "Queued"}</span>`;
    const p = engineParams(t, this.settings);
    // shifted by half a beat by the half-beat fix: marked before the number (no song has this while the half-beat fix is off in settings)
    const hb = this.beats.halfOn(t) ? `<span class="hb" title="${this.beats.beatOf(t).half != null ? "The beat grid of this song was shifted by half a beat manually" : "The beat grid of this song was shifted by half a beat (Off-Beat Correction)"}">Off-beat</span>` : "";
    if (this.settings.sync && p.lock) return `${hb}<b>${this.nowBar.fmt1(t.bpm)}</b><span class="ratio">×${p.lock.ratio.toFixed(2)}${p.lock.fold !== 1 ? (p.lock.fold > 1 ? " ½×" : " 2×") : ""}</span>`;
    return `${hb}<b>${this.nowBar.fmt1(t.bpm)}</b> BPM`;
  }
  highlightCurrent(follow = true) {
    // Only two rows change: the one that was highlighted and the one that should be now. Changing the classes and screen-reader labels of the whole list (hundreds of rows) on every song change,
    // followed right away by a position query (scrollIntoView), would re-lay out the whole list on the spot and make song changes stutter
    const el = this.loader.current ? this.#rows.get(this.loader.current) || null : null;
    for (const old of this.listEl.querySelectorAll(".track.current")) {
      if (old === el) continue;
      old.classList.remove("current"); old.removeAttribute("aria-current");
      const t = [...this.#rows].find(([, r]) => r === old); if (t) old.setAttribute("aria-label", this.rowLabel(t[0]));
    }
    if (el && !el.classList.contains("current")) { el.classList.add("current"); el.setAttribute("aria-current", "true"); el.setAttribute("aria-label", this.rowLabel(this.loader.current)); }
    // the song playing: bouncing bars over its cover
    if (!el) { this.#eq.remove(); return; }
    if (this.#eq.parentNode !== el.querySelector(".thumb")) {
      el.querySelector(".thumb").appendChild(this.#eq);
      // scroll only if the new song is out of view; on the next frame (merged with the layout this frame does anyway, rather than forcing another one)
      if (follow) requestAnimationFrame(() => { if (this.loader.current && this.#rows.get(this.loader.current) === el) this.scrollRowTo(el, "nearest"); });
    }
  }
  rerenderBpmCells() { for (const [t, el] of this.#rows) this.fillBpmCell(el, t); }
  updateLibInfo() {
    const s = this.lib.stats;
    const text = !s.total ? "No songs added" : `${plural(s.total, "song")}${s.left ? ` · BPM ${s.done + s.failed}/${s.total}` : ""}`;
    $("libInfo").textContent = text;
    const part = s.total && (this.filtering() || (this.folderMode() && this.hereDir() !== this.libRoot()));       // only part is shown (search / filter / inside a subfolder)
    $("listInfo").textContent = part ? `${this.#rows.size} / ${s.total} songs` : "";
    // The list header only takes space when it has something to say: analysing ("Analysing… 12/61"), or only part shown ("19 / 436 songs");
    // normally collapsed, taking no row. Collapsing / expanding transitions the height, and the songs below move up / down smoothly
    const scanning = s.total > 0 && s.left > 0;
    this.renderScan(s);
    const headOn = !!(scanning || (part && s.total) || this.scanHide);
    $("listHead").classList.toggle("shown", headOn);
    $("listHead").classList.toggle("pinned", scanning);                       // analysing: pinned to the top of the list (see styles/list.css)
    $("listHead").setAttribute("aria-hidden", String(!headOn));                 // collapsed: screen readers should not read it either
    const back = this.picker.libSource === "files" && this.picker.lastDirName && !this.picker.lastDirGone;
    $("reopenFolder").hidden = !back;
    if (back) $("reopenFolder").textContent = `Back to “${this.picker.lastDirName}”`;
  }
  /** the left of the header: an "Analysing… measured/total" progress capsule while songs remain to be measured; when done the progress fills, fades, and is replaced by "n songs" */
  renderScan(s) {
    const el = $("scan"), done = s.done + s.failed, on = s.total > 0 && s.left > 0;
    const show = (n) => { $("scanNum").textContent = `${n}/${s.total}`; el.setAttribute("aria-valuemax", s.total); el.setAttribute("aria-valuenow", n); };
    if (on) {
      clearTimeout(this.scanHide); this.scanHide = 0;
      el.classList.remove("leaving"); el.hidden = false; $("listInfo").hidden = true;
      show(done);
    } else if (!s.total) {
      clearTimeout(this.scanHide); this.scanHide = 0; el.hidden = true; el.classList.remove("leaving"); $("listInfo").hidden = false;
    } else if (!el.hidden && !this.scanHide) {
      show(s.total); el.classList.add("leaving");
      this.scanHide = setTimeout(() => { this.scanHide = 0; el.hidden = true; el.classList.remove("leaving"); $("listInfo").hidden = false; this.updateLibInfo(); }, 750);
    }
  }
  /** the "Files" button (L on the keyboard): expand / collapse the full-screen list */
  toggleListMode() { haptic("light"); this.setListMode(!document.body.classList.contains("list-mode")); }
  setListMode(on) {
    if (on && (!this.lib.tracks.length || this.WIDE.matches)) return;
    if (on && this.detailView.detailOpen()) this.detailView.setDetail(false);
    // the top part's height transitions from "its actual height" to 0 (or back): CSS cannot transition between auto and 0, so it is measured and written in pixels
    const head = $("head"), was = document.body.classList.contains("list-mode"), pad = parseFloat(getComputedStyle(head).paddingTop) || 0, tall = head.firstElementChild.offsetHeight;
    clearTimeout(this.headTimer);
    head.style.setProperty("--head-h", `${tall}px`);              // how far the top part's content slides up (used in CSS)
    if (on !== was && !this.WIDE.matches) {
      head.style.height = `${on ? tall + pad : pad}px`;                // the shell's height includes the padding above it (see --head-pt in styles/layout.css)
      void head.offsetHeight;                                   // let the starting point take effect first
    }
    document.body.classList.toggle("list-mode", on);
    if (on !== was && !this.WIDE.matches) {
      if (on) head.style.height = "";                           // hand it to CSS's height: 0
      else { head.style.height = `${tall + pad}px`; this.headTimer = setTimeout(() => { head.style.height = ""; }, 560); }   // after expanding, go back to automatic height
    } else head.style.height = "";
    head.inert = on; $("listTools").inert = !on && !this.WIDE.matches;
    // the round "Files" button and its copy in the slim strip (small phones, detail view) say the same: a downward arrow while the list is expanded
    for (const [btn, label, icon] of [["listBtn", "listLabel", "listIcon"], ["miniFiles", "miniListLabel", "miniListIcon"]]) {
      $(btn).setAttribute("aria-pressed", String(on));
      $(btn).setAttribute("aria-label", on ? "Collapse list" : "Expand list");
      $(label).textContent = on ? "Close" : "Files";
      $(icon).setAttribute("d", on ? "M5 9l7 7 7-7" : this.filesIcon);
    }
    if (this.panel.quickIsOpen()) this.panel.closeQuick();
    this.closeSortMenu();
    if (!on) $("search").blur();
    requestAnimationFrame(() => { const el = this.loader.current && this.#rows.get(this.loader.current); if (el) this.scrollRowTo(el, "center"); });
  }
  scheduleRelist(ms = 250) { clearTimeout(this.relistTimer); this.relistTimer = setTimeout(() => { this.queue.resort(); this.renderList(); }, ms); }
  /** list again after search / filter, the results floating up from below (see rows-up in styles/list.css) */
  relistFiltered() {
    this.stopListScroll();
    this.renderList();
    this.listEl.scrollTop = 0;
    let i = 0; for (const el of this.listEl.querySelectorAll(".track")) { if (i > 12) break; el.style.setProperty("--i", i++); }
    this.listEl.classList.remove("filter-in", "nav-in", "nav-out");
    void this.listEl.offsetWidth;
    this.listEl.classList.add("filter-in");
    clearTimeout(this.filterTimer); this.filterTimer = setTimeout(() => this.listEl.classList.remove("filter-in"), 560);
  }
  sortMenuOpen() { return this.sortMenu.classList.contains("open"); }
  openSortMenu() {
    this.renderFilters();
    const r = this.sortBtn.getBoundingClientRect();
    this.sortMenu.style.top = `${r.bottom + 8}px`; this.sortMenu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
    this.sortMenu.style.maxHeight = `${Math.max(120, window.innerHeight - r.bottom - 16)}px`;      // short screens (phones in landscape) cannot fit the whole menu: it stops at the bottom of the screen and scrolls inside
    this.sortMenu.classList.add("open"); this.sortMenu.inert = false; this.sortMenu.setAttribute("aria-hidden", "false"); this.sortBtn.setAttribute("aria-expanded", "true");
    focusInto(this.sortMenu);
  }
  closeSortMenu() { if (this.sortMenu.classList.contains("open")) focusBack(this.sortMenu); this.sortMenu.classList.remove("open"); this.sortMenu.inert = true; this.sortMenu.setAttribute("aria-hidden", "true"); this.sortBtn.setAttribute("aria-expanded", "false"); }
  /** state in the sort / filter menu; inputs = false leaves the input fields alone (typing in progress) */
  renderFilters(inputs = true) {
    for (const b of $("sortOpts").children) b.setAttribute("aria-checked", String(b.dataset.k === this.settings.sortBy));
    $("sortDesc").checked = this.settings.sortDesc;
    if (inputs) {
      $("bpmMin").value = this.#view.bpmMin ?? ""; $("bpmMax").value = this.#view.bpmMax ?? "";
    }
    this.libRoot();
    $("dirRow").hidden = !this.nested;                           // no subfolders: this switch is meaningless
    $("foldersOn").checked = this.settings.folders;
    this.sortBtn.classList.toggle("on", this.settings.sortBy !== "default" || this.settings.sortDesc || this.#view.bpmMin != null || this.#view.bpmMax != null);
    $("filterClear").disabled = !this.filtering();
  }
  /** clear search, BPM filter and the folder being viewed (a new batch of songs) */
  resetView() { this.#view.query = ""; this.#view.bpmMin = this.#view.bpmMax = this.#view.dir = null; $("search").value = ""; $("searchClear").hidden = true; }
  /** the language changed: the rows' screen-reader sentences are written again (their visible text is translated by i18n.js) */
  relabelRows() { for (const [t, el] of this.#rows) el.setAttribute("aria-label", this.rowLabel(t)); }
  /** scroll the list to the song playing (entering its folder first if it is in another) */
  revealCurrent(smooth = true) {
    const t = this.loader.current;
    if (t && !this.#rows.get(t) && this.browsing()) this.revealFolder(t);
    const el = t && this.#rows.get(t);
    if (el) this.scrollRowTo(el, "center", smooth && !matchMedia("(prefers-reduced-motion: reduce)").matches);
  }
  /** turn the list to the folder containing this song (used when it is not on the page currently drawn) */
  revealFolder(t) { this.#view.dir = t.dir === this.libRoot() ? null : t.dir; this.renderList(); }
  /** this song's row in the list (undefined if not rendered) */
  rowOf(t) { return t ? this.#rows.get(t) : undefined; }
}

TrackList.uses = ["beatPanel","beats","detailView","loader","nowBar","panel","picker","playback","queue","rowMenu","sheets","shell"];
TrackList.shares = ["lib","settings"];
