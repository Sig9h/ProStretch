// haptics.js — haptic feedback (a light buzz when a finger taps or drags past certain points).
//
// Which kind to use follows Apple's definitions in "Human Interface Guidelines · Playing haptics" (each only for its own meaning, never borrowed elsewhere):
//   selection           a control's value is changing: each step of a knob / slider, target BPM up / down, switching between a few options
//   impact              something on screen "collides" with something, together with a visible movement. Five shapes:
//     light             small, light objects: buttons, switches, tapping a song
//     medium            medium objects: starting playback, a long-press menu, expanding all settings
//     heavy             large, heavy objects (rarely used)
//     rigid             hard objects that do not give: a value hitting its end, snapping into a detent (0, ×1.00); can carry an intensity (0..1), detents lighter than ends
//     soft              soft, springy objects: panels floating up / back, the loupe appearing
//   notification        the outcome of a task: success done (export finished), warning a problem, error something failed (this song cannot play)
// The other rules are followed too: the same action always gets the same haptic; not too dense (consecutive "selection" at least 30 ms apart, only the heaviest at the same instant);
// it can be turned off (Settings → Miscellaneous → Haptic Feedback).
//
// How each platform produces it:
//   in the app (the Capacitor shell): the native plugin uses the system's three feedback kinds directly (iPhone: UISelection / UIImpact / UINotificationFeedbackGenerator,
//     with distinct shapes and intensities; Android: the system haptic constants, following the system "touch feedback" switch), see native.js.
//   Chrome on Android: navigator.vibrate, with the durations below (length only, no shape).
//   Safari on iPhone / iPad: no vibrate. Borrows the haptic of a system switch: toggling <input type="checkbox" switch> buzzes (iOS 17.4 and later),
//     so an invisible switch is placed here and clicked in code (a publicly known technique, the one the ios-haptics package used before its version 3;
//     the README of its version 0.1.5, https://unpkg.com/ios-haptics@0.1.5/README.md, reports that from iOS 26.5 a switch clicked in code no longer buzzes, only one the finger taps).
//     Only one kind, "a light tap", and it only works during a finger action.
//   computers: no vibration motor, nothing happens.
//
//   haptic("selection")        "tick" also works as an alias
//   haptic("rigid", 0.7)       the second argument is the intensity (only used by the iPhone app)
//   valueHaptic(old value, new value, { tick, detent, min, max })   which haptic to play while dragging a value, see below
import { nativeHaptic } from "./native.js";

const PATTERNS = { tick: 6, selection: 6, soft: 8, light: 10, rigid: 12, medium: 18, heavy: 26, success: [10, 45, 16], warning: [16, 70, 16], error: [14, 40, 14, 40, 22] };
const RANK = { selection: 0, soft: 1, light: 1, rigid: 2, medium: 2, heavy: 3, success: 4, warning: 4, error: 4 };
const GAP = 30;                                   // another one within this many ms: only sent if heavier than the previous one
const IOS = typeof navigator !== "undefined" && (/iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));
let label = null, enabled = true, lastAt = -1e9, lastRank = -1;

/** the switch in settings */
export function setHapticsEnabled(on) { enabled = !!on; }

function iosTick() {
  if (!label) {
    label = document.createElement("label");
    label.setAttribute("aria-hidden", "true");
    label.style.cssText = "position:fixed;left:-100px;top:-100px;width:1px;height:1px;opacity:0;pointer-events:none;overflow:hidden";
    const input = document.createElement("input");
    input.type = "checkbox"; input.setAttribute("switch", ""); input.tabIndex = -1;
    label.appendChild(input);
    document.body.appendChild(label);
  }
  label.click();
}

/** Buzz once. Returns whether it was sent (sent does not mean it buzzed: the user may have turned system haptics off) */
export function haptic(kind = "light", intensity = 1) {
  try {
    if (kind === "tick") kind = "selection";
    if (!enabled || !(kind in RANK)) return false;
    const now = typeof performance !== "undefined" ? performance.now() : Date.now(), rank = RANK[kind];
    if (now - lastAt < GAP && rank <= lastRank) return false;
    if (typeof navigator === "undefined") return false;
    let sent = false;
    if (nativeHaptic(kind, intensity)) sent = true;
    else if (typeof navigator.vibrate === "function") sent = navigator.vibrate(PATTERNS[kind]) !== false;
    else if (IOS && typeof document !== "undefined") { iosTick(); if (rank >= 2) setTimeout(iosTick, 70); sent = true; }
    if (sent) { lastAt = now; lastRank = rank; }
    return sent;
  } catch { /* blocked by the browser (no finger action, page in the background): simply no buzz */ }
  return false;
}

/**
 * Which haptic fits dragging a value (knob, slider, plus / minus) from a to b (null if none):
 *   hits its end (min / max)            → rigid, full intensity: hard, cannot go further
 *   snaps into a detent (the default)   → rigid, lighter: clicked into place
 *   passes a step (one per tick), or a fast drag skipping past the detent without stopping → selection
 * @returns {{ kind: string, intensity: number } | null}
 */
export function valueFeel(a, b, { tick = 0, detent = null, min = null, max = null } = {}) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a === b) return null;
  const eps = 1e-9;
  if ((min != null && b <= min + eps && a > min + eps) || (max != null && b >= max - eps && a < max - eps)) return { kind: "rigid", intensity: 1 };
  if (detent != null) {
    if (Math.abs(b - detent) < eps) return { kind: "rigid", intensity: 0.7 };
    if (Math.abs(a - detent) > eps && (a < detent) !== (b < detent)) return { kind: "selection", intensity: 1 };
  }
  if (tick > 0 && Math.floor(a / tick + 1e-6) !== Math.floor(b / tick + 1e-6)) return { kind: "selection", intensity: 1 };
  return null;
}
export function valueHaptic(a, b, opts) {
  const f = valueFeel(a, b, opts);
  if (f) haptic(f.kind, f.intensity);
  return f;
}

/** durations for each strength on this device (for tests) */
export const HAPTIC_PATTERNS = PATTERNS;
