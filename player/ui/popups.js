// popups.js — small pop-ups: confirmation dialogs, the language menu, announcements for screen readers.
// Other pieces are reached as this.xxx (see part.js).
import { haptic } from "../platform/haptics.js";
import { $, focusInto, focusBack } from "./dom.js";
import { Part } from "./part.js";

export class Popups extends Part {
  boot() {
    // language: tapping this row pops up a small floating menu on the right (like a system pull-down: options with the current one ticked), which closes on choosing; the settings below are not pushed down
    this.langMenu = $("langMenu");
    $("langHead").onclick = () => { haptic("light"); this.langMenuOpen() ? this.closeLangMenu() : this.openLangMenu(); };
    for (const b of this.langMenu.querySelectorAll("[data-v]")) b.onclick = () => {
      haptic("tick");
      if (this.settings.lang !== b.dataset.v) { this.settings.lang = b.dataset.v; this.shell.saveSettings(); this.shell.applyLanguage(); }
      this.closeLangMenu();
    };
    {
      let swallow = 0;
      document.addEventListener("pointerdown", (e) => {
        if (!this.langMenuOpen() || (e.target instanceof Element && e.target.closest("#langMenu, #langHead"))) return;
        e.stopPropagation(); this.closeLangMenu(); swallow = performance.now() + 700;       // tapping outside the menu: only the menu closes, and the tap does not count (settings stay open)
      }, true);
      document.addEventListener("click", (e) => { if (performance.now() < swallow) { swallow = 0; e.stopPropagation(); e.preventDefault(); } }, true);
    }
  }
  /** have screen readers say a sentence (an invisible live region, queued politely without interrupting) */
  announce(text) { const el = $("srLive"); el.textContent = ""; setTimeout(() => { el.textContent = text; }, 60); }
  langMenuOpen() { return this.langMenu.classList.contains("open"); }
  openLangMenu() {
    const r = $("langHead").getBoundingClientRect(), w = Math.min(230, window.innerWidth - 24), h = this.langMenu.offsetHeight || 150;
    this.langMenu.style.width = `${w}px`;
    this.langMenu.style.left = "auto"; this.langMenu.style.right = `${Math.max(12, window.innerWidth - r.right + 4)}px`;
    // attached below this row; above it if there is no room below
    if (r.bottom + 6 + h <= window.innerHeight - 12) { this.langMenu.style.top = `${r.bottom + 4}px`; this.langMenu.style.bottom = "auto"; this.langMenu.style.transformOrigin = "90% 0"; }
    else { this.langMenu.style.top = "auto"; this.langMenu.style.bottom = `${Math.max(12, window.innerHeight - r.top + 4)}px`; this.langMenu.style.transformOrigin = "90% 100%"; }
    this.langMenu.classList.add("open"); this.langMenu.inert = false; this.langMenu.setAttribute("aria-hidden", "false"); $("langHead").setAttribute("aria-expanded", "true");
    focusInto(this.langMenu);
  }
  closeLangMenu() { if (!this.langMenuOpen()) return; focusBack(this.langMenu); this.langMenu.classList.remove("open"); this.langMenu.inert = true; this.langMenu.setAttribute("aria-hidden", "true"); $("langHead").setAttribute("aria-expanded", "false"); }
  // Keyboards / screen readers: the card's buttons take the focus while it is up; when it is answered the focus goes back to where it was (if that is still on the page and usable),
  // before the answer is handed over, so whatever the answer opens next can still move the focus itself
  #asker() { const a = document.activeElement; return a && a !== document.body && !$("confirm").contains(a) ? a : null; }
  #focusFrom(from) { if (from && from.isConnected && $("confirm").contains(document.activeElement)) try { from.focus({ preventScroll: true }); } catch { /* old browsers */ } }
  /** the card back to its plain two-button form (also when the next question opens before the last one finished fading out) */
  #plainConfirm() { const box = $("confirm").querySelector(".confirm-btns"); for (const b of box.querySelectorAll(".choice")) b.remove(); box.classList.remove("stack"); $("confirmYes").hidden = false; }
  /**
   * Ask which of several things to do: the same card as askConfirm, with one button per answer stacked top to bottom (the first one prominent) and "Cancel" last.
   * Returns the index of the answer, or -1 for cancel (the Cancel button, tapping outside, Escape)
   */
  askChoice(text, answers) {
    return new Promise((resolve) => {
      const el = $("confirm"), box = el.querySelector(".confirm-btns"), added = [], from = this.#asker();
      $("confirmText").textContent = text;
      clearTimeout(this.confirmTimer); el.classList.remove("closing");
      const done = (v) => {
        el.onclick = null; el.onkeydown = null; $("confirmNo").onclick = null;
        el.classList.add("closing");
        this.confirmTimer = setTimeout(() => { el.hidden = true; el.classList.remove("closing"); this.#plainConfirm(); }, 190);
        this.#focusFrom(from);
        resolve(v);
      };
      this.#plainConfirm();
      answers.forEach((label, i) => {
        const b = document.createElement("button"); b.className = i ? "btn choice" : "btn prominent choice"; b.textContent = label;
        b.onclick = () => { haptic("light"); done(i); };
        box.insertBefore(b, $("confirmNo")); added.push(b);
      });
      box.classList.add("stack"); $("confirmYes").hidden = true;
      el.hidden = false;
      $("confirmNo").onclick = () => { haptic("light"); done(-1); };
      el.onclick = (e) => { if (e.target === el) done(-1); };
      el.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Escape") done(-1); };
      added[0].focus({ preventScroll: true });
    });
  }
  /** ask before doing it. Returns whether the user chose "continue" */
  askConfirm(text, yes = "Continue") {
    return new Promise((resolve) => {
      const el = $("confirm"), from = this.#asker();
      this.#plainConfirm();
      $("confirmText").textContent = text; $("confirmYes").textContent = yes;
      // Pop up: the backdrop dims in, the card shrinks from slightly larger to its normal size while fading in (like a system alert, see panel.css).
      // Close: the result is returned at once (what follows does not wait for the animation), the card and backdrop fade out, and only then are they really hidden
      clearTimeout(this.confirmTimer); el.classList.remove("closing");
      el.hidden = false;
      const done = (v) => {
        el.onclick = null; el.onkeydown = null; $("confirmYes").onclick = null; $("confirmNo").onclick = null;
        el.classList.add("closing");
        this.confirmTimer = setTimeout(() => { el.hidden = true; el.classList.remove("closing"); }, 190);
        this.#focusFrom(from);
        resolve(v);
      };
      $("confirmYes").onclick = () => { haptic("light"); done(true); };
      $("confirmNo").onclick = () => { haptic("light"); done(false); };
      el.onclick = (e) => { if (e.target === el) done(false); };                   // tapping outside the card = cancel
      el.onkeydown = (e) => { e.stopPropagation(); if (e.key === "Escape") done(false); };
      $("confirmNo").focus({ preventScroll: true });
    });
  }
}

Popups.uses = ["shell"];
Popups.shares = ["settings"];
