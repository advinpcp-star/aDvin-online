// Shared in-page confirm dialog (بله / خیر) used by all game clients before
// leaving a match. Self-contained styles so it works on every page/theme.
(function () {
  "use strict";
  var activeRoot = null;

  function ensureStyle() {
    if (document.getElementById("advinCfStyle")) return;
    var st = document.createElement("style");
    st.id = "advinCfStyle";
    st.textContent = [
      ".advin-cf-back{position:fixed;left:0;right:0;top:0;bottom:0;z-index:2147483000;background:rgba(2,6,16,.8);display:flex;align-items:center;justify-content:center;padding:14px;direction:rtl;color:#eef6ff;font-family:Tahoma,Vazirmatn,IRANSans,Arial,sans-serif;box-sizing:border-box;-webkit-tap-highlight-color:transparent;}",
      ".advin-cf-back *{box-sizing:border-box;}",
      ".advin-cf-card{width:min(400px,100%);max-height:88vh;overflow:auto;background:linear-gradient(180deg,#14305c 0%,#071329 100%);border:1.5px solid #e8be5a;border-radius:16px;padding:18px 14px 14px;text-align:center;box-shadow:0 20px 55px rgba(0,0,0,.72);animation:advinCfPop .16s ease-out;}",
      "@keyframes advinCfPop{from{transform:scale(.94);opacity:.5}to{transform:scale(1);opacity:1}}",
      ".advin-cf-title{margin:0 0 8px;font-size:15px;font-weight:900;color:#ffe9a3;}",
      ".advin-cf-msg{font-size:13.5px;line-height:1.95;font-weight:700;color:#eef6ff;margin:0 0 16px;white-space:pre-line;word-break:break-word;}",
      ".advin-cf-actions{display:flex;gap:9px;}",
      ".advin-cf-back .advin-cf-btn{flex:1 1 0;min-height:44px;cursor:pointer;font-family:inherit;font-weight:900;font-size:14px;border-radius:11px;padding:9px 10px;border:1px solid transparent;touch-action:manipulation;text-shadow:none;}",
      ".advin-cf-back .advin-cf-yes{color:#fff;background:linear-gradient(180deg,#e11d48,#9f1239);border-color:#fda4af;box-shadow:0 5px 16px rgba(225,29,72,.35);}",
      ".advin-cf-back .advin-cf-no{color:#e2efff;background:linear-gradient(180deg,#1b3b6e,#0d1f3d);border-color:#3969ab;}",
      ".advin-cf-back .advin-cf-btn:active{transform:translateY(1px);filter:brightness(1.08);}",
      ".advin-cf-back .advin-cf-btn:focus-visible{outline:2px solid #ffe9a3;outline-offset:2px;}",
      "@media (max-width:360px){.advin-cf-card{padding:15px 11px 11px;}.advin-cf-msg{font-size:12.5px;line-height:1.85;}.advin-cf-back .advin-cf-btn{min-height:42px;font-size:13px;}}"
    ].join("");
    (document.head || document.documentElement).appendChild(st);
  }

  function closeActive() {
    if (!activeRoot) return;
    var r = activeRoot;
    activeRoot = null;
    if (r.onKey) document.removeEventListener("keydown", r.onKey, true);
    if (r.node && r.node.parentNode) r.node.parentNode.removeChild(r.node);
  }

  window.advinConfirm = function (opts) {
    if (typeof opts === "string") opts = { message: opts };
    opts = opts || {};
    ensureStyle();
    closeActive();

    var back = document.createElement("div");
    back.className = "advin-cf-back";
    back.setAttribute("role", "dialog");
    back.setAttribute("aria-modal", "true");

    var card = document.createElement("div");
    card.className = "advin-cf-card";

    if (opts.title) {
      var h = document.createElement("h3");
      h.className = "advin-cf-title";
      h.textContent = opts.title;
      card.appendChild(h);
    }

    var msg = document.createElement("div");
    msg.className = "advin-cf-msg";
    msg.textContent = opts.message || "";
    card.appendChild(msg);

    var actions = document.createElement("div");
    actions.className = "advin-cf-actions";

    var noBtn = document.createElement("button");
    noBtn.type = "button";
    noBtn.className = "advin-cf-btn advin-cf-no";
    noBtn.textContent = opts.noText || "خیر";

    var yesBtn = document.createElement("button");
    yesBtn.type = "button";
    yesBtn.className = "advin-cf-btn advin-cf-yes";
    yesBtn.textContent = opts.yesText || "بله";

    actions.appendChild(noBtn);
    actions.appendChild(yesBtn);
    card.appendChild(actions);
    back.appendChild(card);

    var prevFocus = document.activeElement;
    function finish(yes) {
      var r = activeRoot;
      if (!r || r.node !== back) return;
      closeActive();
      try { if (prevFocus && prevFocus.focus) prevFocus.focus(); } catch (_) {}
      if (yes) { if (typeof opts.onYes === "function") opts.onYes(); }
      else if (typeof opts.onNo === "function") opts.onNo();
    }

    var onKey = function (e) {
      if (e && e.key === "Escape") { try { e.preventDefault(); } catch (_) {} finish(false); }
    };
    document.addEventListener("keydown", onKey, true);

    noBtn.addEventListener("click", function () { finish(false); });
    yesBtn.addEventListener("click", function () { finish(true); });
    back.addEventListener("click", function (e) { if (e.target === back) finish(false); });

    (document.body || document.documentElement).appendChild(back);
    activeRoot = { node: back, onKey: onKey };
    try { yesBtn.focus(); } catch (_) {}
  };

  window.advinConfirm.close = function () { closeActive(); };
})();
