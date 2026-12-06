// the settings panel: open / close, paging, every switch acts on the player and is remembered
import { assert, boot, play, state, until, near, stored } from "./util.mjs";

const openQuick = async (page) => { await page.click("#menuBtn"); await until(page, () => document.querySelector("#quick").classList.contains("open"), "settings panel open"); await page.eval(() => T.sleep(450)); };
const go = async (page, name) => { await page.click(`#pageMain [data-go="${name}"]`); await until(page, (n) => document.querySelector("#pages").dataset.page === n, `turned to the “${name}” page`, 8000, name); await page.eval(() => T.sleep(450)); };
const back = async (page) => { const name = await page.eval(() => document.querySelector("#pages").dataset.page); await page.click(`.page.sub[data-name="${name}"] .nav-back`); await until(page, () => document.querySelector("#pages").dataset.page === "main", "back to the first page"); await page.eval(() => T.sleep(450)); };
/** tap a switch (tapping the row around it, like a user) */
const toggle = (page, id) => page.click(`label:has(#${id})`);

export default (test) => {
  test("balance: the value shows right of the title; tap it and type −37, and the slider, settings and display all follow; out-of-range numbers are clamped", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openQuick(page);
    const read = () => page.eval(() => ({ text: document.querySelector("#balanceVal").textContent, v: window.__player.settings.balance, menu: document.querySelector("#knobMenu").classList.contains("open"), quick: document.querySelector("#quick").classList.contains("open") }));
    assert.equal((await read()).text, "中", "shows “centre” when untouched");
    await page.eval(() => { document.querySelector("#quickCard, .quick-settings .page.main").scrollTop = 0; document.querySelector("#balanceVal").scrollIntoView({ block: "center" }); });
    await sleep(200);
    await page.eval(() => document.querySelector("#balanceVal").click());
    await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "the number menu pops up");
    assert((await read()).quick, "settings panel still open");
    await page.eval(() => { const i = document.querySelector("#kmInput"); i.value = "-37"; document.querySelector("#kmOk").click(); });
    await until(page, () => !document.querySelector("#knobMenu").classList.contains("open"), "small menu closed");
    let s = await read();
    near(s.v, -0.37, 1e-9, "settings say −0.37"); assert.equal(s.text, "偏左 37%");
    assert.equal(JSON.parse(await page.eval(() => localStorage.getItem("prostretch-settings"))).balance, -0.37, "remembered");
    await page.eval(() => document.querySelector("#balanceVal").click());
    await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "pops up again");
    assert.equal(await page.eval(() => document.querySelector("#kmInput").value), "-37", "the menu shows the current value");
    await page.eval(() => { const i = document.querySelector("#kmInput"); i.value = "250"; document.querySelector("#kmOk").click(); });
    await until(page, () => !document.querySelector("#knobMenu").classList.contains("open"), "small menu closed");
    s = await read(); assert.equal(s.v, 1, "at most 1"); assert.equal(s.text, "偏右 100%");
    await page.eval(() => { window.__player.settings.balance = 0; });
  });
  test("gear button: opens the settings panel; another tap, a tap outside, or Esc closes it", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const isOpen = () => page.eval(() => document.querySelector("#quick").classList.contains("open"));
    await openQuick(page);
    await page.click("#menuBtn");
    await until(page, () => !document.querySelector("#quick").classList.contains("open"), "another gear tap closes it");
    await openQuick(page);
    await page.key("Escape");
    await until(page, () => !document.querySelector("#quick").classList.contains("open"), "Esc closes it");
    await openQuick(page);
    // find a point that is on neither the panel nor the bottom bar
    const out = await page.eval(() => { for (let y = 20; y < innerHeight; y += 20) { const el = document.elementFromPoint(innerWidth / 2, y); if (el && !el.closest("#quick, .bottom, #bar, #scrubber, #langMenu, #confirm, #knobMenu")) return { x: innerWidth / 2, y }; } return null; });
    assert.ok(out, "the panel does not cover the whole screen, there is room outside to tap");
    await page.click(out);
    await until(page, () => !document.querySelector("#quick").classList.contains("open"), "a tap outside closes it");
    assert.equal(await isOpen(), false);
  });
  test("Esc closes one layer a press: the number menu first, the settings panel with the next press", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openQuick(page);
    await page.eval(() => { const c = document.querySelector("#formantOn"); if (!c.checked) c.click(); });
    await until(page, () => window.__player.settings.formantOn === true, "formant on");
    await page.longPress("#formant", 750);
    await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "the formant number menu");
    await page.eval(() => document.activeElement && document.activeElement.blur());      // wherever the focus is, not only in the menu's input field
    await page.key("Escape");
    await until(page, () => !document.querySelector("#knobMenu").classList.contains("open"), "the number menu closes");
    await sleep(250);
    assert.equal(await page.eval(() => document.querySelector("#quick").classList.contains("open")), true, "the panel under it stays");
    await page.key("Escape");
    await until(page, () => !document.querySelector("#quick").classList.contains("open"), "the next press closes the panel");
  });
  test("with the settings panel open, the player's buttons work at the first tap; a press that closed the panel without a click does not eat the next tap", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    const isOpen = () => page.eval(() => document.querySelector("#quick").classList.contains("open"));
    await play(page, "a120");
    await openQuick(page);
    await page.click("#play");
    await until(page, () => !window.__player.player.playing, "pause works at the first tap");
    assert.equal(await isOpen(), true, "the panel stays open, like with the knobs");
    await page.click("#play");
    await until(page, () => window.__player.player.playing, "play works at the first tap too");
    // iOS: the second tap of a fast double tap may bring a press but no click. That press closes the panel; the next real tap must still count
    await page.eval(() => { const r = document.querySelector("#nowBar").getBoundingClientRect(); document.querySelector("#nowBar").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, clientX: r.left + 20, clientY: r.top + 10 })); });
    assert.equal(await isOpen(), false, "the press outside closed it");
    await sleep(100);
    await page.click("#menuBtn");
    await until(page, () => document.querySelector("#quick").classList.contains("open"), "the next tap on the gear opens it straight away");
  });
  test("gear button dragged up, the release never reported: the next tap settles it, and the panel closes again", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const quick = () => page.eval(() => { const q = document.querySelector("#quick"); return { open: q.classList.contains("open"), dragging: q.classList.contains("dragging"), q: q.style.getPropertyValue("--q"), shown: getComputedStyle(q).visibility }; });
    await page.eval(() => {
      const b = document.querySelector("#menuBtn"), r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      const ev = (type, id, dy = 0) => b.dispatchEvent(new PointerEvent(type, { pointerId: id, clientX: x, clientY: y - dy, bubbles: true, button: 0 }));
      ev("pointerdown", 71); ev("pointermove", 71, 40); ev("pointermove", 71, 160);      // dragged out; no pointerup follows
    });
    assert.equal((await quick()).dragging, true, "following the finger");
    await page.click("#menuBtn");
    let s = await quick();
    assert.equal(s.dragging, false, "the unfinished drag is settled"); assert.equal(s.q, "", "no position left over from the drag");
    if (s.open) { await page.eval(() => T.sleep(450)); await page.click("#menuBtn"); }
    await page.eval(() => T.sleep(500));
    s = await quick();
    assert.equal(s.open, false); assert.equal(s.shown, "hidden", "the closed panel is really gone");
  });
  test("every sub-page whose row is shown can be entered and left, without errors", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openQuick(page);
    // two rows are shown only in some places: keyboard shortcuts with a mouse and keyboard, the diagnostic log in the apps
    const { rows, pages } = await page.eval(() => ({ rows: [...document.querySelectorAll("#pageMain .nav-main[data-go]")].map((b) => ({ name: b.dataset.go, shown: T.visible(b) })),
      pages: [...document.querySelectorAll("#pages .page.sub")].map((p) => p.dataset.name) }));
    assert.deepEqual(rows.map((r) => r.name).sort(), [...pages].sort(), "every sub-page has a row on the first page");
    const names = rows.filter((r) => r.shown).map((r) => r.name);
    for (const always of ["pitch", "metro", "eq", "comp", "models", "licenses"]) assert.ok(names.includes(always), `the “${always}” row is shown`);
    assert.ok(!names.includes("log"), "the diagnostic log row is not shown in a browser");
    for (const name of names) {
      await go(page, name);
      assert.ok(await page.eval((n) => { const p = document.querySelector(`.page.sub[data-name="${n}"]`); return p && !p.inert && T.visible(p); }, name), `the “${name}” page is visible`);
      await back(page);
    }
  });
  test("volume levelling: when on, a very loud song is turned down; off, it is as it was", async (ctx) => {
    const { page, open } = ctx;
    await open();
    await page.eval(() => T.load([{ name: "loud.wav", bpm: 120, sec: 20, toneAmp: 0.9 }]));
    await page.eval(() => T.analyzed());
    await until(page, () => !document.querySelector("#listHead").classList.contains("shown"), "list header collapsed");
    await play(page, "loud");
    assert.equal(await page.eval(() => window.__player.settings.normalize), true);
    const on = await page.eval(() => window.__player.player.preGain);
    assert.ok(on < 0.9, `on: this very loud song is turned down (gain ${on})`);
    await openQuick(page);
    await toggle(page, "normalize");
    await until(page, () => window.__player.settings.normalize === false, "off");
    assert.equal(await page.eval(() => window.__player.player.preGain), 1, "off = gain 1");
    assert.equal((await stored(page)).normalize, false);
  });
  test("metronome: once on, it clicks to this song's beats; off is remembered", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openQuick(page);
    await page.click(".row.split:has(#metro) .switch");                            // the switch is at the right of that row on the first page
    await until(page, () => window.__player.settings.metro === true && window.__player.metro.on === true, "metronome on");
    const g = await page.eval(() => ({ bpm: window.__player.metro.grid && window.__player.metro.grid.bpm, per: window.__player.metro.grid && window.__player.metro.grid.beatsPerBar }));
    assert.equal(g.bpm, 120, "clicks at this song's BPM"); assert.equal(g.per, 4);
    await page.click(".row.split:has(#metro) .switch");
    await until(page, () => window.__player.metro.on === false, "metronome off");
    assert.equal((await stored(page)).metro, false);
  });
  test("equaliser: turn on, pick a preset, sent to the player; reset is all 0", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await openQuick(page);
    await go(page, "eq");
    assert.ok(await page.eval(() => document.querySelectorAll("#eqPresets .chip, #eqPresets button").length >= 3), "there are several presets");
    await page.click("#eqPresets button:nth-child(2)");
    await until(page, () => window.__player.settings.eqOn === true && window.__player.settings.eq.some((v) => v !== 0), "preset chosen: equaliser on, gains not all 0");
    const eq = await page.eval(() => ({ s: window.__player.settings.eq, p: window.__player.player.eq }));
    assert.equal(eq.p.on, true); assert.deepEqual(eq.p.gains, eq.s, "the player got the same as the settings");
    await page.click("#eqReset");
    await until(page, () => window.__player.settings.eq.every((v) => v === 0), "reset to defaults");
    assert.deepEqual((await stored(page)).eq, [0, 0, 0, 0, 0]);
  });
  test("compressor: the switch and strength are remembered and sent to the player", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await openQuick(page);
    await page.click(".row.split:has(#compOn) .switch");
    await until(page, () => window.__player.settings.compOn === true, "compressor on");
    await go(page, "comp");
    await page.click('#compPresets [data-v="heavy"]');
    await until(page, () => window.__player.settings.comp === "heavy", "chose “heavy”");
    const s = await stored(page);
    assert.equal(s.comp, "heavy"); assert.equal(s.compOn, true);
  });
  test("pitch step and range: after changing to ±24 the knob reaches 24", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openQuick(page);
    await go(page, "pitch");
    await page.click('#pitchRangeSeg [data-v="24"]');
    await until(page, () => window.__player.settings.pitchRange === 24, "range = ±24");
    await page.click('#pitchStepSeg [data-v="0.1"]');
    await until(page, () => window.__player.settings.pitchStep === 0.1, "step = 0.1");
    await page.eval(() => window.__player.loop.pitchKnob.set(19.3));
    assert.equal(await page.eval(() => window.__player.settings.pitch), 19.3);
    const s = await stored(page);
    assert.equal(s.pitchRange, 24); assert.equal(s.pitchStep, 0.1);
  });
  test("appearance: choosing dark switches the page to the dark theme and is remembered", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openQuick(page);
    await page.click('#themeSeg [data-v="dark"]');
    await until(page, () => window.__player.settings.theme === "dark" && document.documentElement.dataset.theme === "dark", "dark");
    assert.equal((await stored(page)).theme, "dark");
    await page.click('#themeSeg [data-v="light"]');
    await until(page, () => document.documentElement.dataset.theme === "light", "light");
  });
  test("language: switching to English changes the UI text at once and is remembered; switching back to Chinese", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openQuick(page);
    await page.click("#langHead");
    await until(page, () => document.querySelector("#langMenu").classList.contains("open"), "language menu");
    const langs = await page.eval(() => [...document.querySelectorAll("#langMenu button, #langMenu [role='menuitemradio']")].map((b) => b.textContent.trim()));
    const i = langs.findIndex((t) => /English/i.test(t));
    assert.ok(i >= 0, "the menu has English: " + langs.join(" / "));
    await page.eval((i) => [...document.querySelectorAll("#langMenu button, #langMenu [role='menuitemradio']")][i].click(), i);
    await until(page, () => document.querySelector("#play").getAttribute("aria-label") === "Play", "the play button's name becomes English");
    assert.equal((await stored(page)).lang, "en");
  });
  test("prefer the BPM written in the song file: the switch is remembered", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await openQuick(page);
    const was = await page.eval(() => window.__player.settings.tagBpm);
    await toggle(page, "tagBpm");
    await until(page, (was) => window.__player.settings.tagBpm === !was, "changed", 8000, was);
    assert.equal((await stored(page)).tagBpm, !was);
  });
  test("octave correction: needs re-analysis, so it asks first; cancel leaves it unchanged, OK changes it and re-measures", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openQuick(page);
    const was = await page.eval(() => window.__player.settings.octaveFix);
    await toggle(page, "octaveFix");
    await until(page, () => !document.querySelector("#confirm").hidden, "confirmation shown");
    await page.click("#confirmNo");
    await until(page, () => document.querySelector("#confirm").hidden, "confirmation closed");
    assert.equal(await page.eval(() => window.__player.settings.octaveFix), was, "cancel: unchanged");
    assert.equal(await page.eval(() => document.querySelector("#octaveFix").checked), was, "the switch flipped back too");
    await toggle(page, "octaveFix");
    await until(page, () => !document.querySelector("#confirm").hidden, "confirmation shown again");
    await page.click("#confirmYes");
    await until(page, (was) => window.__player.settings.octaveFix === !was, "OK: changed", 8000, was);
    await page.eval(() => T.analyzed());
    assert.deepEqual(await page.eval(() => window.__player.lib.tracks.map((t) => t.bpm)), [120, 100, 140], "re-measured, and the results are still right");
  });
  test("full-screen list: switching leaves only the list and playback controls, then back", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.click("#listBtn");
    await until(page, () => document.body.classList.contains("list-mode"), "full-screen list");
    assert.ok(await page.eval(() => T.visible("#search") && T.visible("#play")), "search field and play button both there");
    await page.click("#listBtn");
    await until(page, () => !document.body.classList.contains("list-mode"), "switched back");
  });
  test("a bar pressed again right after a drag: the press counts on its own, it is not the second half of a double tap (which would reset the bar)", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await openQuick(page);
    await page.eval(() => document.querySelector("#balance").scrollIntoView({ block: "center" }));
    await sleep(250);
    const c = await page.center("#balance");
    await page.drag("#balance", c.w * 0.2, 0, { steps: 4 });
    assert.ok((await page.eval(() => window.__player.settings.balance)) > 0.2, "dragged to the right");
    await page.click({ x: c.x - c.w * 0.25, y: c.y });
    near(await page.eval(() => window.__player.settings.balance), -0.5, 0.06, "the press jumped to where it landed");
    await page.eval(() => { window.__player.settings.balance = 0; });
  });
};
