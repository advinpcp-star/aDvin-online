/* aDvin — mobile viewport helper (v120)
   Pins the visible height of locked game pages to the real visual viewport,
   so the browser URL bar / on-screen keyboard never scroll or shift the game.
   Also adds the mobile-only "اطلاعات بازی" button: on Hokm pages it moves the
   HUD chips and the match-tricks strip into a dropdown panel, so the top of
   the page stays clear for the board and seats. */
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

  /* Hokm (4P + 2P): on phones the top HUD chips and the match-tricks strip at the
     top of the arena are moved into a fixed "اطلاعات بازی" dropdown toggled by a
     small button. The moved elements are kept live by the game client, so the
     dropdown always shows current state. */
  var body = document.body;
  var hud = document.getElementById("modeHud");
  if (body && hud && body.classList.contains("pg-hokm")) {
    var panel = document.createElement("div");
    panel.id = "mInfoPanel";
    panel.className = "m-info-panel";
    body.appendChild(panel);
    var tricks = document.getElementById("matchTricksPanel");
    var hudHome = hud.parentNode, hudNext = hud.nextSibling;
    var tricksHome = tricks ? tricks.parentNode : null, tricksNext = tricks ? tricks.nextSibling : null;
    var placed = false;
    var place = function (on) {
      if (on === placed) return;
      placed = on;
      if (on) {
        panel.appendChild(hud);
        if (tricks) panel.appendChild(tricks);
      } else {
        hudHome.insertBefore(hud, hudNext);
        if (tricks && tricksHome) tricksHome.insertBefore(tricks, tricksNext);
      }
    };
    var btn = document.createElement("button");
    btn.type = "button";
    btn.id = "mInfoBtn";
    btn.className = "m-info-btn";
    btn.textContent = "اطلاعات بازی";
    btn.setAttribute("aria-controls", "mInfoPanel");
    btn.setAttribute("aria-expanded", "false");
    body.appendChild(btn);
    var setOpen = function (on) {
      if (on) root.classList.add("m-info-open");
      else root.classList.remove("m-info-open");
      btn.setAttribute("aria-expanded", on ? "true" : "false");
    };
    var syncPlace = function () {
      var on = mobile();
      place(on);
      if (!on && root.classList.contains("m-info-open")) setOpen(false);
    };
    syncPlace();
    window.addEventListener("resize", syncPlace);
    if (mq) {
      if (mq.addEventListener) mq.addEventListener("change", syncPlace);
      else if (mq.addListener) mq.addListener(syncPlace);
    }
    btn.addEventListener("click", function (e) {
      e.stopPropagation();
      setOpen(!root.classList.contains("m-info-open"));
    });
    document.addEventListener("click", function (e) {
      if (!root.classList.contains("m-info-open")) return;
      if (e.target === btn || btn.contains(e.target)) return;
      if (panel.contains(e.target)) return;
      setOpen(false);
    });
  }
})();
