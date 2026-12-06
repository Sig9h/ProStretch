// diag-page.js — the diagnostic log page in settings, and the "did not exit normally last time" prompt at launch.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { haptic } from "../platform/haptics.js";
import { t as tr } from "../platform/i18n.js";
import * as diag from "../platform/diag.js";
import { openSave } from "../platform/save.js";
import { isNative } from "../platform/native.js";
import { $ } from "./dom.js";
import { Part } from "./part.js";

export class DiagPage extends Part {
  boot() {
    // the diagnostic log page in settings (app only)
    const show = async () => { const el = $("logText"); el.textContent = await diag.readLog(); el.scrollTop = el.scrollHeight; };
    $("logRow").hidden = !isNative();
    // read once on entering this page
    new MutationObserver(() => { if (this.panel.pages.dataset.page === "log") show(); }).observe(this.panel.pages, { attributes: true, attributeFilter: ["data-page"] });
    $("logSave").onclick = async () => {
      haptic("light");
      try { const file = await openSave(`ProStretch-log-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.txt`, "text/plain"); await file.write(new TextEncoder().encode(await diag.readLog())); await file.end(); }
      catch { this.toast.islandToast("Could not save"); }
    };
    $("logClear").onclick = async () => { haptic("light"); if (!(await this.popups.askConfirm("Clear the diagnostic log?", "Clear"))) return; await diag.clearLog(); show(); };
    // the last run did not end normally: say so and ask whether to view it (not asked when the system reclaimed the app in the background, which is the system's normal way of freeing memory; that is only logged)
    diag.startSession().then(async (r) => {
      if (!r.abnormal || r.background) return;
      await new Promise((res) => setTimeout(res, 1200));       // wait for the UI to appear first
      if (await this.popups.askConfirm(`${tr(r.abnormal === "page" ? "The page was terminated unexpectedly last time. " : "The app did not exit normally last time. ")}${tr("View the diagnostic log?")}`, "View")) { this.panel.openQuick(); this.panel.goPage("log", false); }
    });
  }
}

DiagPage.uses = ["panel","popups","toast"];
DiagPage.shares = [];
