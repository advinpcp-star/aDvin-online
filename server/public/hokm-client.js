// Shared 4-player Hokm client (used by both /hokm.html and /hokm_ai.html).
// The AI page sets window.__ADVIN_AI_HOKM__ = true before loading this file.
(function () {
  "use strict";
  var AI_PAGE = Boolean(window.__ADVIN_AI_HOKM__);
  var Core = window.HokmCore || {};
  var Diag = window.HokmDiag || {
    enabled: false,
    log: function () {},
    measureFrame: function () {},
    now: function () { return (window.performance && performance.now) ? performance.now() : Date.now(); },
    round2: function (n) { return Math.round(Number(n || 0) * 100) / 100; }
  };
  var WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + (location.host || "localhost:3000");
  var urlParams = new URLSearchParams(location.search);
  var roomCode = urlParams.get("room") || "";
  var hostCode = urlParams.get("host") || "";
  var gameMode = AI_PAGE
    ? ((urlParams.get("ai") === "1" || urlParams.get("aiMode") === "1") ? "ai" : (urlParams.get("mode") || (hostCode ? "pvp" : "ai")))
    : (urlParams.get("mode") || (hostCode ? "pvp" : "ai"));
  var isSharedMatch = AI_PAGE ? Boolean(hostCode) : Boolean(hostCode && gameMode !== "ai");
  var isAiQuery = urlParams.get("ai") === "1" || urlParams.get("aiMode") === "1";
  var playerName = urlParams.get("name") || localStorage.getItem("advin_username") || "بازیکن";
  var isAdminSeat0 = urlParams.get("admin") === "1";
  var myRole = urlParams.get("role") === "observer" ? "observer" : "player";
  var mySeat = myRole === "observer" ? -1 : clampSeat(urlParams.get("seat") || 0);

  var SUIT_NAME = Core.SUIT_NAME || { spade: "پیک", heart: "دل", diamond: "خشت", club: "گشنیز" };
  var RULE_NAME = Core.RULE_NAME || { normal: "حکم عادی", nars: "نرس (بدون بریدن)", tak_nars: "تک‌نرس (بدون بریدن)", saras: "سرس (بدون بریدن)" };
  var RANK_LABEL = Core.RANK_LABEL || { 11: "J", 12: "Q", 13: "K", 14: "A" };
  var QUICK_PHRASES = [
    "سلام",
    "عالی بودی",
    "خوب بازی کردی یار",
    "چقد خوبی تو",
    "ما بردیم",
    "بازیت ضعیفه یار",
    "حریف برا سلامتی فقط بازی میکنه :))"
  ];

  var turnSec = clampInt(Number(urlParams.get("turnSec") || 30) || 30, 3, 120);
  var targetScore = [3, 5, 7].indexOf(Number(urlParams.get("targetScore"))) !== -1 ? Number(urlParams.get("targetScore")) : 7;
  var normalParam = AI_PAGE ? (urlParams.get("normal") || urlParams.get("sp_normal")) : urlParams.get("normal");
  var enabledSpecials = {
    normal: normalParam !== "0",
    nars: urlParams.get("nars") !== "0",
    tak_nars: urlParams.get("tak_nars") !== "0",
    saras: urlParams.get("saras") !== "0"
  };

  var ws = null, wsStatus = "connecting", reconnectTimer = null, leavingToRoom = false;
  var syncedOnRoomState = false, errorRetryCount = 0;
  var serverMatch = null;
  var NAMES = [playerName, "بازیکن ۲", "یار ۲", "بازیکن ۳"];
  var hasVotedCancel = false, cancelVotedSeats = {};
  var curRule = null, curTrump = null;
  var lastPlaySentAt = 0;
  var pendingPlay = null;
  var pingTimer = null;
  var bubbleTimers = {};
  var deadlineMs = 0, deadlineKind = null, tickTimer = null, lastTickKey = "";

  var modalOpen = {};
  var lastStatus = "";
  var hudSig = "";
  var handSig = "";
  var handEls = {};
  var obsSig = "";
  var endedSig = "";
  var trumpBtnSig = "";
  var slotSig = ["", "", "", ""];
  var slotClearTimers = [null, null, null, null];
  var nodeSig = ["", "", "", ""];
  var matchTricksSig = "";
  var roundRevealSig = "";
  var roundRevealBoxEl = null, matchTricksPanelEl = null;

  var nodeEls, tbEls, ttEls, scEls, twEls, nameEls, cbEls, slotEls;
  var handRowEl, statusEl, modeHudEl, suitButtonsEl, specialButtonsEl, closedBannerEl;

  function byId(id) { return document.getElementById(id); }
  function escHtml(v) {
    return String(v == null ? "" : v).replace(/[&<>"']/g, function (m) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m];
    });
  }
  function norm(s) { return String(s || "").trim().toLowerCase(); }
  function fmtSigned(n) { var v = Number(n) || 0; return v > 0 ? ("+" + v) : String(v); }
  function fmtScore(n) { var v = Number(n) || 0; return Number.isInteger(v) ? String(v) : v.toFixed(1); }
  function clampInt(n, lo, hi) { n = Math.round(Number(n) || 0); return n < lo ? lo : n > hi ? hi : n; }
  function clampSeat(s) { var n = Math.round(Number(s) || 0); return n < 0 ? 0 : n > 3 ? 3 : n; }
  function isObserver() { return isSharedMatch && myRole === "observer"; }
  function baseSeatNow() { return isObserver() ? 0 : clampSeat(mySeat || 0); }
  function targetLabel(n) { return n === 3 ? "۳ دست" : n === 5 ? "۵ دست" : "۷ دست"; }
  function roomReturnUrl() { return "/index.html?game=hokm" + (roomCode ? ("&room=" + encodeURIComponent(roomCode)) : ""); }

  function setStatus(text) {
    if (text === lastStatus) return;
    lastStatus = text;
    if (statusEl) statusEl.textContent = text;
  }

  function sendWs(payload) {
    try {
      if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(payload)); return true; }
    } catch (e) {}
    return false;
  }

  function setModalOpen(id, open) {
    open = Boolean(open);
    if (open && isObserver() && (id === "trumpModal" || id === "startModal")) return;
    if (modalOpen[id] === open) return;
    modalOpen[id] = open;
    var el = byId(id);
    if (!el) return;
    el.className = "modal" + (id === "trumpModal" ? " trump-dock" : "") + (open ? " open" : "");
    el.style.setProperty("display", open ? "flex" : "none", "important");
  }

  function hideTimers() {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null; }
    deadlineMs = 0; deadlineKind = null; lastTickKey = "";
    var tp = byId("trumpTimerPill");
    if (tp && tp.className !== "trump-timer-wrap") tp.className = "trump-timer-wrap";
    var pill = byId("tm0");
    if (pill && pill.className !== "timer-pill") pill.className = "timer-pill";
  }

  function setCountdown(ms, kind) {
    ms = Number(ms) || 0;
    if (!ms || !kind) { if (deadlineKind !== null || deadlineMs) hideTimers(); return; }
    if (deadlineKind === kind && deadlineMs === ms) return;
    deadlineKind = kind; deadlineMs = ms; lastTickKey = "";
    if (kind === "trump") {
      var p0 = byId("tm0"); if (p0 && p0.className !== "timer-pill") p0.className = "timer-pill";
    } else {
      var pt = byId("trumpTimerPill"); if (pt && pt.className !== "trump-timer-wrap") pt.className = "trump-timer-wrap";
    }
    if (!tickTimer) tickTimer = setInterval(tickCountdown, 200);
    tickCountdown();
  }

  function tickCountdown() {
    if (!deadlineKind || !deadlineMs) return;
    var rem = Math.max(0, deadlineMs - Date.now());
    var total = Math.max(1000, (Number(turnSec) || 30) * 1000);
    var secs = Math.ceil(rem / 1000);
    var pct = Math.max(0, Math.min(100, (rem / total) * 100));
    var warn = rem <= 5000;
    var key = deadlineKind + "|" + secs + "|" + (warn ? 1 : 0);
    if (key !== lastTickKey) {
      lastTickKey = key;
      if (deadlineKind === "trump") {
        var tp = byId("trumpTimerPill");
        if (tp) tp.className = "trump-timer-wrap show" + (warn ? " warn" : "");
        var tt = byId("trumpTimerText"); if (tt) tt.textContent = secs + "s";
      } else {
        var pill = byId("tm0");
        if (pill) pill.className = "timer-pill show" + (warn ? " warn" : "");
        var tv = byId("tv0"); if (tv) tv.textContent = secs + "s";
      }
    }
    if (deadlineKind === "trump") {
      var tb = byId("trumpTimerBar"); if (tb) tb.style.width = pct + "%";
    } else {
      var tf = byId("tf0"); if (tf) tf.style.width = pct + "%";
    }
    if (rem <= 0 && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function showBubbleForSeat(realSeat, text) {
    var vis = ((Number(realSeat || 0) - baseSeatNow()) % 4 + 4) % 4;
    var el = byId("bubble" + vis);
    if (!el) return;
    el.textContent = text;
    el.className = "speech-bubble show";
    clearTimeout(bubbleTimers[vis]);
    bubbleTimers[vis] = setTimeout(function () {
      var cur = byId("bubble" + vis);
      if (cur) cur.className = "speech-bubble";
    }, 4200);
  }

  function appendGameChat(from, text, realSeat) {
    var log = byId("gameChatLog");
    if (log) {
      var row = document.createElement("div");
      row.innerHTML = '<strong style="color:#f3c44b">' + escHtml(from) + ":</strong> " + escHtml(text);
      log.appendChild(row);
      log.scrollTop = log.scrollHeight;
    }
    if (typeof realSeat === "number" && realSeat >= 0 && realSeat <= 3) showBubbleForSeat(realSeat, text);
  }

  function sendGameChatText(text) {
    var clean = String(text || "").trim().slice(0, 120);
    if (!clean) return;
    if (isSharedMatch && hostCode) sendWs({ type: "GAME_CHAT", roomId: roomCode, hostCode: hostCode, name: playerName, text: clean });
    else appendGameChat(playerName, clean, 0);
  }

  function initQuickChat() {
    var box = byId("quickChatRow");
    if (!box) return;
    box.innerHTML = QUICK_PHRASES.map(function (txt) {
      return '<button type="button" class="quick-chat-btn" data-q="' + escHtml(txt) + '">' + escHtml(txt) + "</button>";
    }).join("");
    box.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest(".quick-chat-btn") : null;
      if (!btn) return;
      sendGameChatText(btn.getAttribute("data-q") || "");
    });
  }

  function updateCancelVoteButton(votesCount, requiredCount) {
    var btn = byId("cancelVoteBtn");
    if (!btn) return;
    if (!isSharedMatch || isObserver()) { btn.style.display = "none"; return; }
    btn.style.display = "inline-block";
    var v = Number(votesCount || 0);
    var req = Number(requiredCount || 3);
    var txt = (hasVotedCancel ? "لغو شد ✓ (بازپس‌گیری " : "لغو بازی (") + v + "/" + req + ")";
    if (btn.textContent !== txt) btn.textContent = txt;
    btn.disabled = false;
  }

  function showNoticeAndExit(title, message) {
    hideTimers();
    setModalOpen("trumpModal", false);
    setModalOpen("startModal", false);
    setModalOpen("endModal", false);
    setModalOpen("leaveConfirmModal", false);
    byId("noticeTitle").textContent = title;
    byId("noticeText").textContent = message;
    setModalOpen("noticeModal", true);
  }

  function renderXpSummary(summary) {
    var box = byId("xpSummaryBox");
    if (!box) return;
    if (!summary || !Array.isArray(summary.players) || !summary.players.length) {
      if (box.style.display !== "none") box.style.display = "none";
      if (box.innerHTML !== "") box.innerHTML = "";
      return;
    }
    var meKey = norm(playerName || localStorage.getItem("advin_username"));
    var sortedPlayers = summary.players.slice().sort(function (a, b) {
      var sa = Number(a.matchEarnedScore != null ? a.matchEarnedScore : (a.ladderDelta || 0));
      var sb = Number(b.matchEarnedScore != null ? b.matchEarnedScore : (b.ladderDelta || 0));
      if (sb !== sa) return sb - sa;
      var ta = Number(a.totalTricks || 0);
      var tb = Number(b.totalTricks || 0);
      if (tb !== ta) return tb - ta;
      if (Boolean(b.won) !== Boolean(a.won)) return (b.won ? 1 : 0) - (a.won ? 1 : 0);
      return Number(b.deltaXp || 0) - Number(a.deltaXp || 0);
    });
    var rowsHtml = sortedPlayers.map(function (p, idx) {
      var gain = Number(p.deltaXp || 0);
      var earnedScore = Number(p.matchEarnedScore != null ? p.matchEarnedScore : (p.ladderDelta || 0));
      var ladderDelta = Number(p.ladderDelta || 0);
      var ladderTotal = Number(p.ladderPoints || 0);
      var totalTricks = Number(p.totalTricks || 0);
      var isMe = !p.isBot && meKey && norm(p.name) === meKey;
      if (isMe) {
        localStorage.setItem("advin_level", String(p.level || 1));
        localStorage.setItem("advin_xp", String(p.xp || 0));
        localStorage.setItem("advin_next_xp", String(p.nextLevelXp || 0));
        localStorage.setItem("advin_xp_pct", String(p.xpPct || 0));
        localStorage.setItem("advin_ladder_pts", String(ladderTotal));
        if (typeof p.onlinePoints === "number") localStorage.setItem("advin_online_pts", String(p.onlinePoints));
      }
      var uidText = p.uid != null && String(p.uid) !== "" ? String(p.uid) : "-";
      var botTag = p.isBot ? ' <span style="color:#5eead4">[بات]</span>' : "";
      return "<tr>" +
        "<td><strong>#" + (idx + 1) + " " + escHtml(p.name) + "</strong>" + botTag + "</td>" +
        '<td style="direction:ltr;text-align:right">' + escHtml(uidText) + "</td>" +
        "<td>Lv." + (p.level || 1) + "</td>" +
        "<td><strong>" + fmtScore(earnedScore) + "</strong></td>" +
        "<td>" + totalTricks + " دست</td>" +
        '<td class="' + (p.won ? "xp-win" : "xp-lose") + '">' + (p.won ? "برد" : "باخت") + "</td>" +
        '<td><span class="xp-gain ' + (gain === 0 ? "zero" : "") + '">+' + gain + " XP</span></td>" +
        '<td><span class="ladder-gain ' + (ladderDelta < 0 ? "neg" : "") + '">' + fmtSigned(ladderDelta) + "</span></td>" +
        "<td><strong>" + fmtScore(ladderTotal) + "</strong></td>" +
        "</tr>";
    }).join("");
    var noLadderNote = summary.ladderApplied === false
      ? ' <span style="color:#93a3bd">(بازی با هوش مصنوعی — لدر تغییری نکرد)</span>'
      : "";
    box.innerHTML =
      '<div class="xp-summary-title"><span>نتیجه، XP و لدر حکم ۴ نفره بازیکنان' + noLadderNote + '</span><span>رده‌بندی بر اساس امتیاز بازی</span></div>' +
      '<table class="xp-table">' +
        "<thead><tr><th>بازیکن</th><th>UID</th><th>لول</th><th>امتیاز بازی</th><th>کل دست</th><th>نتیجه</th><th>XP</th><th>تغییر لدر ۴ نفره</th><th>کل لدر ۴ نفره</th></tr></thead>" +
        "<tbody>" + rowsHtml + "</tbody>" +
      "</table>";
    box.style.display = "block";
  }

  function updateModeHud() {
    if (!modeHudEl) return;
    var activeRule = (curRule && curRule !== "normal") ? curRule : null;
    var netLbl = wsStatus === "online" ? "سرور متصل" : (wsStatus === "connecting" ? "اتصال به سرور..." : "قطع اتصال");
    var netCls = wsStatus === "online" ? "net-ok" : (wsStatus === "connecting" ? "net-wait" : "net-off");
    var modeLbl = isSharedMatch ? ((AI_PAGE ? "میز AI #" : "میز مشترک #") + hostCode) : "حالت هوش مصنوعی (AI)";
    var chips = ['<span class="mode-chip active-trump">' + escHtml(modeLbl) + "</span>"];
    if (isObserver()) chips.push('<span class="mode-chip obs-chip">ناظر</span>');
    chips.push('<span class="mode-chip ' + netCls + '">' + netLbl + "</span>");
    chips.push('<span class="mode-chip target">' + targetLabel(targetScore) + "</span>");
    if (enabledSpecials.normal) chips.push('<span class="mode-chip' + (curRule === "normal" && curTrump ? " active-trump" : "") + '">حکم اصلی</span>');
    if (enabledSpecials.nars) chips.push('<span class="mode-chip' + (activeRule === "nars" ? " active-rule" : "") + '">نرس</span>');
    if (enabledSpecials.saras) chips.push('<span class="mode-chip' + (activeRule === "saras" ? " active-rule" : "") + '">سرس</span>');
    if (enabledSpecials.tak_nars) chips.push('<span class="mode-chip' + (activeRule === "tak_nars" ? " active-rule" : "") + '">تک‌نرس</span>');
    if (curRule === "normal" && curTrump) chips.push('<span class="mode-chip active-trump">خال: ' + escHtml(SUIT_NAME[curTrump] || curTrump) + "</span>");
    var sig = chips.join("");
    if (sig === hudSig) return;
    hudSig = sig;
    modeHudEl.innerHTML = sig;
  }

  function renderTrumpButtons() {
    var sp = enabledSpecials;
    var sig = (sp.normal !== false ? "1" : "0") + (sp.nars ? "1" : "0") + (sp.tak_nars ? "1" : "0") + (sp.saras ? "1" : "0");
    if (sig === trumpBtnSig) return;
    trumpBtnSig = sig;
    var suitHtml = "";
    if (sp.normal !== false) {
      suitHtml = '<button type="button" data-rule="normal" data-suit="spade">پیک</button>' +
        '<button type="button" data-rule="normal" data-suit="heart">دل</button>' +
        '<button type="button" data-rule="normal" data-suit="diamond">خشت</button>' +
        '<button type="button" data-rule="normal" data-suit="club">گشنیز</button>';
    }
    if (suitButtonsEl) suitButtonsEl.innerHTML = suitHtml;
    var h = "";
    if (sp.saras) h += '<button type="button" data-rule="saras" data-suit="">سرس</button>';
    if (sp.nars) h += '<button type="button" data-rule="nars" data-suit="">نرس</button>';
    if (sp.tak_nars) h += '<button type="button" data-rule="tak_nars" data-suit="">تک‌نرس</button>';
    if (specialButtonsEl) specialButtonsEl.innerHTML = h;
  }

  function renderPatternCard(c, mode) {
    var lbl = RANK_LABEL[c.rank] || String(c.rank);
    var bellyTop = c.rank === 13 ? "♛" : lbl;
    var suitLbl = SUIT_NAME[c.suit] || "";
    var cls = "p-card s-" + c.suit + (mode === "playable" ? " playable" : mode === "dim" ? " dim" : "");
    var attr = mode === "playable" ? ' data-card-id="' + escHtml(c.id) + '"' : "";
    return '<div class="' + cls + '"' + attr + '><div class="top-rank"><span>' + lbl + '</span><span class="suit-lbl">' + suitLbl + '</span></div><div class="belly"><span>' + bellyTop + '</span><span class="suit-mid">' + suitLbl + "</span></div></div>";
  }

  function openEndModal(team1Won, xpSummary, teamA, teamB) {
    var box = byId("endBox"), icon = byId("endIcon"), title = byId("endTitle"), sub = byId("endSub");
    if (box) box.className = "modal-box end-box " + (team1Won ? "win" : "lose");
    if (icon) icon.textContent = team1Won ? "🏆" : "😔";
    if (title) title.textContent = team1Won ? "برنده شدید" : "بازنده شدید";
    if (sub) sub.textContent = "مسابقه به پایان رسید.";
    byId("endScoreUs").textContent = "تیم ۱: " + teamA + " دست";
    byId("endScoreThem").textContent = "تیم ۲: " + teamB + " دست";
    renderXpSummary(xpSummary || (serverMatch && serverMatch.xpSummary) || null);
    setModalOpen("endModal", true);
  }

  function renderObserverPanel(srv) {
    var seats = Array.isArray(srv.seats) ? srv.seats : [];
    var ruleText = srv.rule === "normal"
      ? ("حکم: " + (srv.trump ? (SUIT_NAME[srv.trump] || srv.trump) : "در حال انتخاب"))
      : (RULE_NAME[srv.rule] || srv.rule || "عادی");
    var hakemName = (seats[srv.hakem] && seats[srv.hakem].name) ? seats[srv.hakem].name : "نامشخص";
    var turnName = (seats[srv.turn] && seats[srv.turn].name) ? seats[srv.turn].name : "نامشخص";
    var seatChips = seats.map(function (s, idx) {
      var n = s && s.name ? s.name : ("صندلی " + (idx + 1));
      var hc = (s && typeof s.handCount === "number") ? s.handCount : 0;
      var tp = (Array.isArray(srv.tricksP) && typeof srv.tricksP[idx] === "number") ? srv.tricksP[idx] : 0;
      return '<span class="obs-seat-chip">' + escHtml(n) + " · " + hc + " برگ · " + tp + " دست‌های گرفته شده</span>";
    }).join("");
    var sig = [ruleText, srv.teamA, srv.tricksA, srv.teamB, srv.tricksB, hakemName, turnName, seatChips].join("|");
    if (sig === obsSig) return;
    obsSig = sig;
    handEls = {};
    handRowEl.innerHTML =
      '<div class="obs-panel">' +
        '<div class="obs-note">شما ناظر هستید — دست بازیکنان سانسور شده و فقط برگ‌های روی زمین نمایش داده می‌شوند.</div>' +
        '<div class="obs-stats">' +
          '<span class="obs-pill">' + escHtml(ruleText) + "</span>" +
          '<span class="obs-pill">تیم ۱: ' + Number(srv.teamA || 0) + " دست (این دور: " + Number(srv.tricksA || 0) + " دست‌های گرفته شده)</span>" +
          '<span class="obs-pill">تیم ۲: ' + Number(srv.teamB || 0) + " دست (این دور: " + Number(srv.tricksB || 0) + " دست‌های گرفته شده)</span>" +
          '<span class="obs-pill">حاکم: ' + escHtml(hakemName) + "</span>" +
          '<span class="obs-pill">نوبت: ' + escHtml(turnName) + "</span>" +
        "</div>" +
        '<div class="obs-seats">' + seatChips + "</div>" +
      "</div>";
  }

  // Keyed hand renderer: reuses existing .p-card nodes by card id and only
  // toggles classes / moves nodes, so playing a card no longer rebuilds the
  // whole hand's DOM (which caused the stutter on card play).
  function buildCardEl(c) {
    var wrap = document.createElement("div");
    wrap.innerHTML = renderPatternCard(c, "normal");
    var el = wrap.firstChild;
    if (el) el.setAttribute("data-card-id", c.id);
    return el;
  }

  function renderHand(myHandCards, myTurnPlay, playableMap) {
    var t0 = Diag.now();
    var playableCount = 0;
    var nextIds = [];
    var i, c, el, mode, cls;
    for (i = 0; i < myHandCards.length; i++) {
      c = myHandCards[i];
      el = handEls[c.id];
      if (!el) {
        el = buildCardEl(c);
        handEls[c.id] = el;
      }
      mode = myTurnPlay ? (playableMap[c.id] ? "playable" : "dim") : "normal";
      if (mode === "playable") playableCount++;
      cls = "p-card s-" + c.suit + (mode === "playable" ? " playable" : mode === "dim" ? " dim" : "");
      if (el.className !== cls) el.className = cls;
      var current = handRowEl.children[i];
      if (current !== el) handRowEl.insertBefore(el, current || null);
      nextIds.push(c.id);
    }
    while (handRowEl.children.length > nextIds.length) handRowEl.removeChild(handRowEl.lastChild);
    var nextSet = {};
    for (i = 0; i < nextIds.length; i++) nextSet[nextIds[i]] = 1;
    for (var id in handEls) {
      if (Object.prototype.hasOwnProperty.call(handEls, id) && !nextSet[id]) delete handEls[id];
    }
    var workMs = Diag.round2(Diag.now() - t0);
    Diag.measureFrame("render_hand", { cards: myHandCards.length, playable: playableCount }, workMs);
  }

  function syncCancelBadges() {
    var baseSeat = baseSeatNow();
    var playedVis = [false, false, false, false];
    if (serverMatch && Array.isArray(serverMatch.trick)) {
      for (var ti = 0; ti < serverMatch.trick.length; ti++) {
        var it = serverMatch.trick[ti];
        playedVis[((Number(it.player) || 0) - baseSeat + 4) % 4] = true;
      }
    }
    for (var vis = 0; vis < 4; vis++) {
      var realSeat = (baseSeat + vis) % 4;
      var voted = Boolean(cancelVotedSeats[realSeat]);
      var node = nodeEls[vis];
      if (node) {
        node.classList.toggle("has-played", playedVis[vis]);
        node.classList.toggle("has-cancel", voted);
        nodeSig[vis] = "";
      }
      var cb = cbEls[vis];
      if (cb) {
        var cbc = voted ? "cancel-badge show" : "cancel-badge";
        if (cb.className !== cbc) cb.className = cbc;
      }
    }
  }

  // Sum of tricks taken by each of the 4 players over the whole match
  // (same panel as Hokm 2P, but with all four seats listed).
  function renderMatchTricks(srv, baseSeat) {
    if (!matchTricksPanelEl) matchTricksPanelEl = byId("matchTricksPanel");
    if (!matchTricksPanelEl) return;
    var phase = srv && srv.phase ? srv.phase : "";
    var show = Boolean(srv) && phase !== "lobby" && phase !== "ended";
    if (!show) {
      if (matchTricksSig !== "") { matchTricksSig = ""; matchTricksPanelEl.className = "match-tricks-panel"; matchTricksPanelEl.innerHTML = ""; }
      return;
    }
    var total = Array.isArray(srv.totalTricksP) ? srv.totalTricksP : [0, 0, 0, 0];
    var seats = Array.isArray(srv.seats) ? srv.seats : [];
    var html = '<span class="match-tricks-head">مجموع دست‌های گرفته‌شده</span>';
    for (var vis = 0; vis < 4; vis++) {
      var rs = (baseSeat + vis) % 4;
      var si = seats[rs];
      var nm = (si && si.name) ? si.name : ("صندلی " + (rs + 1));
      var sym = vis === 0 ? "شما" : (vis === 2 ? "یار" : ("حریف " + (vis === 1 ? "چپ" : "راست")));
      var n = Number(total[rs]) || 0;
      html += '<span class="match-tricks-item"><strong>' + n + '</strong><span>' + escHtml(nm) + '</span>' +
        '<span class="mt-sym">(' + escHtml(sym) + ')</span></span>';
    }
    if (html !== matchTricksSig) {
      matchTricksSig = html;
      matchTricksPanelEl.innerHTML = html;
    }
    if (matchTricksPanelEl.className !== "match-tricks-panel show") matchTricksPanelEl.className = "match-tricks-panel show";
  }

  // End-of-round reveal: the cards still in each of the 4 hands (when a round
  // ends before everyone ran out of cards).
  function renderRoundReveal(srv, baseSeat) {
    if (!roundRevealBoxEl) roundRevealBoxEl = byId("roundRevealBox");
    if (!roundRevealBoxEl) return;
    var show = Boolean(srv) && srv.pendingKind === "round_wait" && Array.isArray(srv.roundEndReveal);
    if (!show) {
      if (roundRevealSig !== "") {
        roundRevealSig = "";
        roundRevealBoxEl.className = "round-reveal-box";
        roundRevealBoxEl.innerHTML = "";
      }
      return;
    }
    var reveal = srv.roundEndReveal;
    var seats = Array.isArray(srv.seats) ? srv.seats : [];
    var html = '<div class="round-reveal-title">برگ‌های باقی‌ماندهٔ هر ۴ بازیکن</div>';
    for (var vis = 0; vis < 4; vis++) {
      var rs = (baseSeat + vis) % 4;
      var si = seats[rs];
      var nm = (si && si.name) ? si.name : ("صندلی " + (rs + 1));
      var roleTxt = vis === 0 ? "شما" : (vis === 2 ? "یار" : ("حریف " + (vis === 1 ? "چپ" : "راست")));
      var cards = Array.isArray(reveal[rs]) ? reveal[rs] : [];
      var rt = (Array.isArray(srv.roundTricksP) ? Number(srv.roundTricksP[rs]) : 0) || 0;
      html += '<div class="round-reveal-row"><span class="round-reveal-name">' + escHtml(nm) + ' (' + escHtml(roleTxt) + ') — ' + rt + ' دست</span>' +
        '<span class="round-reveal-cards">' +
        (cards.length
          ? cards.map(function (c) { return renderPatternCard(c, "normal"); }).join("")
          : '<span class="round-reveal-empty">کارتی نماند</span>') +
        '</span></div>';
    }
    if (html !== roundRevealSig) {
      roundRevealSig = html;
      roundRevealBoxEl.innerHTML = html;
    }
    if (roundRevealBoxEl.className !== "round-reveal-box show") roundRevealBoxEl.className = "round-reveal-box show";
  }

  function renderState(srv) {
    if (!srv) return;
    var tRender = Diag.now();
    serverMatch = srv;
    if (closedBannerEl && closedBannerEl.className !== "closed-banner") closedBannerEl.className = "closed-banner";

    var obsMode = isObserver();
    var baseSeat = baseSeatNow();

    if ([3, 5, 7].indexOf(Number(srv.targetScore)) !== -1) targetScore = Number(srv.targetScore);
    if (Number(srv.turnSec)) turnSec = clampInt(Number(srv.turnSec), 3, 120);
    if (srv.specials) {
      enabledSpecials = {
        normal: srv.specials.normal !== false,
        nars: srv.specials.nars !== false,
        tak_nars: srv.specials.tak_nars !== false,
        saras: srv.specials.saras !== false
      };
    }

    var seats = Array.isArray(srv.seats) ? srv.seats : [];
    var rotNames = ["صندلی ۱", "بازیکن ۲", "یار ۲", "بازیکن ۳"];
    var rotTricks = [0, 0, 0, 0], rotHandCount = [0, 0, 0, 0];
    for (var vis = 0; vis < 4; vis++) {
      var rs = (baseSeat + vis) % 4;
      var si = seats[rs];
      var nm = si && si.name ? si.name : ("صندلی " + (rs + 1));
      if (AI_PAGE && vis === 0 && (!si || si.isBot) && !obsMode && playerName) nm = playerName;
      rotNames[vis] = nm + (si && si.isBot ? " 🤖" : "");
      rotTricks[vis] = (srv.tricksP && typeof srv.tricksP[rs] === "number") ? srv.tricksP[rs] : 0;
      rotHandCount[vis] = (si && typeof si.handCount === "number") ? si.handCount : 0;
    }
    var myHandCards = (!obsMode && Array.isArray(srv.myHand)) ? srv.myHand : [];
    if (!obsMode) rotHandCount[0] = myHandCards.length;
    NAMES = rotNames;

    renderMatchTricks(srv, baseSeat);
    renderRoundReveal(srv, baseSeat);

    if (typeof srv.cancelVotesCount === "number") updateCancelVoteButton(srv.cancelVotesCount, srv.cancelVotesRequired || 3);
    if (Array.isArray(srv.cancelVotesSeats)) {
      cancelVotedSeats = {};
      for (var sci = 0; sci < srv.cancelVotesSeats.length; sci++) cancelVotedSeats[Number(srv.cancelVotesSeats[sci])] = true;
    }

    if (srv.phase === "lobby") {
      curRule = null; curTrump = null;
      hideTimers();
      setModalOpen("trumpModal", false);
      setModalOpen("endModal", false);
      if (endedSig) { endedSig = ""; renderXpSummary(null); }
      setModalOpen("startModal", !obsMode && (mySeat === 0 || isAdminSeat0));
      setStatus(srv.statusText || (obsMode ? "در انتظار شروع بازی (ناظر)..." : "در انتظار شروع بازی توسط هاست..."));
      if (obsMode) renderObserverPanel(srv);
      updateModeHud();
      return;
    }

    setModalOpen("startModal", false);

    var hakemRel = ((Number(srv.hakem) || 0) - baseSeat + 4) % 4;
    var turnRel = ((Number(srv.turn) || 0) - baseSeat + 4) % 4;
    var trickArr = Array.isArray(srv.trick) ? srv.trick : [];
    var trickByVis = [null, null, null, null];
    var playedVis = [false, false, false, false];
    for (var ti = 0; ti < trickArr.length; ti++) {
      var it = trickArr[ti];
      var v = ((Number(it.player) || 0) - baseSeat + 4) % 4;
      trickByVis[v] = it.card;
      playedVis[v] = true;
    }
    var phase = srv.phase || "playing";
    var ended = phase === "ended";
    var dealing = phase === "trump";
    var rule = (srv.rule === "nars" || srv.rule === "tak_nars" || srv.rule === "saras") ? srv.rule : "normal";
    var trump = rule === "normal" ? (srv.trump || null) : null;
    curRule = rule; curTrump = trump;

    var trumpLabel = rule === "saras" ? "سرس" : rule === "nars" ? "نرس" : rule === "tak_nars" ? "تک‌نرس" : (trump ? (SUIT_NAME[trump] || trump) : "");
    var team1Holder = (hakemRel % 2 === 0) ? hakemRel : 0;
    var team2Holder = (hakemRel % 2 === 1) ? hakemRel : 1;
    var teamA = Number(srv.teamA || 0), teamB = Number(srv.teamB || 0);
    var tricksA = Number(srv.tricksA || 0), tricksB = Number(srv.tricksB || 0);

    for (vis = 0; vis < 4; vis++) {
      var isHakem = hakemRel === vis;
      var voted = Boolean(cancelVotedSeats[(baseSeat + vis) % 4]);
      var cls = "player-node" + (vis === 0 ? " bot-seat" : vis === 2 ? " top-seat" : "") +
        (isHakem ? " hakem" : "") +
        (!ended && !dealing && turnRel === vis ? " turn" : "") +
        (playedVis[vis] ? " has-played" : "") +
        (voted ? " has-cancel" : "");
      var ttTxt = (isHakem && trumpLabel) ? trumpLabel : "";
      var scTxt = "", scCls = "score-chip";
      if (vis === team1Holder) { scTxt = "تیم ۱: " + teamA + " دست"; scCls = "score-chip show"; }
      else if (vis === team2Holder) { scTxt = "تیم ۲: " + teamB + " دست"; scCls = "score-chip show"; }
      var twTxt = "", twCls = "team-won-text";
      if (vis === team1Holder && tricksA > 0) { twTxt = tricksA + " دست‌های گرفته شده"; twCls = "team-won-text show"; }
      else if (vis === team2Holder && tricksB > 0) { twTxt = tricksB + " دست‌های گرفته شده"; twCls = "team-won-text show"; }
      var nameTxt = vis === 0
        ? (obsMode ? (rotNames[0] + " (ناظر)") : (rotNames[0] + " (" + rotHandCount[0] + ")"))
        : rotNames[vis];
      var sig = cls + "|" + rotTricks[vis] + "|" + ttTxt + "|" + scTxt + "|" + twTxt + "|" + nameTxt;
      if (sig === nodeSig[vis]) continue;
      nodeSig[vis] = sig;
      if (nodeEls[vis]) nodeEls[vis].className = cls;
      if (tbEls[vis]) tbEls[vis].textContent = rotTricks[vis];
      if (ttEls[vis]) { ttEls[vis].textContent = ttTxt; ttEls[vis].className = ttTxt ? "trump-tag show" : "trump-tag"; }
      if (scEls[vis]) { scEls[vis].textContent = scTxt; scEls[vis].className = scCls; }
      if (twEls[vis]) { twEls[vis].textContent = twTxt; twEls[vis].className = twCls; }
      if (nameEls[vis]) nameEls[vis].textContent = nameTxt;
      if (cbEls[vis]) {
        var cbc = voted ? "cancel-badge show" : "cancel-badge";
        if (cbEls[vis].className !== cbc) cbEls[vis].className = cbc;
      }
    }

    for (vis = 0; vis < 4; vis++) {
      var card = trickByVis[vis];
      var slot = card ? (card.suit + "_" + card.rank) : "";
      if (slot === slotSig[vis]) continue;
      slotSig[vis] = slot;
      var slotEl = slotEls[vis];
      if (!slotEl) continue;
      if (slotClearTimers[vis]) { clearTimeout(slotClearTimers[vis]); slotClearTimers[vis] = null; }
      if (card) {
        slotEl.classList.remove("slot-out");
        slotEl.innerHTML = renderPatternCard(card, "normal");
      } else if (slotEl.innerHTML) {
        // Fade the collected trick out briefly instead of clearing it in one frame.
        slotEl.classList.add("slot-out");
        slotClearTimers[vis] = setTimeout((function (el, v) {
          return function () {
            slotClearTimers[v] = null;
            if (slotSig[v] !== "") return;
            el.classList.remove("slot-out");
            el.innerHTML = "";
          };
        })(slotEl, vis), 160);
      }
    }

    setStatus(srv.statusText || (phase === "trump" ? "در حال انتخاب حکم..." : ended ? "مسابقه به پایان رسید." : "در حال بازی..."));

    if (obsMode) {
      renderObserverPanel(srv);
      setModalOpen("trumpModal", false);
    } else {
      var myTurnPlay = phase === "playing" && Number(srv.turn) === Number(baseSeat) && trickArr.length < 4;
      var playableMap = null;
      var hSig = myTurnPlay ? "P" : "N";
      if (myTurnPlay) {
        var pIds = Array.isArray(srv.playableIds) ? srv.playableIds : [];
        playableMap = {};
        for (var pi = 0; pi < pIds.length; pi++) playableMap[pIds[pi]] = 1;
        hSig += ":" + pIds.join(",");
      }
      for (var hi = 0; hi < myHandCards.length; hi++) hSig += "|" + myHandCards[hi].id;
      if (hSig !== handSig) {
        handSig = hSig;
        renderHand(myHandCards, myTurnPlay, playableMap);
      }
      var amHakem = Number(srv.hakem) === Number(baseSeat);
      if (phase === "trump" && amHakem) {
        renderTrumpButtons();
        setModalOpen("trumpModal", true);
      } else {
        setModalOpen("trumpModal", false);
      }
    }

    if (obsMode) {
      hideTimers();
    } else {
      var cdMs = Number(srv.turnDeadline) || 0;
      if (phase === "trump" && Number(srv.hakem) === Number(mySeat)) {
        if (AI_PAGE && !cdMs) cdMs = Date.now() + (Number(srv.turnSec || turnSec || 30) * 1000);
        if (cdMs) setCountdown(cdMs, "trump"); else hideTimers();
      } else if (phase === "playing" && Number(srv.turn) === Number(mySeat) && trickArr.length < 4 && cdMs) {
        setCountdown(cdMs, "turn");
      } else {
        hideTimers();
      }
    }

    if (ended) {
      var eSig = (srv.winnerTeam || "") + "|" + teamA + "|" + teamB + "|" + (srv.xpSummary ? JSON.stringify(srv.xpSummary).length : 0);
      if (eSig !== endedSig) {
        endedSig = eSig;
        openEndModal(srv.winnerTeam === "A", srv.xpSummary || null, teamA, teamB);
      }
      setModalOpen("endModal", true);
    } else {
      if (endedSig) { endedSig = ""; renderXpSummary(null); }
      setModalOpen("endModal", false);
    }

    updateModeHud();
    var renderMs = Diag.round2(Diag.now() - tRender);
    if (renderMs >= 8) Diag.log("render_state_slow", { ms: renderMs, phase: phase, cards: myHandCards.length, trick: trickArr.length });
  }

  function syncSharedRole() {
    if (!isSharedMatch || !hostCode) return;
    if (isObserver()) sendWs({ type: "JOIN_OBSERVER", roomId: roomCode, hostCode: hostCode, name: playerName });
    else sendWs({ type: "JOIN_HOST", code: hostCode, name: playerName });
    sendWs({ type: "SYNC_MATCH", hostCode: hostCode, name: playerName });
  }

  function matchHostOk(msg) {
    if (!msg) return false;
    if (AI_PAGE) {
      if (!isSharedMatch) return true;
      return !msg.hostCode || msg.hostCode === hostCode;
    }
    if (!isSharedMatch) return false;
    return !msg.hostCode || msg.hostCode === hostCode;
  }

  function handleMessage(msg) {
    if (!msg || !msg.type) return;
    var t = msg.type;

    if (t === "PONG") {
      var rttMs = Date.now() - Number(msg.t || 0);
      Diag.log("ping_rtt", { rttMs: rttMs, hasSrv: Boolean(msg.srv) });
      return;
    }

    if (t === "ROOM_STATE") {
      if (isSharedMatch && hostCode && !serverMatch && !syncedOnRoomState) {
        syncedOnRoomState = true;
        syncSharedRole();
      }
      return;
    }

    if (t === "MATCH_START") {
      if (msg.hostCode && hostCode && msg.hostCode !== hostCode) return;
      if (!AI_PAGE && !isSharedMatch) return;
      errorRetryCount = 0;
      if (msg.role === "observer") { myRole = "observer"; mySeat = -1; }
      else if (msg.role === "player") {
        myRole = "player";
        if (typeof msg.seat === "number" && msg.seat >= 0) mySeat = clampSeat(msg.seat);
      }
      if ([3, 5, 7].indexOf(Number(msg.targetScore)) !== -1) targetScore = Number(msg.targetScore);
      if (Number(msg.turnSec)) turnSec = clampInt(Number(msg.turnSec), 3, 120);
      if (msg.specials) {
        enabledSpecials = {
          normal: msg.specials.normal !== false,
          nars: msg.specials.nars !== false,
          tak_nars: msg.specials.tak_nars !== false,
          saras: msg.specials.saras !== false
        };
      }
      updateModeHud();
      if (msg.aiMode || AI_PAGE) {
        setTimeout(function () {
          if (leavingToRoom) return;
          if (!serverMatch || (serverMatch.phase === "trump" && (!serverMatch.myHand || !serverMatch.myHand.length))) {
            sendWs({ type: "SYNC_MATCH", hostCode: hostCode || msg.hostCode || "", name: playerName, roomId: roomCode });
          }
        }, 400);
      }
      return;
    }

    if (t === "MATCH_STATE") {
      if (!matchHostOk(msg)) return;
      errorRetryCount = 0;
      var seatsArr = (msg.state && Array.isArray(msg.state.seats)) ? msg.state.seats : [];
      var mySeatByName = -1;
      for (var si = 0; si < seatsArr.length; si++) {
        var s = seatsArr[si];
        if (s && !s.isBot && norm(s.name) === norm(playerName)) { mySeatByName = Number(s.seat); break; }
      }
      if (mySeatByName >= 0) {
        myRole = "player";
        mySeat = mySeatByName;
      } else if ((AI_PAGE || isAiQuery) && urlParams.get("role") === "player") {
        myRole = "player";
        mySeat = clampSeat(urlParams.get("seat") || 0);
      } else {
        if (msg.role === "observer" || msg.role === "player") myRole = msg.role;
        if (typeof msg.mySeat === "number") mySeat = msg.mySeat;
        if (myRole === "observer") mySeat = -1;
      }
      renderState(msg.state);
      if (pendingPlay) {
        var pp = pendingPlay;
        pendingPlay = null;
        var applied = false;
        if (msg.state) {
          var inTrick = Array.isArray(msg.state.trick) && msg.state.trick.some(function (it) { return it && it.card && it.card.id === pp.cardId; });
          var inHand = Array.isArray(msg.state.myHand) && msg.state.myHand.some(function (c) { return c && c.id === pp.cardId; });
          applied = inTrick || !inHand;
        }
        Diag.log("play_ack", { cardId: pp.cardId, rttMs: Date.now() - pp.sentAt, applied: applied });
      }
      return;
    }

    if (t === "GAME_CHAT" && msg.hostCode === hostCode) {
      appendGameChat(msg.from || "بازیکن", msg.text || "", msg.seat);
      return;
    }

    if (t === "CANCEL_VOTE_UPDATE" && msg.hostCode === hostCode) {
      var isRevoked = Boolean(msg.revoked);
      if (norm(msg.voter) === norm(playerName)) hasVotedCancel = !isRevoked;
      cancelVotedSeats = {};
      if (Array.isArray(msg.cancelVotesSeats)) {
        for (var ci = 0; ci < msg.cancelVotesSeats.length; ci++) cancelVotedSeats[Number(msg.cancelVotesSeats[ci])] = true;
      }
      if (!isRevoked && typeof msg.voterSeat === "number" && msg.voterSeat >= 0) cancelVotedSeats[Number(msg.voterSeat)] = true;
      updateCancelVoteButton(msg.votesCount, msg.required || 3);
      syncCancelBadges();
      appendGameChat(
        "سیستم",
        (msg.voter || "بازیکن") + (isRevoked ? " درخواست لغو بازی را پس گرفت " : " درخواست لغو بازی داد ") + "(" + msg.votesCount + "/" + (msg.required || 3) + ")."
      );
      return;
    }

    if (t === "MATCH_CANCELLED" && msg.hostCode === hostCode) {
      showNoticeAndExit("بازی لغو شد", msg.message || "بازی لغو شد. هیچ جریمه و امتیازی ثبت نشد.");
      return;
    }

    if (t === "PLAYER_LEFT_PENALTY" && msg.hostCode === hostCode) {
      var leftName = msg.leftPlayer || "یک بازیکن";
      var penalty = msg.penalty != null ? Number(msg.penalty) : 50;
      if (msg.ladderApplied === false || !(penalty > 0)) {
        showNoticeAndExit(
          "خروج بازیکن از بازی",
          leftName + " از بازی خارج شد. بازی با هوش مصنوعی بود و لدر بازیکنان تغییری نکرد."
        );
      } else {
        showNoticeAndExit(
          "خروج بازیکن از بازی",
          leftName + " از بازی خارج شد. همه بازیکنان ۰ امتیاز و ۰ XP از این بازی گرفتند و " + penalty + " امتیاز از " + leftName + " کم شد."
        );
      }
      return;
    }

    if (t === "KICKED_FROM_HOST" && msg.hostCode === hostCode) {
      hideTimers();
      setModalOpen("trumpModal", false);
      setModalOpen("startModal", false);
      setModalOpen("endModal", false);
      setModalOpen("leaveConfirmModal", false);
      setModalOpen("noticeModal", false);
      if (closedBannerEl) closedBannerEl.className = "closed-banner open";
      return;
    }

    if (t === "ERROR" && msg.code === "MATCH_LIVE_OBSERVER_BLOCKED") {
      errorRetryCount = 99;
      showNoticeAndExit("تماشای زنده مجاز نیست", msg.message || "بازی شروع شده است؛ تماشای زنده فقط برای کسانی است که قبل از شروع بازی داخل هاست بودند.");
      return;
    }

    if (t === "ERROR" && isSharedMatch && !serverMatch && errorRetryCount < 2) {
      errorRetryCount++;
      setTimeout(function () {
        if (!leavingToRoom && !serverMatch) sendWs({ type: "SYNC_MATCH", hostCode: hostCode, name: playerName });
      }, 700);
    }
  }

  function connectSocket() {
    if (leavingToRoom) return;
    clearTimeout(reconnectTimer);
    syncedOnRoomState = false;
    wsStatus = "connecting";
    updateModeHud();
    try {
      ws = new WebSocket(WS_URL);
      ws.onopen = function () {
        wsStatus = "online";
        syncedOnRoomState = false;
        updateModeHud();
        Diag.log("ws_open", { shared: isSharedMatch, aiPage: AI_PAGE });
        if (roomCode) sendWs({ type: "ENTER_ROOM", roomId: roomCode, name: playerName, game: "hokm" });
        if (isSharedMatch && hostCode) {
          setTimeout(function () {
            if (!leavingToRoom && ws && ws.readyState === WebSocket.OPEN && !syncedOnRoomState) syncSharedRole();
          }, 220);
        }
        if (!pingTimer) {
          pingTimer = setInterval(function () {
            if (ws && ws.readyState === WebSocket.OPEN) sendWs({ type: "PING", t: Date.now() });
          }, 8000);
        }
      };
      ws.onmessage = function (ev) {
        var msg;
        try { msg = JSON.parse(ev.data); } catch (e) { return; }
        var mStart = Diag.now();
        handleMessage(msg);
        if (msg && msg.type === "MATCH_STATE") {
          Diag.log("match_state", {
            bytes: ev.data ? ev.data.length : 0,
            handlerMs: Diag.round2(Diag.now() - mStart),
            phase: msg.state ? msg.state.phase : ""
          });
        }
      };
      ws.onclose = function (ev) {
        wsStatus = "offline";
        updateModeHud();
        if (ev && ev.code === 4001) {
          leavingToRoom = true;
          alert("نشست این حساب پایان یافته است؛ دوباره وارد شوید.");
          location.replace("/login.html");
          return;
        }
        Diag.log("ws_close", { reconnect: !leavingToRoom });
        if (!leavingToRoom) reconnectTimer = setTimeout(connectSocket, 3000);
      };
      ws.onerror = function () { wsStatus = "offline"; updateModeHud(); };
    } catch (e) {
      wsStatus = "offline";
      updateModeHud();
    }
  }

  function syncSelectionsFromUi() {
    var inputs = document.querySelectorAll('input[name="targetScore"]');
    for (var i = 0; i < inputs.length; i++) {
      if (inputs[i].checked) { targetScore = Number(inputs[i].value) || 7; break; }
    }
    enabledSpecials = {
      normal: !!(byId("optNormal") && byId("optNormal").checked),
      nars: !!(byId("optNars") && byId("optNars").checked),
      tak_nars: !!(byId("optTakNars") && byId("optTakNars").checked),
      saras: !!(byId("optSaras") && byId("optSaras").checked)
    };
    if (!enabledSpecials.normal && !enabledSpecials.nars && !enabledSpecials.tak_nars && !enabledSpecials.saras) {
      enabledSpecials.normal = true;
      if (byId("optNormal")) byId("optNormal").checked = true;
    }
  }

  function pickTrump(rule, suit) {
    if (isObserver() || !serverMatch) return;
    if (serverMatch.phase !== "trump" || Number(serverMatch.hakem) !== Number(mySeat)) return;
    if (["normal", "nars", "tak_nars", "saras"].indexOf(rule) === -1) return;
    if (!enabledSpecials[rule]) return;
    if (rule !== "normal") suit = null;
    else if (["spade", "heart", "diamond", "club"].indexOf(suit) === -1) return;
    setModalOpen("trumpModal", false);
    hideTimers();
    Diag.log("trump_dispatch", { rule: rule, suit: suit || "" });
    sendWs({ type: "MATCH_ACTION", roomId: roomCode, hostCode: hostCode, name: playerName, action: { type: "pick_trump", rule: rule, suit: suit } });
  }

  function playCard(id) {
    if (isObserver() || !serverMatch) return;
    if (serverMatch.phase !== "playing" || Number(serverMatch.turn) !== Number(mySeat)) return;
    if (Array.isArray(serverMatch.trick) && serverMatch.trick.length >= 4) return;
    var allowed = Array.isArray(serverMatch.playableIds) ? serverMatch.playableIds : [];
    if (allowed.indexOf(id) === -1) return;
    var now = Date.now();
    if (now - lastPlaySentAt < 220) return;
    lastPlaySentAt = now;
    var sent = sendWs({ type: "MATCH_ACTION", roomId: roomCode, hostCode: hostCode, name: playerName, action: { type: "play_card", cardId: id } });
    pendingPlay = { cardId: id, sentAt: now };
    Diag.log("play_dispatch", { cardId: id, sent: sent, trickLen: Array.isArray(serverMatch.trick) ? serverMatch.trick.length : 0 });
  }

  function leaveToRoom() {
    leavingToRoom = true;
    hideTimers();
    clearTimeout(reconnectTimer);
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    try { if (ws) ws.close(); } catch (e) {}
    location.href = roomReturnUrl();
  }

  function isAiMatchNow() {
    if (AI_PAGE || isAiQuery) return true;
    if (serverMatch && serverMatch.aiMatch) return true;
    var seats = serverMatch && Array.isArray(serverMatch.seats) ? serverMatch.seats : [];
    for (var i = 0; i < seats.length; i++) {
      if (seats[i] && seats[i].isBot) return true;
    }
    return false;
  }

  function leaveConfirmMessage() {
    var inMatch = Boolean(serverMatch && serverMatch.phase !== "lobby" && serverMatch.phase !== "ended");
    if (!inMatch) return "مطمئنی می‌خوای از بازی خارج شوی و به روم برگردی؟";
    if (isObserver()) return "از تماشای بازی خارج می‌شوی. مطمئنی؟";
    if (isAiMatchNow()) return "امتیازی ازت کم نمی‌شه. مطمئنی می‌خوای خارج بشی؟";
    return "اگر از بازی خارج بشی، بازی تمام می‌شه و ۵۰ امتیاز از لدر حکم ۴ نفره‌ات کم می‌شه. مطمئنی می‌خوای خارج بشی؟";
  }

  function ensurePanelEls() {
    var arena = document.querySelector ? document.querySelector("main.arena") : null;
    if (!byId("matchTricksPanel")) {
      var p = document.createElement("div");
      p.id = "matchTricksPanel";
      p.className = "match-tricks-panel";
      if (arena) arena.insertBefore(p, arena.firstChild);
    }
    if (!byId("roundRevealBox")) {
      var r = document.createElement("div");
      r.id = "roundRevealBox";
      r.className = "round-reveal-box";
      var hw = document.querySelector ? document.querySelector(".hand-wrap") : null;
      if (hw && hw.parentNode) hw.parentNode.insertBefore(r, hw);
      else if (arena) arena.appendChild(r);
    }
    matchTricksPanelEl = byId("matchTricksPanel");
    roundRevealBoxEl = byId("roundRevealBox");
  }

  function initDom() {
    ensurePanelEls();
    nodeEls = []; tbEls = []; ttEls = []; scEls = []; twEls = []; nameEls = []; cbEls = []; slotEls = [];
    for (var i = 0; i < 4; i++) {
      var nd = byId("node" + i);
      nodeEls[i] = nd;
      tbEls[i] = byId("tb" + i);
      ttEls[i] = byId("tt" + i);
      scEls[i] = byId("sc" + i);
      twEls[i] = byId("tw" + i);
      cbEls[i] = byId("cb" + i);
      nameEls[i] = nd ? nd.querySelector(".name-tag") : null;
      slotEls[i] = byId("slot" + i);
    }
    handRowEl = byId("handRow");
    statusEl = byId("status");
    modeHudEl = byId("modeHud");
    suitButtonsEl = byId("suitButtons");
    specialButtonsEl = byId("specialButtons");
    closedBannerEl = byId("closedBanner");
    lastStatus = statusEl ? statusEl.textContent : "";

    handRowEl.addEventListener("click", function (e) {
      var el = e.target && e.target.closest ? e.target.closest(".p-card.playable") : null;
      if (!el) return;
      var id = el.getAttribute("data-card-id");
      if (id) playCard(id);
    });
    if (suitButtonsEl) suitButtonsEl.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("button[data-rule]") : null;
      if (!btn) return;
      pickTrump(btn.getAttribute("data-rule"), btn.getAttribute("data-suit") || null);
    });
    if (specialButtonsEl) specialButtonsEl.addEventListener("click", function (e) {
      var btn = e.target && e.target.closest ? e.target.closest("button[data-rule]") : null;
      if (!btn) return;
      pickTrump(btn.getAttribute("data-rule"), null);
    });

    byId("startBtn").addEventListener("click", function () {
      syncSelectionsFromUi();
      setModalOpen("startModal", false);
      if (isSharedMatch) {
        sendWs({
          type: "START_MATCH",
          roomId: roomCode,
          hostCode: hostCode,
          name: playerName,
          targetScore: targetScore,
          turnSec: turnSec,
          specials: enabledSpecials,
          forceNew: true
        });
        return;
      }
      showNoticeAndExit("شروع بازی", "برای شروع بازی از روم یا میز هاست وارد شو.");
    });

    byId("cancelVoteBtn").addEventListener("click", function () {
      if (!isSharedMatch || isObserver()) return;
      sendWs({ type: "VOTE_CANCEL_MATCH", roomId: roomCode, hostCode: hostCode, name: playerName });
    });

    byId("gameChatForm").addEventListener("submit", function (e) {
      e.preventDefault();
      var inp = byId("gameChatInput");
      if (!inp) return;
      sendGameChatText(inp.value);
      inp.value = "";
    });

    ["topBackRoomBtn", "modalBackRoomBtn"].forEach(function (id) {
      var el = byId(id);
      if (el) el.addEventListener("click", function () {
        var txtEl = byId("leaveConfirmText");
        if (txtEl) txtEl.textContent = leaveConfirmMessage();
        setModalOpen("leaveConfirmModal", true);
      });
    });
    ["endBackRoomBtn", "closedBackRoomBtn", "noticeBackRoomBtn"].forEach(function (id) {
      var el = byId(id);
      if (el) el.addEventListener("click", leaveToRoom);
    });
    byId("confirmLeaveNoBtn").addEventListener("click", function () { setModalOpen("leaveConfirmModal", false); });
    byId("confirmLeaveYesBtn").addEventListener("click", function () {
      leavingToRoom = true;
      hideTimers();
      clearTimeout(reconnectTimer);
      if (isSharedMatch && hostCode && !isObserver()) {
        sendWs({ type: "LEAVE_MATCH_PENALTY", roomId: roomCode, hostCode: hostCode, name: playerName });
        setTimeout(function () {
          try { if (ws) ws.close(); } catch (e) {}
          location.href = roomReturnUrl();
        }, 120);
      } else {
        leaveToRoom();
      }
    });
    window.addEventListener("beforeunload", function () {
      leavingToRoom = true;
      hideTimers();
      clearTimeout(reconnectTimer);
      if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    });
  }

  initDom();
  initQuickChat();
  if (isSharedMatch) {
    setModalOpen("startModal", false);
    setStatus(AI_PAGE ? "در حال اتصال به میز AI..." : "در حال اتصال به میز مشترک...");
    updateCancelVoteButton(0, 3);
  } else {
    setModalOpen("startModal", true);
  }
  updateModeHud();
  connectSocket();
})();
