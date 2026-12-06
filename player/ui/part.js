// part.js — the common base of a "piece" of the player UI (one class per job).
//
// Every piece holds the same app (a registry: app.playback, app.trackList…, plus the objects everyone uses, app.settings, app.player…).
// To keep the code short, a class declares what it uses (X.uses = ["playback", …], X.shares = ["settings", …]),
// and Part.link adds getters of the same names to its prototype: this.playback is this.app.playback, this.settings is this.app.settings (readable and writable).
// Methods are bound to the object (at construction), so this.togglePlay can be handed directly to events and timers without another wrapper.
/**
 * Bind an object's methods (defined on its class and all parent classes) to it: obj.method can then be passed directly to events, timers and other functions without another wrapper.
 * getters / setters are left alone
 */
export function bindMethods(obj) {
  for (let p = Object.getPrototypeOf(obj); p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) { const d = Object.getOwnPropertyDescriptor(p, k); if (k !== "constructor" && typeof d.value === "function" && !Object.prototype.hasOwnProperty.call(obj, k)) obj[k] = d.value.bind(obj); }
  }
}

export class Part {
  constructor(app) {
    this.app = app;
    bindMethods(this);
  }
  /** add the "what it uses" getters to this class (app.js calls it once per class before building the objects) */
  static link(Cls) {
    for (const k of Cls.uses || []) Object.defineProperty(Cls.prototype, k, { get() { return this.app[k]; }, configurable: true });
    for (const k of Cls.shares || []) Object.defineProperty(Cls.prototype, k, { get() { return this.app[k]; }, set(v) { this.app[k] = v; }, configurable: true });
  }
}
