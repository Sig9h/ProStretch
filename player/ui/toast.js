// toast.js — a notice at the top of the screen that goes away after a second or so.
// Other pieces are reached as this.xxx (see part.js).
import { $ } from "./dom.js";
import { Part } from "./part.js";

/** the top safe area of phones with a Dynamic Island, in portrait (notch phones stop at 50) */
const ISLAND_SAFE_TOP = 54;
/** an area inside every Dynamic Island: this wide and high, its centre this far above the bottom of the top safe area */
const ISLAND_W = 80, ISLAND_H = 28, ISLAND_UP = 29.5;
/** the capsule's gap below the top safe area (overlays.css) */
const GAP = 6;

export class Toast extends Part {
  islandTimer = 0;

  /** a notice at the top centre of the screen, going away after a second or so; on a phone with a Dynamic Island it grows out of the island and returns into it */
  islandToast(text, icon = "") {
    const el = $("island");
    $("islandText").textContent = text;
    $("islandIcon").setAttribute("d", icon);
    el.classList.toggle("no-icon", !icon);
    if (!el.classList.contains("show")) {                       // already out: only the words change and it stays longer
      const safeTop = (parseFloat(getComputedStyle(el).top) || 0) - GAP;
      const w = el.offsetWidth, h = el.offsetHeight;
      const island = safeTop >= ISLAND_SAFE_TOP && w > 0;
      el.style.transition = "none";                              // the resting place is set at once, so it starts from there and not from where the last notice rested
      el.classList.toggle("from-island", island);
      if (island) {
        el.style.setProperty("--isx", String(Math.min(1, ISLAND_W / w)));
        el.style.setProperty("--isy", String(ISLAND_H / h));
        el.style.setProperty("--idy", `${-(GAP + h / 2 + ISLAND_UP)}px`);
      }
      void el.offsetWidth;
      el.style.transition = "";
      el.classList.add("show");
    }
    clearTimeout(this.islandTimer); this.islandTimer = setTimeout(() => el.classList.remove("show"), 1700);
  }
}

Toast.uses = [];
Toast.shares = [];
