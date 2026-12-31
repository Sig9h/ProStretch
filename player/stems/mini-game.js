// mini-game.js — "Trap the Note", played while waiting for separation: a board of staggered round cells (six neighbours each), with a note in the tint colour in the middle trying to escape to the edge;
// every tap on an empty cell places a black block, then the note moves one step. Trap it so it cannot move and you win; if it reaches the edge you lose.
// These are the rules of the classic hex-board puzzle known as "Chat Noir" or "Circle the Cat"; the code and the look are ours.
// A note step: it swells, moves over, then shrinks back; as it lands the surrounding cells swell ring by ring, like ripples on water.
// Winning: the note turns green, and the ring of blocks trapping it swells and shrinks one after another, circling round and round (like a snake) until the next game / the panel closes.
// No performance cost: no canvas, no loop of its own. It only computes when you tap (one breadth-first search over 81 cells, a few microseconds),
// and everything that moves is CSS transitions and animations of scale / transform / opacity only, done by the compositor.
// The layout never changes size: all movement is scaling and translation (outside layout), and the header row has a fixed height (the same whether "Play Again" shows or not).
import { haptic } from "../platform/haptics.js";
import { t as tr } from "../platform/i18n.js";

const COLS = 9, ROWS = 9, CELL = 30, GAP = 4, STEP_X = CELL + GAP, STEP_Y = CELL - 1;      // rows overlap slightly so the round cells pack like a honeycomb
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const id = (r, c) => r * COLS + c;
/** the six neighbours of a cell (odd rows are offset half a cell to the right) */
function neighbours(i) {
  const r = Math.floor(i / COLS), c = i % COLS, odd = r & 1, out = [];
  for (const [dr, dc] of odd ? [[-1, 0], [-1, 1], [0, -1], [0, 1], [1, 0], [1, 1]] : [[-1, -1], [-1, 0], [0, -1], [0, 1], [1, -1], [1, 0]]) {
    const rr = r + dr, cc = c + dc;
    if (rr >= 0 && rr < ROWS && cc >= 0 && cc < COLS) out.push(id(rr, cc));
  }
  return out;
}
const NEIGHBOURS = Array.from({ length: ROWS * COLS }, (_, i) => neighbours(i));
const onEdge = (i) => { const r = Math.floor(i / COLS), c = i % COLS; return r === 0 || c === 0 || r === ROWS - 1 || c === COLS - 1; };
/** ring by ring outwards from from (ignoring blocks, positions only): returns [cell, ring], up to max rings */
function rings(from, max) {
  const d = new Int8Array(ROWS * COLS).fill(-1), queue = [from], out = [];
  d[from] = 0;
  for (let q = 0; q < queue.length; q++) { const i = queue[q]; if (d[i] >= max) continue; for (const n of NEIGHBOURS[i]) if (d[n] < 0) { d[n] = d[i] + 1; queue.push(n); out.push([n, d[n]]); } }
  return out;
}
const calm = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
const GROW = 110, SLIDE = 220, SHRINK = 150;                                              // a note step: swell → move → shrink back (ms)
const posOf = (i) => { const r = Math.floor(i / COLS), c = i % COLS; return [c * STEP_X + (r & 1 ? STEP_X / 2 : 0), r * STEP_Y]; };

export class MiniGame {
  /** @param {HTMLElement} host */
  constructor(host) {
    this.host = host; this.timer = 0; this.loops = [];                                     // loops: the circling animations after a win (remembered so they can be stopped)
    this.wins = 0; this.losses = 0; this.touched = 0;       // touched: when the board / "Play Again" was last tapped
    host.classList.add("mg");
    const head = el("div", "mg-head"); this.info = el("span", "mg-info"); this.info.setAttribute("role", "status");
    this.tally = el("span", "mg-tally"); this.tally.dataset.i18nSkip = "";
    this.again = el("button", "text-btn", "Play Again"); this.again.onclick = () => { haptic("light"); this.touched = performance.now(); this._start(); };
    head.append(el("span", "mg-title", "Trap the Note"), this.info, this.tally, this.again);
    this.board = el("div", "mg-board"); this.board.setAttribute("role", "group"); this.board.setAttribute("aria-label", "Trap the Note");
    const BW = COLS * STEP_X + STEP_X / 2 - GAP, BH = (ROWS - 1) * STEP_Y + CELL;
    this.board.style.width = `${BW}px`; this.board.style.height = `${BH}px`;
    // narrow screens (a 320-wide phone) cannot fit the 319-wide board: scale the whole thing down proportionally (wrapped in a box taking the scaled size; the size depends only on the panel width and does not change during play)
    this.fit = el("div", "mg-fit"); this.fit.append(this.board);
    const fit = () => { const w = this.fit.clientWidth; if (!w) return; const s = Math.min(1, w / BW); this.board.style.scale = s === 1 ? "" : String(s); this.fit.style.height = `${Math.round(BH * s)}px`; };
    this.fit.style.height = `${BH}px`;
    if (typeof ResizeObserver === "function") new ResizeObserver(fit).observe(this.fit);
    this.cells = Array.from({ length: ROWS * COLS }, (_, i) => {
      const b = el("button", "mg-cell"), [x, y] = posOf(i);
      b.style.left = `${x}px`; b.style.top = `${y}px`; b.onclick = () => this._tap(i);
      return b;
    });
    this.note = el("span", "mg-note", "♪"); this.note.dataset.i18nSkip = ""; this.note.setAttribute("aria-hidden", "true");
    this.board.append(...this.cells, this.note);
    host.append(head, this.fit);
    this._start();
  }
  /** start fresh (scores reset): called whenever a separation starts */
  reset() { this.wins = 0; this.losses = 0; this.touched = 0; this._start(); }
  /** whether someone is playing: tapped within the last 20 s */
  get playing() { return this.touched > 0 && performance.now() - this.touched < 20000; }
  /** stop the animations that keep running (the circling after a win): called on a new game and when the panel closes */
  quiet() { for (const a of this.loops) { try { a.cancel(); } catch { /* already gone */ } } this.loops = []; }
  _start() {
    clearTimeout(this.timer); this.quiet();
    this.wall = new Uint8Array(ROWS * COLS); this.over = false; this.busy = false; this.moves = 0;
    this.at = id(ROWS >> 1, COLS >> 1);
    // start with a few random blocks (8–12), never on the note
    for (let n = 8 + Math.floor(Math.random() * 5); n > 0; ) { const i = Math.floor(Math.random() * ROWS * COLS); if (i !== this.at && !this.wall[i]) { this.wall[i] = 1; n--; } }
    // the labels are source text: the page observer translates them (and again on a language switch)
    for (let i = 0; i < this.cells.length; i++) { const c = this.cells[i]; c.className = this.wall[i] ? "mg-cell wall" : "mg-cell"; c.disabled = !!this.wall[i]; c.setAttribute("aria-label", this.wall[i] ? "Block" : "Empty square"); }
    this.note.className = "mg-note"; this.board.classList.remove("won");
    for (const old of this.board.querySelectorAll(".mg-confetti")) old.remove();
    this._place(false);
    this._paint("Tap an empty square to place a block");
  }
  /** put the note on its current cell. move = it walked there: swell, move, shrink back; as it lands the surrounding cells ripple */
  _place(move) {
    const [x, y] = posOf(this.at), anim = move && !calm() && typeof this.note.animate === "function";
    this.note.classList.toggle("moving", !!anim);                  // moving: the movement transition waits until it has swollen (see the styles)
    // the position is the "translate" property, not a transform: "scale" and "rotate" are applied outside a transform, so a swelling note with its position
    // inside the transform would be flung away from the board's corner and come back
    this.note.style.translate = `${x}px ${y}px`;
    if (!anim) return;
    const total = GROW + SLIDE + SHRINK;
    this.note.animate([{ scale: 1 }, { scale: 1.3, offset: GROW / total, easing: "linear" }, { scale: 1.3, offset: (GROW + SLIDE) / total, easing: "ease-in-out" }, { scale: 1 }], { duration: total, easing: "ease-out" });
    // ripples: from the moment it lands, each ring a little later and swelling a little less (three rings)
    for (const [i, ring] of rings(this.at, 3)) {
      this.cells[i].animate([{ scale: 1 }, { scale: 1 + 0.2 / ring, offset: 0.4 }, { scale: 1 }], { duration: 460, delay: GROW + SLIDE - 40 + (ring - 1) * 90, easing: "ease-in-out" });
    }
  }
  _paint(text) { this.info.textContent = text; this.tally.textContent = `${this.wins} : ${this.losses}`; this.again.hidden = !this.over; }
  _tap(i) {
    this.touched = performance.now();
    if (this.over || this.busy || this.wall[i] || i === this.at) return;
    haptic("selection");
    this.wall[i] = 1; this.moves++;
    const c = this.cells[i]; c.classList.add("wall", "pop"); c.disabled = true; c.setAttribute("aria-label", "Block");
    this.busy = true;
    this.timer = setTimeout(() => { this.busy = false; this._run(); }, 170);      // the note moves after the block has popped up
  }
  /** a note step: towards the nearest edge (a breadth-first search for steps to the edge, picking the neighbour with the fewest, ties at random). No path to the edge left = trapped, a win on the spot */
  _run() {
    // search inwards from every empty edge cell at once: dist[i] = steps left to the edge (unreached = no way out)
    const dist = new Int16Array(ROWS * COLS).fill(-1), queue = [];
    for (let i = 0; i < dist.length; i++) if (!this.wall[i] && onEdge(i)) { dist[i] = 0; queue.push(i); }
    for (let q = 0; q < queue.length; q++) { const i = queue[q]; for (const n of NEIGHBOURS[i]) if (!this.wall[n] && dist[n] < 0) { dist[n] = dist[i] + 1; queue.push(n); } }
    const reach = NEIGHBOURS[this.at].filter((n) => !this.wall[n] && dist[n] >= 0);
    if (!reach.length) { this._win(); return; }
    const best = Math.min(...reach.map((n) => dist[n])), same = reach.filter((n) => dist[n] === best);
    this.at = same[Math.floor(Math.random() * same.length)]; this._place(true);
    if (onEdge(this.at)) { this.over = true; this.losses++; this.timer = setTimeout(() => this.note.classList.add("away"), GROW + SLIDE); this._paint("The note got away"); return; }
    this._paint("Tap an empty square to place a block");
  }
  /** the ring of blocks trapping the note, ordered around it (the blocks bordering the empty cells it cannot leave; clockwise from straight above) */
  _fence() {
    const inside = new Set([this.at]), queue = [this.at], fence = new Set();
    for (let q = 0; q < queue.length; q++) for (const n of NEIGHBOURS[queue[q]]) { if (this.wall[n]) fence.add(n); else if (!inside.has(n)) { inside.add(n); queue.push(n); } }
    let cx = 0, cy = 0;
    for (const i of inside) { const [x, y] = posOf(i); cx += x; cy += y; }
    cx /= inside.size; cy /= inside.size;
    const turn = (i) => { const [x, y] = posOf(i); return (Math.atan2(x - cx, cy - y) + Math.PI * 2) % (Math.PI * 2); };
    return [...fence].sort((a, b) => turn(a) - turn(b));
  }
  /** trapped: the note and blocks turn green, the note wiggles and fires a burst of confetti (thirty-odd pieces, each with its own CSS animation, removed when done);
   *  the ring of blocks trapping it swells and shrinks one after another, circling round and round */
  _win() {
    this.over = true; this.wins++;
    this.board.classList.add("won"); this.note.classList.add("caught"); haptic("success");
    this._paint(`${tr("Trapped")} · ${this.moves} ${tr("moves")}`);
    if (calm()) return;
    const fence = this._fence(), lap = Math.max(1200, fence.length * 110), body = Math.min(0.5, 4 / fence.length);      // time per circle; how much of a circle the "snake body" takes (about four blocks)
    if (typeof this.note.animate === "function") fence.forEach((i, k) => {
      this.loops.push(this.cells[i].animate([{ scale: 1 }, { scale: 1.3, offset: body / 2, easing: "ease-in-out" }, { scale: 1, offset: body }, { scale: 1 }],
        { duration: lap, delay: 250 + (k / fence.length) * lap, iterations: Infinity, easing: "ease-in-out" }));
    });
    const [x, y] = posOf(this.at), colours = ["var(--tint)", "var(--green)", "var(--tint2)", "var(--label)"], bits = [];
    for (let k = 0; k < 32; k++) {
      const b = el("i", "mg-confetti"), ang = Math.random() * Math.PI * 2, far = 50 + Math.random() * 110;
      b.style.left = `${x + CELL / 2}px`; b.style.top = `${y + CELL / 2}px`; b.style.background = colours[k % colours.length];
      b.style.setProperty("--dx", `${(Math.cos(ang) * far).toFixed(0)}px`); b.style.setProperty("--dy", `${(Math.sin(ang) * far - 40).toFixed(0)}px`);
      b.style.setProperty("--rot", `${Math.round(Math.random() * 720 - 360)}deg`); b.style.animationDelay = `${Math.round(Math.random() * 90)}ms`;
      bits.push(b);
    }
    this.board.append(...bits);
    this.timer = setTimeout(() => { for (const b of bits) b.remove(); }, 1500);
  }
}
