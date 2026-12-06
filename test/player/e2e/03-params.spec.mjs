// tempo, pitch, BPM sync, formant: changed in the UI, the sound really follows, and it is remembered
import { assert, boot, play, state, speed, until, near, stored } from "./util.mjs";

/** hold a knob to pop up the number menu, type a number, tap "OK" */
async function typeKnob(page, knob, value) {
  await page.longPress(knob, 750);
  await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "the number menu pops up");
  await page.eval((v) => { const i = document.querySelector("#kmInput"); i.value = String(v); }, value);
  await page.click("#kmOk");
  await until(page, () => !document.querySelector("#knobMenu").classList.contains("open"), "small menu closed");
}
const openQuick = async (page) => { await page.click("#menuBtn"); await until(page, () => document.querySelector("#quick").classList.contains("open"), "settings panel open"); };

export default (test) => {
  test("tempo knob: hold and type 1.5, it plays half as fast again, the knob and settings both say 1.5", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await typeKnob(page, "#speedKnob", 1.5);
    assert.equal(await page.eval(() => window.__player.settings.speed), 1.5);
    assert.match(await page.eval(() => document.querySelector("#speedKnob").textContent), /×1\.50/);
    near((await state(page)).tempo, 1.5, 1e-6, "the tempo sent to the engine");
    await sleep(700);                                                                 // tempo glides: wait for it to settle before measuring
    near(await speed(page, 1500), 1.5, 0.12, "the actual playback speed");
    assert.equal((await stored(page)).speed, 1.5, "remembered");
  });
  test("pitch knob: hold and type +3, the engine gets 3 semitones, tempo unchanged", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await typeKnob(page, "#pitchKnob", 3);
    const s = await state(page);
    assert.equal(s.pitch, 3); near(s.tempo, 1, 1e-6, "tempo unchanged");
    assert.match(await page.eval(() => document.querySelector("#pitchKnob").textContent), /\+3/);
    near(await speed(page, 1200), 1, 0.1, "pitch shift without tempo change");
  });
  test("dragging a knob: up and right increase, down and left decrease; the same distance up / down and left / right moves the same amount", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    const pitch = () => page.eval(() => window.__player.settings.pitch);
    const reset = () => page.eval(() => { window.__player.settings.pitch = 0; document.querySelector("#pitchKnob .knob-dial").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    await page.drag("#pitchKnob", 0, -70, { steps: 14 }); await sleep(120);
    const up = await pitch(); assert(up > 0, `dragging up increases (${up})`);
    await reset(); await sleep(120);
    await page.drag("#pitchKnob", 0, 70, { steps: 14 }); await sleep(120);
    const down = await pitch(); assert(down < 0, `dragging down decreases (${down})`);
    await reset(); await sleep(120);
    await page.drag("#pitchKnob", 70, 0, { steps: 14 }); await sleep(120);
    const right = await pitch(); assert(right > 0, `dragging right increases (${right})`);
    near(up, right, 1.01, "the same distance up / down and left / right moves about the same");
    await reset(); await sleep(120);
    await page.drag("#pitchKnob", -70, 0, { steps: 14 }); await sleep(120);
    assert((await pitch()) < 0, "dragging left decreases");
    await reset();
  });
  test("arrow keys and the mouse wheel on a knob: every press or notch moves the value, one step at least, and a trackpad's stream of small moves does not race ahead", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    const r = await page.eval(async () => {
      const L = window.__player, dial = document.querySelector("#pitchKnob .knob-dial"), out = { keys: [], wheel: [] };
      const key = (k) => dial.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
      const wheel = (deltaY, deltaMode = 0) => dial.dispatchEvent(new WheelEvent("wheel", { deltaY, deltaMode, bubbles: true, cancelable: true }));
      L.settings.pitch = 0; key("Home");
      for (const k of ["ArrowUp", "ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft", "ArrowLeft", "ArrowLeft"]) { key(k); out.keys.push(L.settings.pitch); }
      key("Home"); out.home = L.settings.pitch;
      wheel(-100); out.wheel.push(L.settings.pitch);                 // a mouse: one large event per notch, up
      wheel(100); wheel(100); out.wheel.push(L.settings.pitch);      // two notches down
      key("Home");
      for (let i = 0; i < 9; i++) wheel(-3);                         // a trackpad: 27 px in small pieces is not a notch yet
      out.small = L.settings.pitch;
      wheel(-3); out.notch = L.settings.pitch;                       // 30 px: one notch
      wheel(-1, 1); out.line = L.settings.pitch;                     // a wheel that reports lines: one line is a notch
      key("Home"); out.step = L.settings.pitchStep;
      return out;
    });
    const d = r.keys.map((v, i) => v - (i ? r.keys[i - 1] : 0));
    assert(d.slice(0, 3).every((x) => x > 0) && d.slice(3).every((x) => x < 0), `up / right raise, down / left lower, every press (${r.keys.join(", ")})`);
    assert(r.keys.every((v) => Number.isInteger(Math.round(v / r.step * 1e6) / 1e6)) && Math.abs(d[0]) >= r.step, `pitch moves in whole steps of the knob (${r.step}), one at least a press (${r.keys.join(", ")})`);
    assert.equal(r.keys[r.keys.length - 1], r.keys[2] - 4 * Math.abs(d[3]), "the same step in both directions");
    assert.equal(r.home, 0, "Home: back to the default");
    assert(r.wheel[0] > 0 && r.wheel[1] === r.wheel[0] - 2 * r.wheel[0], `wheel up raises by one notch, two notches down lower by two (${r.wheel.join(", ")})`);
    assert.equal(r.small, 0, "27 px of small moves: nothing yet");
    assert(r.notch > 0 && r.notch === r.wheel[0], `the 30th pixel completes one notch, the same size as a mouse's (${r.notch})`);
    assert(r.line > r.notch, "a line-based wheel: one line, one notch");
  });
  test("a knob drag whose release misses the knob (capture lost, released outside it): it does not keep dragging, and the mouse passing over the knob again does nothing", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    const pitch = () => page.eval(() => window.__player.settings.pitch);
    const c = await page.center("#pitchKnob");
    await page.mouse("mouseMoved", c.x, c.y); await page.mouse("mousePressed", c.x, c.y);
    for (let i = 1; i <= 6; i++) { await page.mouse("mouseMoved", c.x + i * 8, c.y); await sleep(20); }
    const during = await pitch(); assert(during > 0, "changes while dragging");
    // drop the capture, then release outside the knob
    await page.eval(() => { const d = document.querySelector("#pitchKnob .knob-dial"); try { d.releasePointerCapture(1); } catch {} });
    await page.mouse("mouseMoved", c.x + 60, c.y - 200); await sleep(30);
    const moved = await pitch();
    await page.mouse("mouseReleased", c.x + 60, c.y - 200); await sleep(60);
    // nothing pressed, the mouse wanders back over the knob
    for (let i = 0; i <= 8; i++) { await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: c.x - 30 + i * 8, y: c.y, button: "none", buttons: 0 }); await sleep(20); }
    assert.equal(await pitch(), moved, "after release, the mouse passing over the knob no longer changes the value");
    assert(!(await page.eval(() => document.querySelector("#pitchKnob").classList.contains("active"))), "the knob no longer looks pressed");
    await page.eval(() => document.querySelector("#pitchKnob .knob-dial").dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })));
  });
  test("− / + and reset in the small menu", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.longPress("#speedKnob", 750);
    await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "the small menu pops up");
    await page.click("#kmPlus"); await page.click("#kmPlus"); await page.click("#kmMinus");
    const mid = await page.eval(() => window.__player.settings.speed);
    assert.ok(mid > 1 && mid < 1.1, `after two pluses and one minus, a little above 1 (${mid})`);
    await page.click("#kmReset");
    await until(page, () => !document.querySelector("#knobMenu").classList.contains("open"), "small menu closed");
    assert.equal(await page.eval(() => window.__player.settings.speed), 1, "reset = 1");
  });
  test("dragging the tempo knob: the value follows, and stays where it was dragged after release", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await page.drag("#speedKnob", 70, 0, { steps: 12 });                             // the knob is dragged sideways
    const up = await page.eval(() => window.__player.settings.speed);
    await page.drag("#speedKnob", -140, 0, { steps: 12 });
    const down = await page.eval(() => window.__player.settings.speed);
    assert.ok(up > 1, `dragging right speeds up (${up})`); assert.ok(down < up, `dragging left slows down (${up} → ${down})`);
    assert.match(await page.eval(() => document.querySelector("#speedKnob").textContent), new RegExp("×" + down.toFixed(2).replace(".", "\\.")));
  });
  test("double-tapping a knob: back to the default", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx);
    await typeKnob(page, "#pitchKnob", 5);
    await page.click("#pitchKnob"); await sleep(80); await page.click("#pitchKnob");
    await until(page, () => window.__player.settings.pitch === 0, "pitch back to 0");
  });
  test("tempo and pitch survive a reload", async (ctx) => {
    const { page, open } = ctx;
    await boot(ctx);
    await typeKnob(page, "#speedKnob", 0.8);
    await typeKnob(page, "#pitchKnob", -2);
    await open();
    const s = await page.eval(() => ({ speed: window.__player.settings.speed, pitch: window.__player.settings.pitch, sk: document.querySelector("#speedKnob").textContent, pk: document.querySelector("#pitchKnob").textContent }));
    assert.equal(s.speed, 0.8); assert.equal(s.pitch, -2);
    assert.match(s.sk, /×0\.80/); assert.match(s.pk, /−2/);
  });
  test("BPM sync: once on, every song plays at the target BPM (a 120 song synced to 150 = 1.25×)", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await play(page, "a120");
    await openQuick(page);
    await page.eval(() => { const L = window.__player; L.settings.targetBpm = 150; });
    await page.click("label.toggle:has(#sync)");
    await until(page, () => window.__player.settings.sync === true, "sync on");
    await page.eval(() => { const b = document.querySelector("#bpm"); b.value = "150"; b.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(page, () => Math.abs(window.__player.player.params.tempo - 1.25) < 1e-3, "tempo becomes 1.25×");
    near(await speed(page, 1500), 1.25, 0.12, "the actual playback speed");
    assert.match(await page.eval(() => document.querySelector("#bpmBadge").textContent), /150/);
    // switch to a song at 100: synced to 150 = 1.5×
    await page.eval(() => window.__player.playTrack(T.track("b100")));
    await until(page, () => window.__player.current.title === "b100" && Math.abs(window.__player.player.params.tempo - 1.5) < 1e-3, "the new ratio after changing songs");
  });
  test("BPM sync − / +: the target changes by 1 at a time", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await openQuick(page);
    await page.click("label.toggle:has(#sync)");
    await until(page, () => window.__player.settings.sync === true, "sync on");
    const a = await page.eval(() => window.__player.settings.targetBpm);
    await page.click("#bpmUp"); await page.click("#bpmUp"); await page.click("#bpmDown");
    assert.equal(await page.eval(() => window.__player.settings.targetBpm), Math.round(a) + 1);
    assert.equal((await stored(page)).sync, true);
  });
  test("BPM sync + held down: the target keeps climbing, and letting go adds nothing more", async (ctx) => {
    const { page, sleep } = ctx;
    await boot(ctx, { analyze: true });
    await openQuick(page);
    await page.click("label.toggle:has(#sync)");
    await until(page, () => window.__player.settings.sync === true, "sync on");
    const a = await page.eval(() => { const L = window.__player; document.querySelector("#bpmUp").addEventListener("pointerup", () => { window.__atRelease = L.settings.targetBpm; }, true); return L.settings.targetBpm; });
    await page.click("#bpmUp", { hold: 1000 });
    await sleep(300);
    const r = await page.eval(() => ({ atRelease: window.__atRelease, after: window.__player.settings.targetBpm }));
    assert.ok(r.atRelease >= a + 3, `held for a second: several steps (${a} → ${r.atRelease})`);
    assert.equal(r.after, r.atRelease, "the click that ends the hold is not one more step");
    await page.click("#bpmUp");
    assert.equal(await page.eval(() => window.__player.settings.targetBpm), r.after + 1, "a plain tap afterwards is one step again");
  });
  test("with sync on, the tempo knob multiplies on top of the sync", async (ctx) => {
    const { page } = ctx;
    await boot(ctx, { analyze: true });
    await page.eval(() => { const L = window.__player; L.settings.sync = true; L.settings.targetBpm = 120; });
    await play(page, "b100");
    near((await state(page)).tempo, 1.2, 1e-3, "100 → 120");
    await typeKnob(page, "#speedKnob", 1.5);
    near((await state(page)).tempo, 1.8, 1e-3, "multiplied by 1.5 again");
  });
  test("formant: on and set to +4, the engine gets it; off, it does nothing", async (ctx) => {
    const { page } = ctx;
    await boot(ctx);
    await play(page, "a120");
    await openQuick(page);
    await page.eval(() => { const c = document.querySelector("#formantOn"); if (!c.checked) c.click(); });
    await until(page, () => window.__player.settings.formantOn === true, "formant on");
    await page.longPress("#formant", 750);
    await until(page, () => document.querySelector("#knobMenu").classList.contains("open"), "the formant number menu");
    await page.eval(() => { document.querySelector("#kmInput").value = "4"; });
    await page.click("#kmOk");
    await until(page, () => window.__player.settings.formant === 4, "set to 4");
    const p = await page.eval(() => ({ ...window.__player.player.params }));
    assert.equal(p.formantEnabled, true); assert.equal(p.formantSt ?? p.formantSemitones, 4, "engine parameters: " + JSON.stringify(p));
    await page.eval(() => document.querySelector("#formantOn").click());
    await until(page, () => window.__player.player.params.formantEnabled === false, "off: the engine no longer does formants");
  });
};
