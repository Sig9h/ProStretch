// layout-audit.js — the layout checks of the screen tours, and what the tours fill the player with. Runs in the page.
// Shared by the screen-size audit (audit-screens.mjs imports it into the headless page) and the iOS family check (ios-family/tour.js imports it inside the app),
// so both report the same kinds of problems in the same words.

/** song titles for a tour: short, long enough to be cut off, and in three scripts */
export const TITLES = ["Midnight Drive", "晚风小调 (Club Remix)", "A Very Long Song Title That Should Be Truncated Somewhere Around Here - Extended Club Mix", "夜の散歩道", "Blue", "Trance Anthem 138", "House Groove", "慢歌",
  "Drum and Bass Roller", "Lo-fi Beat", "Symphony No. 5", "Pop Hit", "未命名", "Outro"];
/** the synthetic songs with those titles, as T.load() of e2e/in-page.js takes them */
export const SONGS = TITLES.map((title, i) => ({ name: title + ".wav", bpm: 90 + i * 6, sec: 10 + i }));

/** install a model that has no weights, so that the separation sheet opens (it refuses to without an installed model); with fake separation on, nothing ever runs it */
export async function addStandInModel(player) {
  await player.stemsUi.stems.addModel({ id: "test", name: "Test Model", family: "scnet", stems: ["vocals", "drums", "bass", "other"], sampleRate: 44100, nfft: 4096, hop: 1024, chunk: 485100 }, new ArrayBuffer(8));
  await player.stemsUi.refreshInstalled();
}
/** stems for a song written straight into storage (a tone per stem), so the pretended separation (?fakesep=1) ends on the result page with four rows */
export async function seedStems(player, track, sec = 12) {
  const stems = player.stemsUi.stems, sr = 44100, length = sr * sec, block = sr * 5, blocks = Math.ceil(length / block), names = ["vocals", "drums", "bass", "other"];
  const d = await stems.db(), put = (store, v, k) => new Promise((res, rej) => { const r = d.transaction(store, "readwrite").objectStore(store).put(v, k); r.onsuccess = res; r.onerror = () => rej(r.error); });
  for (let k = 0; k < blocks; k++) {
    const count = Math.min(block, length - k * block), pcm = new Int16Array(count * 8);
    for (let s = 0; s < 4; s++) for (let ch = 0; ch < 2; ch++) { const o = (s * 2 + ch) * count, f = (220 * (s + 1) * 2 * Math.PI) / sr; for (let j = 0; j < count; j++) pcm[o + j] = Math.round(6000 * Math.sin((k * block + j) * f)); }
    await put("pcm", pcm, [track.key, k]);
  }
  await put("info", { model: "test", stems: names, full: true, sampleRate: sr, length, block, blocks, sec: 1, at: Date.now(), scale: 1 }, track.key);
}

/**
 * Layout problems on the screen as it is now, one line each:
 *   horizontal scroll / vertical scroll   the page itself is larger than the window
 *   off screen                            a control outside the window (and not inside a scrolling area)
 *   small tap target                      a control under 28 px on its shorter side
 *   covered                               something else is on top of a control's centre
 *   text clipped / text clipped vertically   text cut off without an ellipsis
 *   text truncated                        text cut off with an ellipsis where it should fit (buttons, segments, chips, headings, settings rows)
 *   text off screen                       text outside the window sideways
 */
export function layoutIssues() {
  const W = innerWidth, H = innerHeight, issues = [], seen = new Set();
  const name = (el) => el.tagName.toLowerCase() + (el.id ? "#" + el.id : "") + (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".") : "");
  const say = (kind, el, extra = "") => { const txt = (el.getAttribute("aria-label") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 24), k = kind + name(el) + txt; if (seen.has(k)) return; seen.add(k); issues.push(`${kind}: ${name(el)} “${txt}” ${extra}`); };
  if (document.documentElement.scrollWidth > W + 1) issues.push(`horizontal scroll: page width ${document.documentElement.scrollWidth} > ${W}`);
  if (document.documentElement.scrollHeight > H + 1) issues.push(`vertical scroll: page height ${document.documentElement.scrollHeight} > ${H}`);
  const shown = (el) => { for (let e = el; e && e !== document.documentElement; e = e.parentElement) { if (e.inert || e.hidden || e.getAttribute("aria-hidden") === "true") return false; const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden" || +cs.opacity < 0.15 || (cs.pointerEvents === "none" && e === el)) return false; } return true; };
  const scroller = (el) => { for (let e = el.parentElement; e; e = e.parentElement) { const cs = getComputedStyle(e); if (/(auto|scroll)/.test(cs.overflowY + cs.overflowX)) return e; } return null; };
  const inView = (r, box) => r.right > box.left + 2 && r.left < box.right - 2 && r.bottom > box.top + 2 && r.top < box.bottom - 2;
  for (const el of document.querySelectorAll("button, input, select, a[href], [role=slider], [role=radio], [role=switch], label.switch")) {
    if (!shown(el)) continue;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1) continue;
    const sc = scroller(el), box = sc ? sc.getBoundingClientRect() : { left: 0, top: 0, right: W, bottom: H };
    if (sc && !inView(r, box)) continue;                                   // in a scrolling area, not scrolled to yet
    if (!sc && (r.left < -1 || r.right > W + 1 || r.top < -1 || r.bottom > H + 1)) say("off screen", el, `[${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}] screen ${W}×${H}`);
    if (Math.min(r.width, r.height) < 28 && el.tagName !== "INPUT" && !el.closest(".mg-board, .km-keys")) say("small tap target", el, `${Math.round(r.width)}×${Math.round(r.height)}`);
    // covered: only judged when the control's centre is inside the window and inside its scrolling area
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    if (cx > Math.max(0, box.left) && cx < Math.min(W, box.right) && cy > Math.max(0, box.top) && cy < Math.min(H, box.bottom)) {
      const top = document.elementFromPoint(cx, cy);
      const layer = top && top.closest(".export, .menu, .confirm, .sheet-back, .quick, .tap-guard, .detail, #detail, .toast, .island");      // a panel opened over the control on purpose
      // a strip that stays put while its scrolling area moves under it (position: sticky, such as the playback strip of the stems panel): what is under it scrolls clear
      const pinned = (() => { for (let e = top; e && e !== sc; e = e.parentElement) if (getComputedStyle(e).position === "sticky") return !!sc && sc.contains(e) && !e.contains(el); return false; })();
      if (top && !pinned && !(layer && !layer.contains(el)) && !(el.contains(top) || top.contains(el) || (el.tagName === "INPUT" && top.closest("label") && top.closest("label").contains(el)))) say("covered", el, `under ${name(top)}`);
    }
  }
  for (const el of document.querySelectorAll("body *")) {
    if (!el.firstChild || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
    if (!shown(el) || el.closest(".sr-only")) continue;
    const r = el.getBoundingClientRect(); if (r.width < 1 || r.height < 1 || r.bottom < 0 || r.top > H) continue;
    const cs = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== "visible") {
      if (cs.textOverflow !== "ellipsis") say("text clipped", el, `${el.scrollWidth} > ${el.clientWidth}`);
      else if (el.closest("button, .seg, .chip, h2, .quick-title, .nav-main") && !el.closest(".track, .rm-title, .ex-song, .top")) say("text truncated", el, `${el.scrollWidth} > ${el.clientWidth}`);
    }
    if (el.scrollHeight > el.clientHeight + 2 && cs.overflowY === "hidden" && el.clientHeight > 0 && cs.whiteSpace !== "nowrap") say("text clipped vertically", el, `${el.scrollHeight} > ${el.clientHeight}`);
    if (!scroller(el) && (r.left < -1 || r.right > W + 1) && cs.position !== "fixed" && !el.closest(".ambient, .spectrum, .splash")) say("text off screen", el, `[${Math.round(r.left)}..${Math.round(r.right)}] screen width ${W}`);
  }
  return issues;
}
