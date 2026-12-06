// number-menu.js — the small "type an exact number" menu: pops up when a knob / slider is held; type directly, tap − / + for one step, or reset to default.
// Used by the tempo knob, pitch knob, formant slider, the balance slider, and the sliders in the separation panel.
//
// Users are registered in kinds: each { title(), unit, min(), max(), get(), set(v), step(), def, keepQuick? }.
// A one-off kind (holding a slider elsewhere to type a number) uses ask(spec), with spec carrying the element the menu should point at (anchor).
//   const menu = new NumberMenu({ el, kinds, anchorOf, ownerKind, beforeOpen, haptic });
//   menu.open("speed") / menu.tap("speed") / menu.ask(spec) / menu.close() / menu.isOpen
// Also here: the two ways numbers are written all over the UI (trimNum, signed).
import { $, focusInto, focusBack, rememberFocus } from "./dom.js";

/** number: integers without decimals, otherwise at most d places (1.50 → "1.5") */
export const trimNum = (v, d = 2) => String(Math.round(v * 10 ** d) / 10 ** d);
/** number with its sign in front and its unit behind: +3st, -1.5st, 0st */
export const signed = (v, unit = "") => (v === 0 ? `0${unit}` : `${v > 0 ? "+" : ""}${v}${unit}`);

export class NumberMenu {
  /**
   * @param {object} o
   * @param {HTMLElement} o.el                               the menu itself (containing kmInput, kmTitle, kmUnit, kmMinus, kmPlus, kmOk, kmReset)
   * @param {Record<string, any>} o.kinds                    the registered kinds (see above)
   * @param {(kind: string) => HTMLElement} o.anchorOf       which element this kind's menu grows out of
   * @param {(target: Element) => string | null} o.ownerKind whether the tapped element is a kind's knob itself (yes → which kind): the menu closes, but the tap still goes to the knob
   * @param {(K: any) => void} o.beforeOpen                  about to pop up: close other menus and panels as needed
   * @param {(feel: string) => void} o.haptic
   */
  constructor({ el, kinds, anchorOf, ownerKind, beforeOpen, haptic }) {
    Object.assign(this, { el, kinds, anchorOf, ownerKind, beforeOpen, haptic });
    this.kind = null;                                     // which kind is open now (none = null)
    this.customAnchor = null;                             // the element the ask() menu points at
    this.shut = { kind: null, at: 0 };                    // which kind was just closed by "tapping the knob itself", and when (that tap does not pop the menu up again)
    this._bind();
  }
  get isOpen() { return this.el.classList.contains("open"); }
  _anchor(kind) { return kind === "custom" && this.customAnchor ? this.customAnchor : this.anchorOf(kind); }

  /** sliders elsewhere (the balance slider, the ones in the separation panel) held to type a number: borrow this menu. spec = { title, unit, min, max, step, def, get, set, anchor } */
  ask(spec) {
    this.kinds.custom = { title: () => spec.title, unit: spec.unit, min: () => spec.min, max: () => spec.max, get: spec.get, set: spec.set, step: () => spec.step || 0.01, def: spec.def, keepQuick: true };
    this.customAnchor = spec.anchor;
    this.open("custom");
  }
  open(kind, feel = "medium") {
    const K = this.kinds[kind];
    if (!K) return;
    this.beforeOpen(K);
    this.kind = kind;
    this.haptic(feel);                                      // a medium one when popped up by holding, a light one by tapping
    const input = $("kmInput"), menu = this.el;
    $("kmTitle").textContent = K.title();
    $("kmUnit").textContent = K.unit;
    input.min = K.min(); input.max = K.max();
    input.value = trimNum(K.get());
    $("kmReset").disabled = K.get() === K.def;
    this.place();
    menu.classList.add("open"); menu.inert = false; menu.setAttribute("aria-hidden", "false");
    if (matchMedia("(hover: hover) and (pointer: fine)").matches) { rememberFocus(menu, document.activeElement); input.focus(); input.select(); }      // no automatic keyboard on phones: it appears after tapping the input field
    else focusInto(menu);
  }
  /**
   * The menu sits right above the knob; when the keyboard appears (the input field was tapped) it rises above the keyboard, otherwise the keyboard covers it entirely and you cannot see what you type.
   * how much the keyboard takes: layout height − bottom of the visible part (in the iPhone app the keyboard does not change the layout height, it only shrinks visualViewport)
   */
  place(slide = false) {
    if (!this.kind) return;
    const menu = this.el;
    if (!slide) menu.style.transition = "";            // just popped up: use the menu's own pop-up animation
    const el = this._anchor(this.kind), r = el.getBoundingClientRect(), w = Math.min(330, window.innerWidth - 24);
    const vv = window.visualViewport, typing = document.activeElement === $("kmInput");
    const keyboard = vv && typing ? Math.max(0, window.innerHeight - (vv.offsetTop + vv.height)) : 0;
    menu.style.width = `${w}px`;
    // with the knobs on the side of the screen (foldables, html.side-dock): the menu sits to the left of the knob with its bottom aligned to it; placed above, it would hit the top of the screen and cover the top bar
    const beside = document.documentElement.classList.contains("side-dock") && !!el.closest(".bottom");
    menu.style.left = `${Math.max(12, beside ? r.left - w - 10 : Math.min(window.innerWidth - w - 12, r.left + r.width / 2 - w / 2))}px`; menu.style.right = "auto";
    menu.style.top = "auto"; menu.style.transformOrigin = beside ? "100% 80%" : "50% 100%";
    // the menu sits right above the knob (lower on the screen), close to the finger; it rises once the input field is tapped and the keyboard comes up.
    const bottom = `${Math.round(Math.max(12, beside ? window.innerHeight - r.bottom - 8 : window.innerHeight - r.top + 10, keyboard > 60 ? keyboard + 10 : 0))}px`;
    if (menu.style.bottom !== bottom) {
      if (slide) menu.style.transition = "bottom .3s cubic-bezier(.2, .8, .2, 1)";      // keyboard up / down: slides rather than jumps
      menu.style.bottom = bottom;
    }
    menu.classList.toggle("lifted", keyboard > 60);
  }
  close() {
    if (!this.isOpen) return;
    const menu = this.el;
    menu.style.transition = ""; focusBack(menu); menu.classList.remove("open"); menu.inert = true; menu.setAttribute("aria-hidden", "true"); $("kmInput").blur(); this.kind = null;
  }
  /** apply the typed number (clamped to the range; typed numbers are not rounded to steps) */
  apply(v) {
    if (!this.kind || !Number.isFinite(v)) return;
    const K = this.kinds[this.kind];
    K.set(Math.min(K.max(), Math.max(K.min(), v)));
    this.haptic("light");
  }
  /** a knob was tapped: pop up its menu. If the menu is open and this is the same knob, the tap closes the menu (see pointerdown in _bind) and it does not pop up again */
  tap(kind) { if (this.shut.kind === kind && performance.now() - this.shut.at < 700) return; this.open(kind, "light"); }
  /** − / + in the menu: one step (tempo 0.01, pitch by the step in settings); the menu stays open for repeated taps */
  step(dir) {
    if (!this.kind) return;
    const K = this.kinds[this.kind], step = K.step();
    K.set(Math.min(K.max(), Math.max(K.min(), Math.round((K.get() + dir * step) / step) * step)));
    $("kmInput").value = trimNum(K.get());
    $("kmReset").disabled = K.get() === K.def;
  }
  _bind() {
    const again = () => { if (this.isOpen) this.place(true); };
    if (window.visualViewport) { window.visualViewport.addEventListener("resize", again); window.visualViewport.addEventListener("scroll", again); }
    window.addEventListener("resize", again);
    // the keyboard takes a few hundred ms to come up (the first time in the simulator it stalled for a whole second), and the system does not always tell: check every 200 ms while the input field has a caret,
    // and a few more times after it goes away. Nothing moves if the position did not change
    let poll = 0;
    $("kmInput").addEventListener("focus", () => { again(); clearInterval(poll); poll = setInterval(() => { if (document.activeElement !== $("kmInput") || !this.isOpen) { clearInterval(poll); poll = 0; } again(); }, 200); });
    $("kmInput").addEventListener("blur", () => { for (const ms of [0, 120, 300, 500, 800]) setTimeout(again, ms); });
    $("kmMinus").onclick = () => this.step(-1);
    $("kmPlus").onclick = () => this.step(1);
    $("kmOk").onclick = () => { this.apply(parseFloat($("kmInput").value)); this.close(); };
    $("kmInput").onkeydown = (e) => { e.stopPropagation(); if (e.key === "Enter") $("kmOk").onclick(); else if (e.key === "Escape") this.close(); };
    $("kmReset").onclick = () => { this.apply(this.kinds[this.kind] ? this.kinds[this.kind].def : 0); this.close(); };
    let swallow = 0;
    document.addEventListener("pointerdown", (e) => {
      if (!this.isOpen || (e.target instanceof Element && e.target.closest("#" + this.el.id))) return;
      // the knob itself was tapped: the menu closes, but the tap still goes to the knob (you can carry on turning; a double tap still resets to the default)
      const owner = e.target instanceof Element ? this.ownerKind(e.target) : null;
      if (owner) { this.shut = { kind: owner, at: performance.now() }; this.close(); return; }
      e.stopPropagation(); this.close(); swallow = performance.now() + 700;
    }, true);
    document.addEventListener("click", (e) => { if (performance.now() < swallow) { swallow = 0; e.stopPropagation(); e.preventDefault(); } }, true);
  }
}
