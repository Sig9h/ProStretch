// session.js — where playback was last: remembers which song is playing and at which second (recorded every so often while playing, and on pause, seek and song change).
//
// For one purpose only: after the system reclaims the web process in the background (it does when memory is tight), the app reloads the page by itself; the song list comes back, but "the song playing" is gone.
//   still playing a few dozen seconds ago (live): try to continue from that position; noticed only after a while: start that song from that position when "play" is pressed.
// Stored in sessionStorage (valid while the app is open this time): reopening the app starts afresh and does not continue the last song.
// This class only records and recognises; "continuing" needs the player and lives in playback.js's resumeSession.
const KEY = "prostretch-session";
export const SESSION_KEEP = 12 * 3600e3;      // how long it is kept: after that, treat it as absent
export const SESSION_LIVE = 45e3;             // within how long counts as "was just playing"

export class PlaySession {
  /**
   * @param {{ storage?: Storage | null, now?: () => number, mirror?: { put(json: string): void, take(): Promise<string | null> } | null }} o
   * sessionStorage by default.
   * mirror = a second place to store it (used in the Android app): on Android, after the web process dies the UI is rebuilt entirely and the new page cannot get the old sessionStorage,
   * so every record is also handed to the app process (in memory only, gone when the app quits) and fetched back after the rebuild. ready = fetched back (or not needed)
   */
  constructor({ storage, now = () => Date.now(), mirror = null } = {}) {
    if (storage === undefined) { try { storage = window.sessionStorage; } catch { storage = null; } }
    this.storage = storage; this.now = now; this.mirror = mirror;
    this.ready = mirror ? Promise.resolve().then(() => mirror.take()).then((json) => {
      if (typeof json !== "string" || !json || this.peek()) return;       // this side already has one (the page was only reloaded): use this side's
      try { const d = JSON.parse(json); if (d && typeof d.key === "string") this.storage.setItem(KEY, json); } catch { /* discard broken data */ }
    }).catch(() => {}) : Promise.resolve();
  }
  /** the marker used to recognise a song: path + size (the cache key includes the modification time, which changes when the same song is copied again; no need to be that strict here) */
  static keyOf(t) { return `${t.path || t.name || ""}|${t.file ? t.file.size : 0}`; }
  /** record once */
  save(track, pos, playing) {
    if (!track) return;
    const json = JSON.stringify({ key: PlaySession.keyOf(track), pos: Math.round((pos || 0) * 10) / 10, playing: !!playing, at: this.now() });
    try { this.storage.setItem(KEY, json); } catch { /* if it cannot be stored, never mind */ }
    if (this.mirror) { try { this.mirror.put(json); } catch { /* if the second copy cannot be stored, never mind either */ } }
  }
  /** forget it (the queue played to its end: there is nothing to continue) */
  clear() {
    try { this.storage.removeItem(KEY); } catch { /* no storage: nothing was kept */ }
    if (this.mirror) { try { this.mirror.put(""); } catch { /* the second copy stays; it names a song that has ended */ } }
  }
  /** the stored entry as is ({ key, pos, playing, at }; missing / broken → null) */
  peek() { try { return JSON.parse(this.storage.getItem(KEY) || "null"); } catch { return null; } }
  /** the last song (still in this batch, playable, not expired) → { track, pos, live }; otherwise null. live = was just playing */
  last(tracks) {
    const d = this.peek();
    if (!d || typeof d.key !== "string" || !(this.now() - d.at < SESSION_KEEP)) return null;
    const track = tracks.find((t) => !t.unplayable && PlaySession.keyOf(t) === d.key);
    return track ? { track, pos: Number.isFinite(d.pos) ? d.pos : 0, live: !!d.playing && this.now() - d.at < SESSION_LIVE } : null;
  }
}
