// dom.js — small helpers every piece of the UI uses: finding elements by id, moving the focus into whatever pops up and back out, press-and-hold repeat on a button.
export const $ = (id) => document.getElementById(id);

// Screen readers / keyboards: a panel or menu that pops up gets the focus (on the container itself: no keyboard, no focus ring, and screen readers continue reading from there),
// and on close it goes back to the original button (if focus was still inside). Touch users see no difference at all
const focusReturn = new WeakMap();       // what popped up → the element the focus goes back to when it closes
export function focusInto(el) {
  const prev = document.activeElement;
  focusReturn.set(el, prev && prev !== document.body && !el.contains(prev) ? prev : null);
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  requestAnimationFrame(() => { if (!el.inert && !el.contains(document.activeElement)) try { el.focus({ preventScroll: true }); } catch { /* old browsers */ } });
}
export function focusBack(el) {
  const prev = focusReturn.get(el); focusReturn.delete(el);
  if (prev && prev.isConnected && (el.contains(document.activeElement) || document.activeElement === document.body)) try { prev.focus({ preventScroll: true }); } catch { /* old browsers */ }
}
/** something popped up and put the focus inside by itself (an input field): only remember where it goes back to (used by focusBack) */
export function rememberFocus(el, from) { focusReturn.set(el, from); }

/**
 * A − / + button: a click is one step; holding it repeats the step (after `delay` ms, then every `every` ms).
 * The click that arrives when a repeating hold is released is not one more step
 */
export function holdRepeat(btn, step, delay, every) {
  let timer = 0, repeatedAt = -Infinity;
  const stop = () => { clearTimeout(timer); clearInterval(timer); timer = 0; };
  btn.addEventListener("pointerdown", () => { stop(); repeatedAt = -Infinity; timer = setTimeout(() => { timer = setInterval(() => { repeatedAt = performance.now(); step(); }, every); }, delay); });
  for (const ev of ["pointerup", "pointerleave", "pointercancel"]) btn.addEventListener(ev, stop);
  btn.onclick = () => { if (performance.now() - repeatedAt < 400) { repeatedAt = -Infinity; return; } step(); };
}
