// picker.js — choosing songs: choosing a folder / a few songs, remembering the last folder, the folder's library file, switching to a new batch of songs.
// Other classes are reached as this.xxx (see part.js); start-up work goes in boot…, called in order by app.js.
import { haptic } from "../platform/haptics.js";
import { isNative, canNativePickFiles, nativePickFiles, nativeReadLibrary, nativeWriteLibrary } from "../platform/native.js";
import { canPickDirectory, pickDirectory, lastDirectoryName, lastDirectory, reopenLastDirectory } from "../library/sources.js";
import { FolderDb } from "../library/folder-db.js";
import { standaloneTracks } from "../library/library.js";
import { SESSION_LIVE } from "../library/session.js";
import { plural } from "../platform/i18n.js";
import { $ } from "./dom.js";
import { Part } from "./part.js";

const NOTE_ICON = "M9 17.5V6l10-2v11.5M9 17.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0M19 15.5a2.5 2.5 0 1 1-5 0a2.5 2.5 0 0 1 5 0";

export class Picker extends Part {
  #libSource = "folder";           // where the current batch of songs came from: folder = a chosen folder, files = songs opened individually
  #lastDirName = null;             // the name of the remembered previous folder (so you can go straight back after opening individual songs)
  #lastDirGone = false;            // the previous folder cannot be found (no "back to" row any more)
  #process = false;                // what the songs being chosen are for: true = only to be processed (see processSongs), false = to become the list
  #rescan = null;                  // reads the folder in the list again (see sources.js); null = the list does not come from a folder that can be read again, or it is just being replaced
  #lookTimer = 0;
  #lookFrom = 0;                   // not read again before this time (Date.now()): a folder that takes long to read is read less often
  #looking = false;
  folderDb = null;                // the library file of the folder in use (only for folders chosen in the app; the same as prefs.folderDb)
  // Choosing a folder: Chrome / Edge on computers use the system folder picker (remembered, so after a refresh one tap reopens it),
  // other browsers use <input webkitdirectory>; where even that is unsupported (some phones) only "choose songs" remains
  folderIds = ["pickFolder", "pickFolder2"];

  // readable but not writable by other pieces (changes only through this class's methods)
  get libSource() { return this.#libSource; }
  get lastDirName() { return this.#lastDirName; }
  get lastDirGone() { return this.#lastDirGone; }
  boot() {
    this.folderInput = $("folderInput");
    this.fileInput = $("fileInput");
    this.songInput = $("songInput");
    if (!canPickDirectory() && !("webkitdirectory" in this.folderInput)) for (const id of this.folderIds) $(id).hidden = true;
    for (const id of this.folderIds) $(id).onclick = () => { haptic("light"); this.pickFolder(); };
    // Settings → Library: after opening individual songs, an extra "back to the last folder" row (no need to find it again in the system UI)
    $("reopenFolder").onclick = async () => {
      this.panel.closeQuick();
      try { this.nowBar.setStatus("Loading…"); await this.#flushFolder(); await this.loadFiles(await reopenLastDirectory()); }
      catch (err) { this.nowBar.setStatus(""); if (err && err.name === "FolderGoneError") this.folderGone(); this.pickFolder(); }
    };
    // the last folder (only browsers that can remember folders have one)
    lastDirectory().then(async ({ name, exists, remembered }) => {
      this.#lastDirName = name || null;
      if (remembered && !exists && !this.lib.tracks.length) { this.folderGone(); return; }      // the app checked: it cannot be found
      if (!name || this.lib.tracks.length) { this.trackList.updateLibInfo(); return; }
      const b = $("reopen");
      b.textContent = `Open last folder: ${name}`;
      b.onclick = async () => {
        try { await this.loadFiles(await reopenLastDirectory()); }
        catch (err) { if (err && err.name === "FolderGoneError") this.folderGone(); else this.nowBar.setStatus(`Unable to open the last folder: ${err.message || err}`, true); b.hidden = true; }
      };
      // In the app: read the last folder automatically on open (loading the list only, no autoplay). Browsers only grant permission after a user tap, so the button stays
      if (isNative()) {
        try { this.nowBar.setStatus("Loading…"); const files = await reopenLastDirectory(); if (!this.lib.tracks.length && files.length) {
          await this.session.ready;
          const was = this.session.peek();
          await this.loadFiles(files);
          // was playing a few dozen seconds ago (the page reloaded itself after the system reclaimed it): try to continue; if the system refuses sound before a tap, wait at that position for the user to press play
          if (was && was.playing && Date.now() - was.at < SESSION_LIVE && (await this.playback.resumeSession(true))) {
            const t = this.loader.current;
            setTimeout(() => { if (this.loader.current === t && this.playback.wantPlaying && this.player.ctx && this.player.ctx.state !== "running") { if (document.hidden) this.playback.hold(); else this.playback.halt(); } }, 1500);
          }
          return;
        }
        this.nowBar.setStatus(""); }
        catch (err) { this.nowBar.setStatus(""); if (err && err.name === "FolderGoneError") { this.folderGone(); return; } }
      }
      if (!this.lib.tracks.length) b.hidden = false;
    });
    // before the page goes to the background / closes: write out anything pending to the folder's library file (on phones the system may reclaim the app in the background at any moment)
    document.addEventListener("visibilitychange", () => { if (document.hidden && this.folderDb) this.folderDb.flush(); });
    window.addEventListener("pagehide", () => { if (this.folderDb) this.folderDb.flush(); });
    // back in the app: read the folder again, songs may have been added meanwhile. On computers the page often stays visible while another window is in front, so the focus coming back counts too
    document.addEventListener("visibilitychange", this.lookSoon);
    window.addEventListener("focus", this.lookSoon);
    $("pickFiles").onclick = () => { haptic("light"); this.pickSongs(true); };                // the empty page: these songs become the list
    // Settings → Library, "Open a single song to process…" / "Open multiple songs…": the songs are only processed (see processSongs), the list stays as it is
    $("pickSong").onclick = () => { haptic("light"); this.pickSongs(false, true); };
    $("pickFiles2").onclick = () => { haptic("light"); this.pickSongs(true, true); };
    $("trySamples").onclick = () => { haptic("light"); this.loadSamples(); };
    this.folderInput.onchange = () => { if (this.folderInput.files.length) this.loadFiles(this.folderInput.files); this.folderInput.value = ""; };
    for (const input of [this.fileInput, this.songInput]) input.onchange = () => {
      const files = [...input.files], process = this.#process; input.value = "";
      if (files.length) process ? this.processSongs(files) : this.loadFiles(files, { source: "files", open: true });
    };
  }
  /** read the folder again shortly (several reasons at once make one reading) */
  lookSoon() {
    if (document.hidden || !this.#rescan || this.#lookTimer) return;
    this.#lookTimer = setTimeout(async () => {
      this.#lookTimer = 0;
      if (this.#looking) { this.#lookFrom = Date.now() + 500; this.lookSoon(); return; }
      if (document.hidden) return;                               // left again: the next return looks
      const t0 = Date.now();
      this.#looking = true;
      try { await this.refreshFolder(); }
      catch (err) { console.warn("reading the folder again:", String((err && err.message) || err)); }      // not readable right now (a drive not connected): the list stays as it is
      finally { this.#looking = false; this.#lookFrom = Date.now() + 2 * (Date.now() - t0); }
    }, Math.max(120, this.#lookFrom - Date.now()));
  }
  /** bring the list up to date with the folder: songs added since are marked as new, songs that are gone leave (the one playing only after it has played) */
  async refreshFolder() {
    const rescan = this.#rescan, files = rescan && (await rescan());
    if (!files) return;
    await this.trackList.released();
    if (rescan !== this.#rescan) return;                          // another folder or set of songs has taken its place
    const diff = await this.lib.refresh(files, { partial: !!files.partial, keep: (t) => t === this.loader.current, prepare: (added) => { if (this.folderDb) this.prefs.syncFolder(added); } });
    if (diff && !diff.before.length) this.nowBar.setStatus("");      // the first songs in a folder that had none: the message saying so goes
    if (diff) this.tellNew(diff.found);
  }
  /** a notice that n new songs were found (once the splash has left) */
  tellNew(n) {
    if (!n) return;
    if (document.documentElement.matches(".splashing, .splash-out")) { setTimeout(() => this.tellNew(n), 300); return; }
    this.toast.islandToast(plural(n, "new song"), NOTE_ICON);
  }
  /** Before another folder (or a set of songs) takes this one's place: write out what has not been written yet. Once the app has opened the next one,
   *  it no longer accepts writes meant for this one */
  async #flushFolder() { if (this.folderDb) await this.folderDb.flush(); }
  async pickFolder() {
    this.panel.closeQuick();
    if (!canPickDirectory()) { this.folderInput.click(); return; }
    await this.#flushFolder();
    try { await this.loadFiles(await pickDirectory()); lastDirectoryName().then((n) => { if (n) { this.#lastDirName = n; this.#lastDirGone = false; this.trackList.updateLibInfo(); } }); }
    catch (err) { if (err && err.name !== "AbortError") this.nowBar.setStatus(`Unable to open this folder: ${err.message || err}`, true); }
  }
  /**
   * The last folder cannot be found (deleted, moved, renamed; in the app the system identifies it by path, so moving it loses it): say so clearly on the empty page and ask the user to pick it again at its new location.
   * If the folder has a library file, picking it uses the analysis results and settings inside straight away, no re-analysis. name = null: remove the message
   */
  showLostFolder(name) {
    const p = $("lostFolder");
    p.hidden = !name;
    if (name) {
      p.textContent = name === true ? "The last folder can no longer be found. It may have been moved, renamed or deleted. Choose it again at its current location; the analysis results and settings stored in the folder will be used automatically."
        : `The last folder “${name}” can no longer be found. It may have been moved, renamed or deleted. Choose it again at its current location; the analysis results and settings stored in the folder will be used automatically.`;
      $("reopen").hidden = true;
    }
  }
  /** the last folder cannot be found (the name is omitted when unknown) */
  folderGone() {
    this.#lastDirGone = true; this.trackList.updateLibInfo();
    if (!this.lib.tracks.length) this.showLostFolder(this.#lastDirName || true);
    else this.nowBar.setStatus(this.#lastDirName ? `The last folder “${this.#lastDirName}” can no longer be found` : "The last folder can no longer be found");
  }
  folderDbError(err, kind) {
    const msg = String((err && (err.code || err.message)) || err);
    console.warn("folder library file:", kind, msg);
    if (kind === "write" && /DENIED/.test(msg)) this.nowBar.setStatus("No permission to write to this folder, so analysis results are saved only in the app. Choose the folder again to grant access.");
  }
  // open songs: choose one or a few (no need for a whole folder). process = false: they become the list (a single one opens and plays); true: they are only processed
  async pickSongs(multiple, process = false) {
    this.panel.closeQuick();
    this.#process = process;
    if (!canNativePickFiles()) { (multiple ? this.fileInput : this.songInput).click(); return; }
    try {
      if (!process) await this.#flushFolder();
      const files = await nativePickFiles(multiple, !process);
      if (!files.length) this.nowBar.setStatus("No playable songs here", true);
      else if (process) await this.processSongs(files);
      else await this.loadFiles(files, { source: "files", open: true });
    } catch (err) { if (err && err.name !== "AbortError") this.nowBar.setStatus(`Unable to open: ${err.message || err}`, true); }
  }
  /**
   * Songs chosen to be processed: ask what to do with them (export, or separate and export) and open that panel for each in turn.
   * They never enter the list: the folder in use, the queue and the song playing are untouched
   */
  async processSongs(files) {
    const tracks = await standaloneTracks(files);
    if (!tracks.length) { this.nowBar.setStatus("No playable songs here", true); return; }
    const kind = await this.popups.askChoice(tracks.length === 1 ? "How would you like to process this song?" : `How would you like to process these ${tracks.length} songs?`, ["Export", "Separate & Export"]);
    if (kind < 0) return;
    this.sheets.processQueue(tracks, kind === 1);
  }
  /**
   * The songs that come with the player (the samples folder next to index.html; samples/index.json lists the files): something to try before choosing songs of your own.
   * They are read like songs opened one by one and become the list (the iOS app has them as a real folder instead, opened by default: see installSongs in ProStretchFolderPlugin.swift)
   */
  async loadSamples() {
    this.nowBar.setStatus("Loading…");
    try {
      // The songs are asked for as a byte range: the iOS app's file server answers a plain request for an audio file without an HTTP status (fetch then reports 0, "failed"),
      // but answers a range request properly (206); web servers answer either way
      const base = new URL("samples/", document.baseURI), get = async (name, init) => { const r = await fetch(new URL(encodeURIComponent(name), base), init); if (!r.ok) throw new Error(`${name}: HTTP ${r.status}`); return r; };
      const names = await (await get("index.json")).json();
      const files = await Promise.all(names.map(async (name) => new File([await (await get(name, { headers: { Range: "bytes=0-" } })).blob()], name, { type: "audio/mpeg", lastModified: 0 })));
      await this.loadFiles(files, { source: "files", open: true });
    } catch (err) { this.nowBar.setStatus(`Unable to open: ${err.message || err}`, true); }
  }
  /**
   * Switch to a new batch of songs. source: folder = a chosen folder, files = songs opened individually;
   * open = true with a single song (not from a folder): open it and start playing; "processing one song" does not need importing a whole folder first and finding it in the list.
   */
  async loadFiles(files, { source = "folder", open = false } = {}) {
    const token = files && files.token;              // a folder opened in the app (see native.js): it can hold a library file
    const rescan = (source === "folder" && files && files.rescan) || null;
    files = [...files];
    if (!files.length) return;
    this.#rescan = null;
    this.playback.stopAll();
    this.nowBar.clearNow();
    this.nowBar.setStatus("Loading…");
    if (this.folderDb) { const old = this.folderDb; this.folderDb = this.prefs.folderDb = null; await old.close(); }      // finish writing the previous folder first (the reopened one may be the same folder: without waiting, the new copy would read the content from before the write)
    if (token && source === "folder") this.folderDb = await new FolderDb({ read: () => nativeReadLibrary(token), write: (text) => nativeWriteLibrary(text, token), onerror: this.folderDbError }).open();
    this.lib.folderDb = this.prefs.folderDb = this.folderDb;
    this.showLostFolder(null);
    const batch = this.lib.setFiles(files), tracks = this.lib.tracks, found = await batch;
    if (this.lib.tracks !== tracks) return;           // another batch was opened meanwhile: it shows itself
    this.#rescan = rescan;
    if (this.folderDb && this.lib.folderDb === this.folderDb) this.prefs.syncFolder(this.lib.tracks);
    if (!this.lib.tracks.length) { this.nowBar.setStatus("No playable songs here", true); this.trackList.renderList(); return; }
    this.#libSource = this.lib.tracks.every((t) => !t.dir) ? source : "folder";
    this.trackList.resetView(); this.queue.setPlayDir(null);
    $("search").value = ""; $("searchClear").hidden = true;
    this.queue.rebuildOrder(null);
    this.trackList.renderList(); this.trackList.renderFilters();
    this.nowBar.setStatus("");
    this.tellNew(found);
    if (open && this.lib.tracks.length === 1 && !this.lib.tracks[0].dir) this.openSingle(this.lib.tracks[0]);
  }
  /** a single song opened on its own: load and start playing. If the browser refuses sound before a tap (choosing a file does not count as a tap), wait at the start for the user to press play */
  async openSingle(track) {
    await this.loader.playTrack(track);
    setTimeout(() => {
      if (this.loader.current !== track || !this.player.ctx || this.player.ctx.state === "running") return;
      this.playback.halt();
    }, 400);
  }
}

Picker.uses = ["loader","nowBar","panel","playback","popups","queue","sheets","toast","trackList"];
Picker.shares = ["lib","player","prefs","session"];
