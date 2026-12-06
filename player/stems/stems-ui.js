// stems-ui.js — the stem-separation UI: "Separate Stems" in a song's long-press menu, and the "Models" page in settings. The store (where models and stems live) is in stems.js.
//
// The Models page has four sections: the song being separated (progress, cancel), installed (tap to choose, delete), available (listed by the model sources), model sources (URLs, add or remove).
// Every model states its licence and training data: which to use is up to the user.
import { bindMethods } from "../ui/part.js";
import { Stems, STEM_NAMES, decodeAt, parseCatalog, nativeFiles, nativeFor, nativeOnlyFor } from "./stems.js";
import { platform } from "../platform/native.js";
import { t as tr, plural } from "../platform/i18n.js";
import { ScreenAwake } from "../platform/wake-lock.js";
import { fmtTime } from "../core.js";

/** Online model sources built into the software (JSON URLs). Empty: the apps carry their model inside the package instead (see installBundled); a build of your own can list the URL of its model source here (see models/README.md) */
export const DEFAULT_SOURCES = [];

const CHECK = '<svg class="md-check" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const mb = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${n >= 1e7 ? Math.round(n / 1e6) : (n / 1e6).toFixed(1)} MB`);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

/**
 * @param {{ $: (id: string) => HTMLElement, settings: any, saveSettings: () => void, toast: (text: string) => void, haptic: (kind: string) => void,
 *           tracks: () => any[],                 // the songs in the list (for "separate all songs")
 *           menuTrack: () => any,                // the song whose long-press menu is open
 *           closeRowMenu: () => void, openModels: () => void,
 *           openSheet: (track: any) => void,     // open the "Separate and Export" panel for a song
 *           closeSettings?: () => void,          // close the settings panel (a batch starts from there)
 *           confirm?: (text: string, yes: string) => Promise<boolean>,
 *           onKeys?: (keys: Set<string>) => void,   // which songs have stems now (called whenever that may have changed)
 *           extraSources?: string[], bundledSources?: string[] }} c
 */
export class StemsUi {
  constructor(c) {
    bindMethods(this);
    this.c = c;
    ({ $: this.$, settings: this.settings, saveSettings: this.saveSettings, toast: this.toast, haptic: this.haptic } = this.c);
    this.stems = new Stems();
    this.state = { installed: [], avail: [], errors: {}, loading: false, dl: {}, jobTitle: "", jobPct: 0, jobSec: 0, has: new Map() };
    this.jobEta = { left: 0, at: 0 };      // the song in progress: seconds left, and when that was last worked out
    this.barEta = { text: "", at: 0 };     // the same for the whole batch, as shown on the top bar
    this.decoding = false;                 // run(): the song is still being read
    // import from files: choose a model source's JSON together with the model files it lists (file name = the last segment of the url in the JSON). Size and sha256 are still checked
    this.$("mdImport").onclick = () => { this.haptic("light"); this.$("mdFile").value = ""; this.$("mdFile").click(); };
    this.$("mdFile").onchange = async () => {
      const files = [...this.$("mdFile").files], byName = new Map(files.map((f) => [f.name, f]));
      let added = 0, bad = 0, listed = 0;
      for (const f of files.filter((x) => /\.json$/i.test(x.name))) {
        let cat; try { cat = parseCatalog(await f.text(), "https://import.invalid/"); } catch { bad++; continue; }
        for (const m of cat.models) {
          listed++;
          const file = byName.get(decodeURIComponent(new URL(m.url).pathname.split("/").pop()));
          if (!file) continue;
          try { await this.stems.addModel({ ...m, url: "" }, await file.arrayBuffer()); added++; if (!this.settings.stemModel) { this.settings.stemModel = m.id; this.saveSettings(); } } catch { bad++; }
        }
      }
      if (added) { this.haptic("success"); this.toast("Model installed"); } else { this.haptic("error"); this.toast(bad ? "File verification failed; not installed" : listed ? "The model files listed in the source were not found" : "Select the source JSON file together with the model files"); }
      this.refreshInstalled();
    };
    this.$("mdJobStop").onclick = () => { this.haptic("light"); this.stems.cancel(); };
    this.$("mdClear").onclick = async () => { if (this.stems.busy) return; this.haptic("light");
      if (this.c.confirm && !(await this.c.confirm(tr("Delete the separated stems of all songs? You will need to separate them again to use them."), "Delete"))) return;
      await this.stems.removeAll(); this.state.has.clear(); this.renderUsage(); this.renderRow(); this.toast("Deleted"); };
    // tapping "Separate and Export…": open the panel (stem-sheet.js). If this song is being processed (in a batch) → this tap cancels it
    this.$("rmStems").onclick = () => { const t = this.c.menuTrack(); if (!t) return; if (this.stems.job && this.stems.job.key === t.key) { this.stems.cancel(); this.haptic("light"); return; } this.c.closeRowMenu(); this.c.openSheet(t); };
    this.$("rmStemsDel").onclick = async () => { const t = this.c.menuTrack(); if (!t) return; this.haptic("light"); this.c.closeRowMenu();
      // deleting means separating again (long songs take a while): ask first
      if (this.c.confirm && !(await this.c.confirm(tr("Delete this song’s separated stems? You will need to separate it again to use them."), "Delete"))) return;
      await this.stems.remove(t.key); this.state.has.set(t.key, null); this.renderRow(); this.renderUsage(); this.toast("Deleted"); };
    // ---------------------------------------------------------------- separate all songs (batch)
    // The dialog before starting: choose the model and how much to keep (save space = only the vocal stem, enough for "formant on vocals only"; high fidelity = keep every stem the model outputs).
    // Once started it works song by song; the top bar shows which song, its progress and the estimated time left; it can switch between "full speed / power saving" (power saving = pause for twice the computing time after each section, so the phone runs cooler and playback does not stutter).
    // Songs already separated with the same model, keeping enough, are skipped. When the app goes to the background the system pauses it, and it continues on return.
    this.batch = { on: false, stop: false, i: 0, n: 0, failed: 0, t0: 0, secDone: 0, title: "", low: false, model: null, store: "compact" };
    this.awake = new ScreenAwake();        // the screen stays on while a batch runs
    this.sheet = this.$("batchSheet"); this.sheetBack = this.$("batchBack");
    this.$("mdBatch").onclick = () => {
      this.haptic("light");
      if (this.batch.on) { this.toast("Already separating all songs"); return; }
      if (!this.state.installed.length) { this.toast("Install a model first"); return; }
      if (!this.c.tracks().length) { this.toast("No songs added"); return; }
      this.batch.model = this.state.installed.find((m) => m.id === this.activeId()) || this.state.installed[0];
      this.renderBatchSheet();
      this.sheetBack.hidden = false; this.sheet.inert = false; this.sheet.setAttribute("aria-hidden", "false"); requestAnimationFrame(() => this.sheet.classList.add("open"));
    };
    for (const b of this.$("baStore").querySelectorAll("[data-v]")) b.onclick = () => { this.haptic("selection"); this.batch.store = b.dataset.v; this.renderBatchSheet(); };
    this.$("baClose").onclick = this.sheetBack.onclick = this.closeBatchSheet;
    this.$("baGo").onclick = () => { this.haptic("light"); this.closeBatchSheet(); this.c.closeSettings?.(); this.runBatch(); };
    this.$("bbMode").onclick = () => { this.haptic("selection"); this.batch.low = !this.batch.low; this.stems.setRest(this.batch.low ? 2 : 0); this.renderBar(); };
    this.$("bbStop").onclick = () => { this.haptic("light"); this.batch.stop = true; this.stems.cancel(); };
    this.stems.onchange = () => { this.renderJob(); this.renderUsage(); this.refreshKeys(); };
    this.refreshInstalled();
    this.refreshKeys();
  }
  /** built-in model sources (written in the code, shipped with the package): the user cannot remove them; the models they list are the "default models", which cannot be deleted once installed */
  fixedSources() { return [...new Set([...DEFAULT_SOURCES, ...(this.c.extraSources || [])])]; }
  sources() { return [...new Set([...this.fixedSources(), ...this.settings.modelSources])]; }
  isDefaultModel(id) { return this.state.fixedIds ? this.state.fixedIds.has(id) : this.fixedSources().length > 0; }   // the sources have not been read yet: allow no deletions for now, so the buttons do not flicker
  activeId() { return this.state.installed.some((m) => m.id === this.settings.stemModel) ? this.settings.stemModel : this.state.installed[0]?.id || ""; }
  // this line is pieced together (numbers, licence and dataset names in between), so each piece is translated here and the whole line is marked "no further translation"
  describe(m) { return [tr(`${m.stems.length + (m.residual ? 1 : 0)} stems`), mb(m.bytes || (nativeFiles(m) || [{ size: m.size }]).reduce((x, f) => x + f.size, 0) || 0), m.license || tr("license not stated"), m.trainedOn ? `${tr("trained on")} ${m.trainedOn}` : tr("training data not stated"), ...(platform() === "ios" && (m.native || nativeFiles(m)) ? ["Core ML"] : [])].join(" · "); }
  // ---------------------------------------------------------------- Models page
  renderInstalled() {
    const box = this.$("mdInstalled"), act = this.activeId();
    box.replaceChildren();
    if (!this.state.installed.length) box.append(el("div", "md-empty", "No models installed"));
    for (const m of this.state.installed) {
      const row = el("div", "row md-row"); row.setAttribute("role", "radio"); row.setAttribute("aria-checked", String(m.id === act));
      const pick = el("button", "md-pick"); pick.innerHTML = CHECK;
      const main = el("span", "md-main"), name = el("span", "", m.name); name.dataset.i18nSkip = "";
      const sub = el("small", "", this.describe(m)); sub.dataset.i18nSkip = ""; main.append(name, sub); pick.append(main);
      pick.onclick = () => { this.haptic("selection"); this.settings.stemModel = m.id; this.saveSettings(); this.render(); };
      row.append(pick);
      if (!this.isDefaultModel(m.id)) {                                 // default models (from the built-in sources) cannot be deleted
        const del = el("button", "md-btn plain", "Delete"); del.setAttribute("aria-label", `Delete ${m.name}`);
        del.onclick = async () => { this.haptic("light"); await this.stems.removeModel(m.id); await this.refreshInstalled(); };
        row.append(del);
      }
      box.append(row);
    }
    const cur = this.state.installed.find((m) => m.id === act), label = this.$("modelName");
    label.textContent = cur ? cur.name : "None";
    if (cur) label.dataset.i18nSkip = ""; else delete label.dataset.i18nSkip;       // model names are not translated, "Not installed" is
  }
  renderAvail() {
    const box = this.$("mdAvail"), have = new Set(this.state.installed.map((m) => m.id));
    box.replaceChildren();
    const list = this.state.avail.filter((m) => !have.has(m.id));
    this.$("mdAvailInfo").textContent = this.state.loading ? "Loading…" : "";
    if (!list.length) box.append(el("div", "md-empty", !this.sources().length ? "No model sources added" : this.state.loading ? "Loading…" : this.state.avail.length ? "None" : "No usable models in the sources"));
    for (const m of list) {
      const row = el("div", "row md-row"), main = el("span", "md-main"), name = el("span", "", m.name); name.dataset.i18nSkip = "";
      const sub = el("small", "", this.describe(m) + (m.author ? ` · ${m.author}` : "")); sub.dataset.i18nSkip = "";
      main.append(name, sub); if (m.note) { const n = el("small", "", m.note); n.dataset.i18nSkip = ""; main.append(n); }
      const d = this.state.dl[m.id], btn = el("button", "md-btn", d ? (d.total ? `${Math.floor((d.got / d.total) * 100)}%` : "…") : "Get");
      if (d) btn.dataset.i18nSkip = "";
      btn.onclick = () => (this.state.dl[m.id] ? this.state.dl[m.id].abort.abort() : this.download(m));
      row.append(main, btn); box.append(row);
    }
  }
  renderSources() {
    const box = this.$("mdSources");
    box.replaceChildren();
    for (const u of this.sources()) {
      const row = el("div", "row md-row"), main = el("span", "md-main"), bundled = !/^[a-z]+:/i.test(u), name = el("span", "", bundled ? "Included with the App" : u); if (!bundled) name.dataset.i18nSkip = "";      // relative address = the model source shipped inside the app package
      const err = this.state.errors[u];
      main.append(name); if (err) main.append(el("small", "", "Unable to read this source"));
      row.append(main);
      if (this.settings.modelSources.includes(u)) { const del = el("button", "md-btn plain", "Remove"); del.onclick = () => { this.haptic("light"); this.settings.modelSources = this.settings.modelSources.filter((x) => x !== u); this.saveSettings(); this.refreshAvail(); }; row.append(del); }
      box.append(row);
    }
    const add = el("div", "row md-row md-add"), input = el("input"); input.type = "url"; input.placeholder = "https://…/models.json"; input.setAttribute("aria-label", "Model source URL"); input.autocapitalize = "off"; input.autocomplete = "off"; input.spellcheck = false;
    const btn = el("button", "md-btn", "Add");
    const go = () => {
      let u; try { u = new URL(input.value.trim()); } catch { this.toast("Invalid URL"); return; }
      if (u.protocol !== "https:" && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) { this.toast("Only https URLs are supported"); return; }
      this.haptic("light");
      if (!this.sources().includes(u.href)) { this.settings.modelSources = [...this.settings.modelSources, u.href]; this.saveSettings(); }
      this.refreshAvail();
    };
    btn.onclick = go; input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); go(); } };
    add.append(input, btn); box.append(add);
  }
  renderJob() {
    const on = this.stems.busy;
    this.$("mdJob").hidden = !on;
    if (on) { this.$("mdJobName").textContent = this.state.jobTitle; this.$("mdJobPct").dataset.i18nSkip = ""; this.$("mdJobPct").textContent = this.jobText(); }
  }
  // the progress part contains no words to translate (percentage, "~time left") and is the same in every language, so where it is shown is marked "no translation"; the words that need it are translated here
  jobText() {
    // recompute the estimated time left once a second (recomputing on every progress message makes the number jump around)
    const p = this.state.jobPct, now = performance.now();
    const eta = this.jobEta;
    if (p <= 0.03) { eta.left = 0; eta.at = 0; } else if (!eta.at || now - eta.at >= 1000) { eta.at = now; eta.left = (this.state.jobSec / p) * (1 - p); }
    const left = eta.left;
    return p <= 0 ? tr("Preparing…") : `${Math.floor(p * 100)}%${left >= 1 ? ` · ~${fmtTime(left)}` : ""}`;
  }
  async renderUsage() { try { const u = await this.stems.usage(); this.$("mdUsage").textContent = u.songs ? `${plural(u.songs, "song")} · ${mb(u.bytes)}` : ""; this.$("mdClear").disabled = !u.songs || this.stems.busy; } catch { /* not shown if it cannot be read */ } }
  render() { this.renderInstalled(); this.renderAvail(); this.renderSources(); this.renderJob(); this.renderRow(); }
  async refreshInstalled() { try { this.state.installed = await this.stems.models(); } catch { this.state.installed = []; } this.render(); }
  async refreshAvail() {
    this.state.loading = true; this.state.errors = {}; this.render();
    const seen = new Map(), fixed = new Set(this.fixedSources()), fixedIds = new Set(this.state.fixedIds || []);
    for (const u of this.sources()) {
      try { for (const m of (await this.stems.fetchSource(u)).models) { if (fixed.has(u)) fixedIds.add(m.id); if (!seen.has(m.id)) seen.set(m.id, m); } }
      catch { this.state.errors[u] = true; }
    }
    this.state.fixedIds = fixedIds;                                     // only grows: even when the source cannot be read this time, the default models recognised last time are remembered
    this.state.avail = [...seen.values()]; this.state.loading = false; this.render();
  }
  /** Models shipped with the app (the files are inside the install package): installed automatically at start-up, appearing under "Installed" without the user tapping them in "Available".
   *  Already installed ones are left alone; if one cannot be installed (corrupt file, no space), never mind, it can still be tapped in "Available". The web player and a package built without model files have nothing bundled, so nothing happens here */
  async installBundled() {
    const sources = this.c.bundledSources || [];
    if (!sources.length) return;
    try {
      // a record whose native copy is gone (the model folder is kept out of backups, the page's storage is not) counts as not installed: it is installed again from the package
      const onDevice = await this.stems.nativeIds();
      const have = new Set((await this.stems.models()).filter((m) => !(m.native && onDevice && !onDevice.has(m.id))).map((m) => m.id));
      let added = false;
      for (const u of sources) {
        let list = [];
        try { list = (await this.stems.fetchSource(u)).models; } catch { continue; }
        for (const m of list) {
          if (have.has(m.id) || this.state.dl[m.id]) continue;
          this.state.dl[m.id] = { got: 0, total: 0, abort: { abort() {} } }; this.renderAvail();      // shown as in progress on the Models page, so a tap there does not start a second install
          let last = 0;
          try {
            await this.stems.install(m, { onProgress: (got, total) => { const d = this.state.dl[m.id]; if (!d) return; d.got = got; d.total = total; const now = performance.now(); if (now - last > 200) { last = now; this.renderAvail(); } } });
            have.add(m.id); added = true; if (!this.settings.stemModel) { this.settings.stemModel = m.id; this.saveSettings(); }
          } catch (err) { console.warn("[stems] bundled install", err); }
          finally { delete this.state.dl[m.id]; this.renderAvail(); }
        }
      }
      if (added) await this.refreshInstalled();
    } catch { /* storage unreadable: install nothing */ }
  }
  async download(m) {
    this.haptic("light");
    const abort = new AbortController();
    this.state.dl[m.id] = { got: 0, total: m.size, abort }; this.renderAvail();
    let last = 0;
    try {
      await this.stems.install(m, { signal: abort.signal, onProgress: (got, total) => { this.state.dl[m.id].got = got; this.state.dl[m.id].total = total; const now = performance.now(); if (now - last > 200) { last = now; this.renderAvail(); } } });
      delete this.state.dl[m.id];
      if (!this.settings.stemModel) { this.settings.stemModel = m.id; this.saveSettings(); }
      this.haptic("success"); this.toast("Model installed");
      await this.refreshInstalled();
    } catch (err) {
      delete this.state.dl[m.id]; this.renderAvail();
      if (err && err.name === "AbortError") return;
      this.haptic("error"); this.toast(/mismatch/.test(String(err && err.message)) ? "File verification failed; not installed" : "Download failed");
    }
  }
  // ---------------------------------------------------------------- the two lines in the long-press menu
  async has(t) { if (!this.state.has.has(t.key)) { try { this.state.has.set(t.key, await this.stems.info(t.key)); } catch { this.state.has.set(t.key, null); } } return this.state.has.get(t.key); }
  renderRow() {
    const t = this.c.menuTrack();
    if (!t) return;
    const mine = this.stems.job && this.stems.job.key === t.key, inf = this.state.has.get(t.key);
    this.$("rmStemsLabel").textContent = mine ? "Cancel Separation" : "Separate & Export…";
    this.$("rmStemsNow").dataset.i18nSkip = "";
    this.$("rmStemsNow").textContent = mine ? this.jobText() : this.stems.busy ? tr("Busy") : inf ? tr(`${inf.stems.length} stems`) : "";
    this.$("rmStems").title = inf ? inf.stems.map((n) => tr(STEM_NAMES[n] || n)).join(" · ") : "";
    this.$("rmStemsDel").hidden = !inf || mine;
    if (!this.state.has.has(t.key)) this.has(t).then(() => { if (this.c.menuTrack() === t) this.renderRow(); });
  }
  /** separate one song with the chosen model without opening the panel: progress shows on the Models page and in the song's long-press menu */
  async run(t) {
    if (this.stems.busy) { if (this.stems.job.key === t.key) { this.stems.cancel(); this.haptic("light"); } else this.toast("Busy with another song; please wait"); return; }
    if (this.decoding) return;
    if (!this.state.installed.length) { this.c.closeRowMenu(); this.c.openModels(); this.toast("Install a model first"); return; }
    const modelId = this.activeId();
    const model = this.state.installed.find((m) => m.id === modelId), rate = model?.sampleRate || 44100;
    if (nativeOnlyFor(model, t.file)) { this.haptic("error"); this.c.closeRowMenu(); this.toast("This model can only process songs opened from a folder"); return; }
    this.haptic("light"); this.c.closeRowMenu();
    this.state.jobTitle = t.title; this.state.jobPct = 0; this.state.jobSec = 0;
    this.decoding = true; this.toast("Reading the song…");
    let channels;
    // separated on the native side: it decodes the song by itself, nothing to read here
    try { channels = nativeFor(model, t.file) ? [] : await decodeAt(t.file, rate); } catch { this.decoding = false; this.haptic("error"); this.toast("Unable to read this song"); return; }
    this.decoding = false;
    let last = 0;
    try {
      const p = this.stems.separate({ key: t.key, modelId, channels, sampleRate: rate, file: t.file, onProgress: (g) => { this.state.jobPct = g.pct; this.state.jobSec = g.sec; const now = performance.now(); if (now - last > 250) { last = now; this.renderJob(); this.renderRow(); } } });
      channels = null; this.render(); this.toast("Separating stems…");
      const res = await p;
      this.state.has.delete(t.key); await this.has(t);
      if (res === "done") { this.haptic("success"); this.toast("Stems separated"); } else this.toast("Cancelled");
    } catch (err) { this.state.has.delete(t.key); this.haptic("error"); this.toast("Separation failed"); console.warn("[stems]", err); }
    this.render(); this.renderUsage();
  }
  durOf(t) { return t.duration > 0 ? t.duration : 240; }
  hms(s) { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60); return h ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : fmtTime(s); }
  closeBatchSheet() { this.sheet.classList.remove("open"); this.sheet.inert = true; this.sheet.setAttribute("aria-hidden", "true"); this.sheetBack.hidden = true; }
  renderBatchSheet() {
    const box = this.$("baModels"); box.replaceChildren();
    for (const m of this.state.installed) {
      const row = el("button", "row action md-row"); row.setAttribute("role", "radio"); row.setAttribute("aria-checked", String(m === this.batch.model)); row.innerHTML = CHECK;
      const main = el("span", "md-main"), name = el("span", "", m.name); name.dataset.i18nSkip = "";
      const sub = el("small", "", this.describe(m)); sub.dataset.i18nSkip = ""; main.append(name, sub); row.append(main);
      row.onclick = () => { this.haptic("selection"); this.batch.model = m; this.renderBatchSheet(); };
      box.append(row);
    }
    for (const b of this.$("baStore").querySelectorAll("[data-v]")) b.setAttribute("aria-checked", String(b.dataset.v === this.batch.store));
    const m = this.batch.model, all = m ? m.stems.length + (m.residual ? 1 : 0) : 4, hasVocals = !!m && [...m.stems, m.residual].includes("vocals");
    const kept = this.batch.store === "compact" && hasVocals ? 1 : all, tracks = this.c.tracks(), sec = tracks.reduce((a, t) => a + this.durOf(t), 0);
    this.$("baStoreNote").textContent = this.batch.store === "compact" ? (hasVocals ? "Keeps only the vocal stem, which is what advanced vocal formant adjustment needs." : "This model has no vocal stem; all stems will be kept.") : "Keeps every stem the model produces (16-bit lossless).";
    const warn = this.$("baWarn"); warn.dataset.i18nSkip = "";
    warn.textContent = `${tr("This uses a lot of storage and takes a long time. Keep the app in the foreground while it runs.")} ${tr(plural(tracks.length, "song"))} · ${tr("estimated")} ${mb(sec * (m ? m.sampleRate : 44100) * 4 * kept)}`;
  }
  renderBar() {
    this.$("batchBar").hidden = !this.batch.on;
    if (!this.batch.on) return;
    // estimated time left: extrapolated from the songs already done as "how long each second of song takes to compute" (no estimate before the first song is about half done)
    const elapsed = (performance.now() - this.batch.t0) / 1000, doneSec = this.batch.secDone + this.state.jobPct * this.batch.curSec, leftSec = Math.max(0, this.batch.totalSec - doneSec);
    const nowMs = performance.now(), eta = this.barEta;
    if (!(doneSec > 20 && elapsed > 5)) { eta.text = ""; eta.at = 0; } else if (!eta.at || nowMs - eta.at >= 1000) { eta.at = nowMs; eta.text = ` · ~${this.hms((elapsed / doneSec) * leftSec)}`; }      // update once a second
    this.$("bbText").textContent = `${tr("Separating")} ${Math.min(this.batch.n, this.batch.i + 1)}/${this.batch.n} · ${Math.floor(this.state.jobPct * 100)}%${eta.text}`;
    this.$("bbText").title = this.batch.title;
    this.$("bbModeText").textContent = this.batch.low ? "Low Power" : "Full Speed";
  }
  async runBatch() {
    if (this.batch.on || this.stems.busy) { this.toast("Busy with another song; please wait"); return; }
    const m = this.batch.model, all = [...m.stems, ...(m.residual ? [m.residual] : [])], keep = this.batch.store === "compact" && all.includes("vocals") ? ["vocals"] : null;
    // which ones to do: not separated yet; separated with another model; keeping everything this time where last time only part was kept
    const todo = [];
    for (const t of this.c.tracks()) { const inf = await this.has(t); if (!inf || inf.model !== m.id || (!keep && inf.full === false)) todo.push(t); }
    if (!todo.length) { this.toast("All songs are already separated"); return; }
    Object.assign(this.batch, { on: true, stop: false, i: 0, n: todo.length, failed: 0, t0: performance.now(), secDone: 0, curSec: 0, totalSec: todo.reduce((a, t) => a + this.durOf(t), 0) });
    this.stems.setRest(this.batch.low ? 2 : 0);
    this.state.jobPct = 0; this.renderBar();
    this.awake.set(true);                  // hours of work: the screen stays on, or the phone locks and the page is suspended
    for (; this.batch.i < todo.length && !this.batch.stop; this.batch.i++) {
      const t = todo[this.batch.i];
      this.batch.title = t.title; this.batch.curSec = this.durOf(t); this.state.jobTitle = t.title; this.state.jobPct = 0; this.state.jobSec = 0; this.renderBar();
      try {
        if (nativeOnlyFor(m, t.file)) throw new Error("native-only model");      // this song cannot be separated with this model: counted as not processed
        const channels = nativeFor(m, t.file) ? [] : await decodeAt(t.file, m.sampleRate);
        if (this.batch.stop) break;
        let last = 0;
        const res = await this.stems.separate({ key: t.key, modelId: m.id, channels, sampleRate: m.sampleRate, file: t.file, keep, onProgress: (g) => { this.state.jobPct = g.pct; this.state.jobSec = g.sec; const now = performance.now(); if (now - last > 500) { last = now; this.renderBar(); this.renderJob(); } } });
        if (res !== "done") { this.batch.stop = true; break; }      // the current song was cancelled (from its menu or the models page): the batch counts as stopped
      } catch (err) { this.batch.failed++; console.warn("[stems] batch", t.title, err); }
      this.batch.secDone += this.batch.curSec; this.state.jobPct = 0; this.state.has.delete(t.key);
    }
    const stopped = this.batch.stop;
    this.batch.on = false; this.stems.setRest(0); this.awake.set(false); this.renderBar(); this.render(); this.renderUsage();
    this.haptic(stopped ? "light" : "success");
    this.toast(stopped ? "Stopped" : this.batch.failed ? "Finished; some songs could not be processed" : "All songs separated");
  }
  // which songs have been separated (for the mark in the song list): reread whenever the library changes
  async refreshKeys() { try { const set = new Set(await this.stems.keys()); this.state.has.clear(); this.c.onKeys?.(set); } catch { /* no marks if it cannot be read */ } }
  installed() { return this.state.installed; }
  openPage() { this.refreshInstalled(); this.refreshAvail(); this.renderUsage(); }
  info(...args) { return this.has(...args); }
  forget(key) { return this.state.has.delete(key); }
}
