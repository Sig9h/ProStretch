// drop-zone.js — dragging folders / songs into the window: dropping them on the page loads them (the same path as "Open Songs").
// Other pieces are reached as this.xxx (see part.js).
import { filesFromDrop } from "../library/sources.js";
import { $ } from "./dom.js";
import { Part } from "./part.js";

export class DropZone extends Part {
  boot() {
    const drop = $("drop");
    let depth = 0;
    const isFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes("Files");
    window.addEventListener("dragenter", (e) => { if (!isFiles(e)) return; e.preventDefault(); depth++; drop.hidden = false; });
    window.addEventListener("dragover", (e) => { if (isFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
    window.addEventListener("dragleave", (e) => { if (isFiles(e) && --depth <= 0) { depth = 0; drop.hidden = true; } });
    window.addEventListener("drop", async (e) => {
      if (!isFiles(e)) return;
      e.preventDefault();
      depth = 0; drop.hidden = true;
      this.nowBar.setStatus("Loading…");
      try {
        const files = await filesFromDrop(e.dataTransfer);
        if (files.length) this.picker.loadFiles(files, { source: "files", open: true }); else this.nowBar.setStatus("");
      } catch (err) { this.nowBar.setStatus(`Unable to read the dropped items: ${err.message || err}`, true); }
    });
  }
}

DropZone.uses = ["nowBar","picker"];
DropZone.shares = [];
