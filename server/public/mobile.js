/* aDvin — mobile viewport helper (v117)
   Pins the visible height of locked game pages to the real visual viewport,
   so the browser URL bar / on-screen keyboard never scroll or shift the game. */
(function () {
  var root = document.documentElement;
  var locked = root.classList.contains("m-app");
  var mq = window.matchMedia
    ? window.matchMedia("(max-width: 760px), (max-height: 520px) and (orientation: landscape) and (pointer: coarse)")
    : null;
  var vv = window.visualViewport;
  var timer = 0;

  try {
    if (window.CSS && CSS.supports && CSS.supports("height", "100svh")) root.classList.add("m-svh");
  } catch (_) {}

  function mobile() { return mq ? mq.matches : window.innerWidth <= 760; }

  function apply(px) {
    if (px) root.style.setProperty("--app-h", Math.round(px) + "px");
    else root.style.removeProperty("--app-h");
  }

  function sync() {
    timer = 0;
    if (!mobile()) { apply(0); return; }
    if (vv) {
      var zoomed = Math.abs((vv.scale || 1) - 1) > 0.01;
      if (!zoomed) { apply(vv.height); return; }
    }
    if (root.classList.contains("m-svh")) { apply(0); return; }
    apply(window.innerHeight);
  }

  function schedule() {
    if (!timer) timer = setTimeout(sync, 30);
  }

  sync();
  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", function () { setTimeout(sync, 250); schedule(); });
  window.addEventListener("pageshow", schedule);
  if (vv) {
    vv.addEventListener("resize", schedule);
    vv.addEventListener("scroll", schedule);
  }
  if (mq) {
    if (mq.addEventListener) mq.addEventListener("change", schedule);
    else if (mq.addListener) mq.addListener(schedule);
  }

  if (locked) {
    window.addEventListener("scroll", function () {
      if (mobile() && (window.scrollY || window.scrollX)) window.scrollTo(0, 0);
    }, { passive: true });
    document.addEventListener("focusin", function () {
      setTimeout(function () { if (mobile()) window.scrollTo(0, 0); sync(); }, 80);
    });
    document.addEventListener("focusout", function () { setTimeout(sync, 150); }, true);
  }
})();
