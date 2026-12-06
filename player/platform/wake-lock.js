// wake-lock.js — keep the screen on while a long job runs (separating stems).
// The page asks for a Screen Wake Lock. The system takes it back whenever the page is hidden, so it is asked for again when the page returns and the job is still running.
// Where there is no such lock, or the system refuses (low power mode), the job runs as usual and the screen turns off by itself.

export class ScreenAwake {
  #want = false;
  #lock = null;
  constructor() {
    document.addEventListener("visibilitychange", () => { if (!document.hidden && this.#want) this.#take(); });
  }
  /** on = the job is running: hold the screen on until set(false) */
  async set(on) {
    this.#want = !!on;
    if (on) await this.#take(); else await this.#drop();
  }
  async #take() {
    if (this.#lock || typeof navigator === "undefined" || !navigator.wakeLock) return;
    try {
      const lock = await navigator.wakeLock.request("screen");
      lock.addEventListener("release", () => { if (this.#lock === lock) this.#lock = null; });
      if (this.#lock) { await lock.release(); return; }        // asked twice at once: one is enough
      this.#lock = lock;
      if (!this.#want) await this.#drop();                     // the job ended while the system was answering
    } catch { /* refused: nothing to hold */ }
  }
  async #drop() {
    const lock = this.#lock; this.#lock = null;
    try { if (lock) await lock.release(); } catch { /* already released by the system */ }
  }
}
