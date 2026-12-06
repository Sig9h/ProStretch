// shortcuts.js — keyboard shortcuts (computers, tablets with keyboards).
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { Part } from "./part.js";

export class Shortcuts extends Part {
  boot() {
    // Space is play / pause, also while a control clicked with the mouse still holds the focus: the browser would press that control again
    // (the song row clicked a while ago starts over, the mode button changes mode). Only someone moving through the controls with Tab means the focused one
    // (html.tabbing, see shell.js), and inside an open menu, panel or sheet the keys stay with its controls. Heard before the control hears it (capture).
    let spaceTaken = false;
    document.addEventListener("keydown", (e) => {
      if (e.code !== "Space" || e.metaKey || e.ctrlKey || e.altKey || document.documentElement.classList.contains("tabbing")) return;
      const t = e.target;
      if (!(t instanceof HTMLElement) || t === document.body || t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
      if (t instanceof HTMLInputElement && t.type !== "checkbox" && t.type !== "range") return;      // typing in an input field
      if (t.closest(".license-text, .log-text") || this.layerOpen()) return;
      e.preventDefault(); e.stopPropagation(); spaceTaken = true;
      if (!e.repeat && this.lib.tracks.length) this.playback.togglePlay();
    }, true);
    // a button is pressed when the key comes up: that half is taken too
    document.addEventListener("keyup", (e) => { if (e.code === "Space" && spaceTaken) { spaceTaken = false; e.preventDefault(); e.stopPropagation(); } }, true);
    document.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      if (t instanceof HTMLInputElement && t.type !== "checkbox" && t.type !== "range") return;   // typing in an input field
      if (t instanceof HTMLInputElement && t.type === "range" && e.key.startsWith("Arrow")) return;   // sliders handle arrow keys themselves
      if ((e.code === "Space" || e.key === "Enter") && t instanceof HTMLElement && t.closest("button, input, summary, .track")) return;   // space on a button or a section heading = press it
      if ((e.code === "Space" || e.key.startsWith("Arrow")) && t instanceof HTMLElement && t.closest(".license-text, .log-text")) return;   // a focused text block scrolls with these keys
      // Escape closes whatever is on top, one layer per press: the small menus first (number, language), then a bottom sheet, then the menus and panels of the main screen
      if (e.key === "Escape") {
        if (this.tempo.knobMenuOpen()) this.tempo.closeKnobMenu();
        else if (this.popups.langMenuOpen()) this.popups.closeLangMenu();
        else if (this.sheets.dismissSheet()) { /* closed, or kept open by its own rule */ }
        else if (this.rowMenu.rowMenuOpen()) this.rowMenu.closeRowMenu();
        else if (this.trackList.sortMenuOpen()) this.trackList.closeSortMenu();
        else if (this.panel.quickIsOpen()) this.panel.closeQuick();
        else if (this.detailView.detailOpen()) this.detailView.setDetail(false);
        else if (document.body.classList.contains("list-mode")) this.trackList.setListMode(false);
        return;
      }
      if (this.sheets.sheetOpen()) return;      // the export, separate & export or batch panel is open: ignore other shortcuts for now
      if (t instanceof HTMLElement && t.closest(".knob-dial") && e.key.startsWith("Arrow")) return;   // knobs handle arrow keys themselves
      const has = this.lib.tracks.length > 0;
      let handled = true;
      if (e.code === "Space") { if (has) this.playback.togglePlay(); }
      else if (e.key === "ArrowRight" && e.shiftKey) { if (has) this.playback.playNext(); }
      else if (e.key === "ArrowLeft" && e.shiftKey) { if (has) this.playback.playPrev(); }
      else if (e.key === "ArrowRight" || e.key === "ArrowLeft") { if (this.player.length) this.playback.seekTo(Math.max(0, this.player.position + (e.key === "ArrowRight" ? 5 : -5))); }
      else if (e.key === "ArrowUp" || e.key === "ArrowDown") this.tempo.setTarget(Math.round(this.settings.targetBpm) + (e.key === "ArrowUp" ? 1 : -1));
      else if (e.key === "s" || e.key === "S") this.tempo.toggleSync();
      else if (e.key === "-" || e.key === "_") this.tempo.setSpeed(Math.round(this.settings.speed * 100 - 1) / 100);
      else if (e.key === "=" || e.key === "+") this.tempo.setSpeed(Math.round(this.settings.speed * 100 + 1) / 100);
      else if (e.key === "[") this.tempo.setPitch(Math.round(this.settings.pitch) - 1);
      else if (e.key === "]") this.tempo.setPitch(Math.round(this.settings.pitch) + 1);
      else if (e.key === "0") { this.tempo.setSpeed(1); this.tempo.setPitch(0); }
      else if (e.key === ",") { this.panel.quickIsOpen() ? this.panel.closeQuick() : this.panel.openQuick(); }
      else if (e.key === "m" || e.key === "M") this.queue.nextMode();
      else if (e.key === "l" || e.key === "L") { if (has) this.trackList.toggleListMode(); }
      else if (e.key === "d" || e.key === "D") { if (this.loader.current) this.detailView.setDetail(!this.detailView.detailOpen()); }
      else handled = false;
      if (handled) e.preventDefault();
    });
  }
  /** a menu, the settings panel or a bottom sheet is open */
  layerOpen() { return this.tempo.knobMenuOpen() || this.popups.langMenuOpen() || this.sheets.sheetOpen() || this.rowMenu.rowMenuOpen() || this.trackList.sortMenuOpen() || this.panel.quickIsOpen(); }
}

Shortcuts.uses = ["detailView","loader","panel","playback","popups","queue","rowMenu","sheets","tempo","trackList"];
Shortcuts.shares = ["lib","player","settings"];
