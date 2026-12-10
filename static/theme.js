// 主題：放在 <head> 同步載入，頁面畫出來前就套用，避免閃一下。
(function () {
  "use strict";
  var KEY = "gnqt.theme";
  var THEMES = [
    { id: "xuan", name: "宣紙", dark: false },
    { id: "celadon", name: "青瓷", dark: false },
    { id: "lotus", name: "蓮暉", dark: false },
    { id: "ink", name: "松煙", dark: true },
    { id: "sandal", name: "檀香", dark: true },
    { id: "night", name: "黛夜", dark: true },
  ];
  var ids = THEMES.map(function (t) { return t.id; });

  function saved() {
    try { var v = localStorage.getItem(KEY); return ids.indexOf(v) >= 0 ? v : null; } catch (e) { return null; }
  }
  function preferred() {
    var dark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
    return dark ? "ink" : "xuan";
  }
  function apply(id) {
    var t = THEMES[ids.indexOf(id)] || THEMES[0];
    var root = document.documentElement;
    root.setAttribute("data-theme", t.id);
    root.style.colorScheme = t.dark ? "dark" : "light";
  }
  apply(saved() || preferred());

  function setTheme(id) {
    apply(id);
    try { localStorage.setItem(KEY, id); } catch (e) { /* 無痕模式等 */ }
  }

  function buildPickers() {
    var current = document.documentElement.getAttribute("data-theme");
    Array.prototype.forEach.call(document.querySelectorAll("select.themepick"), function (sel) {
      sel.innerHTML = "";
      [["淡色", false], ["暗色", true]].forEach(function (g) {
        var og = document.createElement("optgroup");
        og.label = g[0];
        THEMES.forEach(function (t) {
          if (t.dark !== g[1]) return;
          var o = document.createElement("option");
          o.value = t.id; o.textContent = t.name;
          og.appendChild(o);
        });
        sel.appendChild(og);
      });
      sel.value = current;
      sel.addEventListener("change", function () { setTheme(sel.value); });
    });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", buildPickers);
  else buildPickers();

  window.GNQTTheme = { themes: THEMES, set: setTheme, key: KEY };
})();
