// Reduce Transparency: browsers report it with the prefers-reduced-transparency media query; WebKit has no such query, so in the iOS app
// the native plugin reports the system setting and platform/transparency.js turns it into <html class="reduce-transparency"> and tells the glass engines
import { assert, until } from "./util.mjs";

/** the styles Reduce Transparency changes through the style sheet: the blurred background, the pinned "Analysing…" pill of the list header, the loupe's lens
 *  where the engine has not taken it over (a stand-in here: in Chrome the engine draws the real one), and glass the engine has not taken over */
const sheetLooks = (page) => page.eval(() => {
  if (!document.querySelector(".e2e-plain-glass")) document.body.append(Object.assign(document.createElement("div"), { className: "glass e2e-plain-glass" }), Object.assign(document.createElement("div"), { className: "loupe-glass e2e-plain-loupe" }));
  const head = document.querySelector("#listHead"), scan = document.querySelector("#scan"), was = [head.classList.contains("pinned"), scan.hidden];
  head.classList.add("pinned"); scan.hidden = false;      // as while analysing
  void document.body.offsetHeight;      // apply pending style changes, then jump CSS transitions (the round buttons fade their colour) to their end values
  for (const a of document.getAnimations()) if (a instanceof CSSTransition) a.finish();
  const cs = (sel) => getComputedStyle(document.querySelector(sel));
  const pill = [cs("#listHead.pinned .scan").backdropFilter, cs("#listHead.pinned .scan").backgroundColor];
  head.classList.toggle("pinned", was[0]); scan.hidden = was[1];
  return {
    ambient: cs(".ambient-img").display,
    pill,
    loupe: cs(".e2e-plain-loupe").backgroundColor,
    plain: [cs(".e2e-plain-glass").backdropFilter, cs(".e2e-plain-glass").backgroundImage, cs(".e2e-plain-glass").backgroundColor],
    knobFace: cs(".bottom .knob-face").fill,
    roundButton: cs(".bottom .menu-glyph").backgroundColor,
  };
});
/**
 * Puts window.__glass(sel) in the page: how the engine draws each piece of glass matching sel.
 * "opaque" = solid base colour, no blur, no highlights; "clear" = the usual see-through glass
 */
const addGlassProbe = (page) => page.eval(() => {
  window.__glass = (sel) => [...document.querySelectorAll(sel)].map((el) => {
    const layer = (name) => el.querySelector(`:scope > .ql-${name}`).style;
    const tint = layer("tint").background, lens = layer("lens").backdropFilter, rim = layer("rim").opacity;
    if (lens === "none" && rim === "0" && !/rgba\(/.test(tint)) return "opaque";
    if (/blur\(/.test(lens) && Number(rim) > 0 && /rgba\(/.test(tint)) return "clear";
    return `mixed: ${lens} | ${rim} | ${tint}`;
  });
});
/** every piece of glass matching sel is drawn as want (and there is at least one) */
const glassIs = (page, sel, want, what) => until(page, (sel, want) => { const l = window.__glass(sel); return l.length > 0 && l.every((x) => x === want); }, what, 8000, sel, want);

export default (test) => {
  test("Reduce Transparency in a browser: the media query makes the page opaque, nothing follows the app's setting, and the app's class gives the same styles", async ({ page, open }) => {
    await open();
    // light mode, whatever the computer is set to (the knob faces only change in light mode; a Mac that turns dark in the evening would otherwise fail this)
    const LIGHT = { name: "prefers-color-scheme", value: "light" };
    await page.cdp.send("Emulation.setEmulatedMedia", { features: [LIGHT] });
    await page.eval(() => new Promise((r) => setTimeout(r, 300)));
    await addGlassProbe(page);
    assert.equal(await page.eval(async () => (await import("/player/platform/transparency.js")).REDUCE_TRANSPARENCY), null, "outside the iOS app the native setting is not followed");
    const normal = await sheetLooks(page);
    assert.notEqual(normal.ambient, "none", "the blurred background shows normally");
    await glassIs(page, "#nowBar", "clear", "the glass is see-through normally");
    await page.cdp.send("Emulation.setEmulatedMedia", { features: [LIGHT, { name: "prefers-reduced-transparency", value: "reduce" }] });
    await until(page, () => getComputedStyle(document.querySelector(".ambient-img")).display === "none", "the media query hides the blurred background");
    await glassIs(page, "#nowBar", "opaque", "the engine makes its glass opaque by itself");
    const reduced = await sheetLooks(page);
    assert.notEqual(reduced.knobFace, normal.knobFace, "light mode: the white knob faces get a grey fill, so they show on the opaque white glass");
    assert.notEqual(reduced.roundButton, normal.roundButton, "light mode: so do the round buttons");
    assert.equal(reduced.pill[0], "none", "the pinned \"Analysing…\" pill loses its blur");
    assert.notEqual(reduced.pill[1], normal.pill[1], "and gets an opaque background");
    assert.notEqual(reduced.loupe, normal.loupe, "the loupe's lens gets an opaque background");
    assert.equal(await page.eval(() => document.documentElement.classList.contains("reduce-transparency")), false, "the media query sets no class");
    await page.cdp.send("Emulation.setEmulatedMedia", { features: [LIGHT] });
    await glassIs(page, "#nowBar", "clear", "the glass is see-through again");
    assert.deepEqual(await sheetLooks(page), normal, "everything back as before");
    await page.eval(() => document.documentElement.classList.add("reduce-transparency"));
    assert.deepEqual(await sheetLooks(page), reduced, "the class gives the same styles as the media query");
    await page.eval(() => document.documentElement.classList.remove("reduce-transparency"));
  });

  test("Reduce Transparency in the iOS app: the plugin's answer sets the class and makes the glass opaque; its change events follow the setting live", async ({ page }) => {
    // a plain page of the same site: the two modules run alone, with a stand-in for the app's native bridge that answers only reduceTransparency (a little late, like the real bridge)
    await page.goto("/player/theme-boot.js");
    await addGlassProbe(page);
    const state = (cls, glass, what) => until(page, (cls, glass) => {
      const l = window.__glass(".e2e-glass");
      return document.documentElement.classList.contains("reduce-transparency") === cls && l.length > 0 && l.every((x) => x === glass);
    }, what, 8000, cls, glass);
    const addGlass = (kind, w, h) => page.eval(async (kind, w, h) => {
      const { glassify } = await import("/player/widgets/glass.js");
      const el = Object.assign(document.createElement("div"), { className: "glass e2e-glass" });
      el.style.cssText = `width:${w}px;height:${h}px;margin:20px`;
      document.body.append(el);
      glassify(el, kind, { refractionMode: "css" });      // CSS glass, as in WebKit
    }, kind, w, h);
    await page.eval(() => {
      window.__native = { reduce: true, asked: 0 };
      window.Capacitor = {
        isNativePlatform: () => true,
        getPlatform: () => "ios",
        nativePromise: (plugin, method) => plugin === "ProStretchFolder" && method === "reduceTransparency"
          ? new Promise((resolve) => { window.__native.asked++; setTimeout(() => resolve({ reduce: window.__native.reduce }), 80); })
          : Promise.reject(new Error(`no ${plugin}.${method} here`)),
      };
    });
    await addGlass("control", 240, 64);      // loading glass.js starts transparency.js, which asks the plugin; this glass is drawn before the answer
    await state(true, "opaque", "the plugin says on: the class is set and the glass drawn earlier turns opaque");
    assert.equal(await page.eval(() => window.__native.asked), 1, "asked once at start");
    await addGlass("popover", 120, 120);
    await state(true, "opaque", "glass created while it is on is opaque from the start");
    await page.eval(() => { window.__native.reduce = false; const e = new Event("prostretchtransparency"); e.reduce = false; window.dispatchEvent(e); });
    await state(false, "clear", "turned off (the plugin's change event): the class goes and the glass is see-through again");
    await page.eval(() => { window.__native.reduce = true; const e = new Event("prostretchtransparency"); e.reduce = true; window.dispatchEvent(e); });
    await state(true, "opaque", "turned on again (change event)");
    assert.equal(await page.eval(() => window.__native.asked), 1, "changes come only as events: the plugin is not asked again");
  });
};
