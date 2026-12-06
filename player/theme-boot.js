// theme-boot.js — dark / light. Runs first in <head> (a plain script, after player.css and before the page is drawn) so the other colour scheme never flashes on open.
//
// The "Appearance" setting: auto = follow the system, light / dark = fixed. The result goes on <html data-theme="light|dark"> (player.css colours by it),
// together with color-scheme (form controls and scroll bars follow) and the address bar colour (theme-color).
// Other scripts read and write it through window.appTheme (modules use theme.js):
//   appTheme.mode                 "auto" / "light" / "dark" (as chosen in settings)
//   appTheme.setMode(m)           change it (when tapped in settings); saving settings is shell.js's job
//   appTheme.query                used like matchMedia("(prefers-color-scheme: dark)"): .matches = whether it is dark now,
//                                  addEventListener("change", fn) = called only when dark / light really changes (another choice, or the system switching while on "auto")
(function () {
  var mq = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  var mode = "auto", subs = [], last = null;
  try {
    var saved = JSON.parse(localStorage.getItem("prostretch-settings") || "null");      // same as SETTINGS_KEY in shell.js
    if (saved && (saved.theme === "light" || saved.theme === "dark")) mode = saved.theme;
  } catch (e) { /* settings unreadable: follow the system */ }
  function dark() { return mode === "dark" || (mode === "auto" && !!(mq && mq.matches)); }
  function apply() {
    var d = dark(), root = document.documentElement;
    root.setAttribute("data-theme", d ? "dark" : "light");
    root.style.colorScheme = d ? "dark" : "light";
    var metas = document.querySelectorAll('meta[name="theme-color"]');      // address bar / status bar colours: both follow the current mode
    for (var i = 0; i < metas.length; i++) { metas[i].setAttribute("media", "all"); metas[i].setAttribute("content", d ? "#000000" : "#f6f6fa"); }
  }
  function changed() {
    apply();
    var d = dark();
    if (d === last) return;
    last = d;
    subs.slice().forEach(function (f) { try { f(); } catch (e) { console.error(e); } });
  }
  if (mq) {
    var onSystem = function () { if (mode === "auto") changed(); };
    if (mq.addEventListener) mq.addEventListener("change", onSystem); else if (mq.addListener) mq.addListener(onSystem);
  }
  apply(); last = dark();
  window.appTheme = {
    get mode() { return mode; },
    setMode: function (m) { mode = m === "light" || m === "dark" ? m : "auto"; changed(); },
    query: {
      get matches() { return dark(); },
      addEventListener: function (type, fn) { if (type === "change") subs.push(fn); },
      removeEventListener: function (type, fn) { var i = subs.indexOf(fn); if (i >= 0) subs.splice(i, 1); },
    },
  };
})();
