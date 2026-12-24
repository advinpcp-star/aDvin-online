(function () {
  "use strict";
  var params = new URLSearchParams(location.search);
  var roomId = (params.get("room") || "").trim();
  var hostCode = (params.get("host") || "").trim();
  var token = localStorage.getItem("mode_token") || localStorage.getItem("advin_token") || "";
  if(token && !localStorage.getItem("mode_token")) localStorage.setItem("mode_token", token);
  var username = localStorage.getItem("advin_username") || localStorage.getItem("advin_user") || params.get("name") || "بازیکن";

  var ws = null, reconnectTimer = null, leavingPage = false;
  var state = null, mySeat = -1, myRole = "player", stateAt = 0, hostOwner = "";
  var lastMainKey = "", lastSideKey = "", lastPlayersKey = "";
  var pendingAnswerFor = "";
  var cancelVotedLocal = false;
  var cancelledMessage = "";
  var fatalMessage = "";
  var lastEndedKey = "";
  var timerLoop = null;

  var WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + (location.host || "localhost:3000");

  function byId(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (m) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m];
    });
  }
  function fa(v) {
    return String(v == null ? "" : v).replace(/[0-9]/g, function (d) { return "۰۱۲۳۴۵۶۷۸۹"[Number(d)]; });
  }
  function faSigned(n) {
    var v = Number(n) || 0;
    return fa(v < 0 ? "−" + Math.abs(v) : "+" + v);
  }
  function norm(s) { return String(s == null ? "" : s).trim().toLowerCase(); }
  function isMe(name) { return norm(name) === norm(username); }
  function nowMs() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function sendWs(o) {
    if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(o)); return true; }
    return false;
  }
  function cleanupTimers() {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    if (timerLoop) { clearInterval(timerLoop); timerLoop = null; }
  }
  function lobbyUrl() { return "/?game=quiz" + (roomId ? ("&room=" + encodeURIComponent(roomId)) : ""); }
  function hostQuizUrl() { return "/host_quiz.html?room=" + encodeURIComponent(roomId) + "&host=" + encodeURIComponent(hostCode) + "&game=quiz"; }
  function navigateAfterSend(payload, targetUrl) {
    var done = false;
    function go() {
      if (done) return;
      done = true;
      try { if (ws) ws.close(); } catch (e) {}
      location.replace(targetUrl);
    }
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(payload)); } catch (e) {}
      setTimeout(go, 140);
    } else {
      go();
    }
  }

  function toast(text) {
    var wrap = byId("toastWrap");
    if (!wrap || !text) return;
    var d = document.createElement("div");
    d.className = "qz-toast";
    d.textContent = String(text);
    wrap.appendChild(d);
    setTimeout(function () { try { wrap.removeChild(d); } catch (e) {} }, 3200);
  }

  function setWsChip(text, cls) {
    var chip = byId("wsChip");
    if (!chip) return;
    chip.textContent = text;
    chip.className = "qz-pill" + (cls ? " " + cls : "");
  }

  function catLabel(c) {
    return c === "math" ? "ریاضی" : c === "iq" ? "هوش و معما" : "ترکیبی";
  }

  function isCreator() {
    if (!state) return false;
    if (hostOwner) return norm(hostOwner) === norm(username);
    return myRole === "player" && mySeat === 0;
  }

  /* ---------------- WebSocket ---------------- */
  function scheduleReconnect() {
    if (leavingPage) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, 1800);
  }

  function connect() {
    if (leavingPage) return;
    clearTimeout(reconnectTimer);
    setWsChip("در حال اتصال...", "");
    try {
      ws = new WebSocket(WS_URL);
    } catch (e) {
      scheduleReconnect();
      return;
    }
    ws.onopen = function () {
      setWsChip("● متصل", "ok");
      sendWs({ type: "ENTER_ROOM", roomId: roomId, name: username, game: "quiz" });
      sendWs({ type: "JOIN_HOST", code: hostCode, name: username });
      sendWs({ type: "SYNC_MATCH", hostCode: hostCode, name: username });
    };
    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || !msg.type) return;

      if (msg.type === "ROOM_STATE") {
        if (msg.roomId && roomId && msg.roomId !== roomId) return;
        var hosts = msg.hosts || [];
        for (var i = 0; i < hosts.length; i++) {
          if (hosts[i] && hosts[i].code === hostCode) {
            hostOwner = hosts[i].owner || hosts[i].hostName || hostOwner || "";
            break;
          }
        }
        lastPlayersKey = "";
        renderPlayers();
        lastSideKey = "";
        renderSide();
        return;
      }

      if (msg.type === "MATCH_STATE") {
        if (msg.hostCode && hostCode && msg.hostCode !== hostCode) return;
        if (msg.roomId && roomId && msg.roomId !== roomId) return;
        var st = msg.state;
        if (!st || st.game !== "quiz") return;
        state = st;
        mySeat = Number(msg.mySeat);
        if (!isFinite(mySeat)) mySeat = -1;
        myRole = msg.role === "observer" ? "observer" : "player";
        stateAt = nowMs();
        cancelledMessage = "";
        fatalMessage = "";
        if (st.phase === "question" && st.question && !st.myAnswer && pendingAnswerFor === st.question.id) {
          pendingAnswerFor = "";
        }
        if (st.phase === "lobby") { pendingAnswerFor = ""; cancelVotedLocal = false; lastEndedKey = ""; }
        if (st.phase === "ended") cancelVotedLocal = false;
        renderAll();
        return;
      }

      if (msg.type === "MATCH_START") {
        if (msg.hostCode && hostCode && msg.hostCode !== hostCode) return;
        if (msg.game && msg.game !== "quiz") return;
        cancelledMessage = "";
        fatalMessage = "";
        pendingAnswerFor = "";
        cancelVotedLocal = false;
        lastEndedKey = "";
        lastMainKey = "";
        lastSideKey = "";
        return;
      }

      if (msg.type === "MATCH_CANCELLED") {
        if (msg.hostCode && hostCode && msg.hostCode !== hostCode) return;
        cancelledMessage = msg.message || "بازی لغو شد.";
        state = null;
        lastMainKey = "";
        lastSideKey = "";
        lastPlayersKey = "";
        renderAll();
        return;
      }

      if (msg.type === "CANCEL_VOTE_UPDATE") {
        if (msg.hostCode && hostCode && msg.hostCode !== hostCode) return;
        if (state) {
          state.cancelVotesCount = Number(msg.votesCount) || 0;
          state.cancelVotesRequired = Number(msg.required) || state.cancelVotesRequired || 3;
          state.cancelVotesSeats = Array.isArray(msg.cancelVotesSeats) ? msg.cancelVotesSeats : (state.cancelVotesSeats || []);
          var names = Array.isArray(msg.cancelVotes) ? msg.cancelVotes : [];
          for (var v = 0; v < names.length; v++) {
            cancelVotedLocal = norm(names[v]) === norm(username) ? true : cancelVotedLocal;
          }
          if (norm(msg.voter) === norm(username)) cancelVotedLocal = !msg.revoked;
          lastSideKey = "";
          renderSide();
        }
        return;
      }

      if (msg.type === "KICKED_FROM_HOST") {
        toast(msg.reason || "از میز اخراج شدید.");
        leavingPage = true;
        cleanupTimers();
        setTimeout(function () { location.replace(lobbyUrl()); }, 1200);
        return;
      }

      if (msg.type === "ERROR" && msg.message) {
        if (!state) {
          fatalMessage = msg.message;
          leavingPage = true;
          clearTimeout(reconnectTimer);
          lastMainKey = "";
          lastSideKey = "";
          renderAll();
        } else {
          toast(msg.message);
        }
        return;
      }
    };
    ws.onclose = function (ev) {
      if (ev && ev.code === 4001) {
        leavingPage = true;
        clearTimeout(reconnectTimer);
        alert("نشست این حساب پایان یافته است؛ دوباره وارد شوید.");
        location.replace("/login.html");
        return;
      }
      if (leavingPage) return;
      setWsChip("✕ قطع — اتصال مجدد...", "warn");
      scheduleReconnect();
    };
    ws.onerror = function () {};
  }

  /* ---------------- timer ---------------- */
  function startTimerLoop() {
    if (timerLoop) return;
    timerLoop = setInterval(updateTimer, 200);
    updateTimer();
  }

  function updateTimer() {
    var chip = byId("timerChip");
    if (!chip) return;
    if (!state) { chip.textContent = "—"; return; }
    var elapsed = Math.max(0, nowMs() - stateAt);
    var remain = Math.max(0, (Number(state.timeLeftMs) || 0) - elapsed);
    var fill = byId("timerFill");
    if (state.phase === "question") {
      var totalMs = (Number(state.timeSec) || 20) * 1000;
      chip.textContent = "⏱ " + fa(Math.ceil(remain / 1000)) + " ثانیه";
      if (fill) {
        var pct = Math.max(0, Math.min(100, (remain / totalMs) * 100));
        fill.style.width = pct + "%";
        fill.className = "qz-timer-fill" + (pct > 45 ? " calm" : "");
      }
    } else if (state.phase === "starting") {
      chip.textContent = "شروع تا " + fa(Math.ceil(remain / 1000));
    } else if (state.phase === "reveal") {
      var rv = state.reveal;
      var rRemain = rv && rv.timeLeftMs != null ? Math.max(0, Number(rv.timeLeftMs) - elapsed) : remain;
      var prefix = rv && rv.nextAction === "tiebreak" ? "تایی‌بریک تا " : rv && rv.nextAction === "next" ? "سؤال بعدی تا " : "نتیجه تا ";
      chip.textContent = prefix + fa(Math.ceil(rRemain / 1000));
    } else if (state.phase === "ended") {
      chip.textContent = "🏁 پایان بازی";
    } else {
      chip.textContent = "—";
    }
  }

  /* ---------------- header ---------------- */
  function renderHeader() {
    var modeChip = byId("modeChip"), configChip = byId("configChip"), qChip = byId("qChip");
    if (!state) {
      if (modeChip) modeChip.textContent = "—";
      if (configChip) configChip.textContent = "—";
      if (qChip) qChip.textContent = "—";
      return;
    }
    var cfg = state.config || {};
    if (modeChip) {
      modeChip.textContent = state.aiRoom ? "🤖 روم AI (بدون لدر)" : "👥 PvP (لدر فعال)";
    }
    if (configChip) {
      configChip.textContent = catLabel(cfg.category) + " · " + fa(cfg.questionCount || 0) + " سؤال · " + fa(state.timeSec || 20) + " ثانیه";
    }
    if (qChip) {
      if (state.phase === "ended") qChip.textContent = "پایان";
      else if (state.isTiebreak) qChip.textContent = "⚡ تایی‌بریک";
      else if (state.questionTotal) qChip.textContent = "سؤال " + fa(Math.max(1, Number(state.questionIndex) || 1)) + " از " + fa(state.questionTotal);
      else qChip.textContent = "—";
    }
  }

  /* ---------------- main ---------------- */
  function lobbySeatsKey() {
    if (!state || !state.seats) return "";
    return state.seats.map(function (s) { return (s.empty ? "_" : s.name) + ":" + s.seat; }).join(",");
  }

  function mainKey() {
    if (fatalMessage) return "fatal:" + fatalMessage;
    if (cancelledMessage) return "cancelled:" + cancelledMessage;
    if (!state) return "nostate";
    var k = [
      state.phase,
      state.question ? state.question.id : "",
      state.isTiebreak ? "t" : "n",
      (state.tiebreakSeats || []).join(","),
      state.myAnswer && state.myAnswer.option != null ? state.myAnswer.option : "-",
      state.myAnswer && state.myAnswer.correct != null ? (state.myAnswer.correct ? "c" : "w") : "",
      pendingAnswerFor || "",
      state.phase === "ended" ? "end" : "",
      state.phase === "question" ? (state.answeredCount || 0) : "",
      state.phase === "lobby" || state.phase === "starting" ? lobbySeatsKey() : "",
      state.phase === "ended" && state.finalResults ? state.finalResults.finishedAt : "",
      myRole,
      isCreator() ? "cr" : "pl",
      state.config ? state.config.playerCount : 0
    ].join("|");
    return k;
  }

  function seatsSummaryHtml() {
    var rows = (state.seats || []).map(function (s) {
      var me = !s.isBot && !s.empty && isMe(s.name);
      var tags = "";
      if (me) tags += ' <span class="qz-tag me">شما</span>';
      if (s.isBot) tags += ' <span class="qz-tag bot">بات</span>';
      var label = s.empty ? "خالی" : esc(s.name);
      return '<div class="qz-rrow' + (me ? " me" : "") + '">' +
        '<span class="rname">صندلی ' + fa(Number(s.seat) + 1) + ' — ' + label + '</span>' + tags + '</div>';
    }).join("");
    return '<div class="qz-reveal-list">' + rows + "</div>";
  }

  function htmlLobby() {
    return '<div class="qz-wait"><div class="qz-wait-icon">🎯</div>' +
      '<div class="qz-wait-title">ادوین کوییز — آماده‌سازی میز</div>' +
      '<div>در انتظار شروع بازی توسط میزبان... میزبان می‌تواند تعداد بازیکنان (۲/۴/۶/۸)، دستهٔ سؤال‌ها و تعداد سؤال‌ها را تنظیم کند.</div></div>' +
      seatsSummaryHtml();
  }

  function htmlStarting() {
    var cfg = state.config || {};
    return '<div class="qz-wait"><div class="qz-wait-icon">🚀</div>' +
      '<div class="qz-wait-title">آماده باش!</div>' +
      '<div>بازی تا چند لحظهٔ دیگر شروع می‌شود؛ ' + fa(cfg.questionCount || 0) + ' سؤال «' + esc(catLabel(cfg.category)) + '»</div></div>' +
      seatsSummaryHtml();
  }

  function htmlRevealResults(reveal, tiebreak) {
    var q = state.question;
    var rows = (reveal.results || []).map(function (r) {
      if (!r.participating) return "";
      var mark, ansText;
      if (!r.answered) {
        mark = '<span class="mark-skip">—</span>';
        ansText = '<span class="rans">بی‌پاسخ</span>';
      } else {
        var optText = q && q.options && q.options[r.option] != null ? q.options[r.option] : ("گزینه " + fa(Number(r.option) + 1));
        mark = r.correct ? '<span class="mark-ok">✔</span>' : '<span class="mark-bad">✘</span>';
        var secTxt = r.ms != null ? (" · " + fa((Number(r.ms) / 1000).toFixed(1)).replace(".", "٫") + " ثانیه") : "";
        ansText = '<span class="rans">' + esc(optText) + secTxt + "</span>";
      }
      var pts = "";
      var pos = false;
      if (r.correct && !tiebreak) { pts = "+" + fa(r.points) + " امتیاز"; pos = Number(r.points) > 0; }
      else if (r.correct && tiebreak) { pts = "درست"; pos = true; }
      else if (r.answered) { pts = "۰"; pos = false; }
      var me = !r.isBot && isMe(r.name);
      var tags = (me ? ' <span class="qz-tag me">شما</span>' : "") +
        (r.isBot ? ' <span class="qz-tag bot">بات</span>' : "") +
        (r.left ? ' <span class="qz-tag out">خارج</span>' : "");
      return '<div class="qz-rrow' + (me ? " me" : "") + '">' + mark +
        '<span class="rname">' + esc(r.name) + '</span>' + tags + ansText +
        '<span class="rpts ' + (pos ? "pos" : "zero") + '">' + pts + "</span></div>";
    }).join("");
    return '<div class="qz-reveal-list">' + rows + "</div>";
  }

  function nextNote(nextAction) {
    if (nextAction === "next") return "پاسخ درست مشخص شد؛ سؤال بعدی به‌زودی...";
    if (nextAction === "tiebreak") return "⚡ تساوی در صدر جدول! سؤال تایی‌بریک به‌زودی...";
    return "در حال محاسبهٔ نتیجهٔ نهایی...";
  }

  function htmlQuestion(isReveal) {
    var q = state.question;
    if (!q) return '<div class="qz-wait">در حال آماده‌سازی سؤال...</div>';
    var reveal = isReveal ? state.reveal : null;
    var my = state.myAnswer;
    var pickedIdx = my && my.option != null ? Number(my.option) : -1;
    var correctIdx = reveal ? Number(reveal.correctIndex) : -1;
    var tiebreak = Boolean(q.isTiebreak || state.isTiebreak);
    var answered = pickedIdx >= 0 || (!isReveal && pendingAnswerFor === q.id);

    var head = '<div class="qz-qhead">' +
      '<span class="qz-badge">' + esc(catLabel(q.category)) + "</span>" +
      (tiebreak ? '<span class="qz-badge tie">⚡ سؤال تایی‌بریک</span>' : "") +
      (state.aiRoom ? '<span class="qz-badge soft">روم AI</span>' : "") +
      '<span class="qz-qprogress">' +
      (tiebreak ? "تایی‌بریک" : ("سؤال " + fa((q.index != null ? Number(q.index) : 0) + 1) + " از " + fa(q.total))) +
      "</span></div>";
    var text = '<div class="qz-qtext">' + esc(q.text) + "</div>";
    var bar = isReveal ? "" : '<div class="qz-timer-bar"><div class="qz-timer-fill calm" id="timerFill"></div></div>';

    var opts = '<div class="qz-options">';
    for (var i = 0; i < q.options.length; i++) {
      var cls = "qz-option";
      var dis = "";
      if (isReveal) {
        if (i === correctIdx) cls += " correct";
        else if (i === pickedIdx) cls += " wrong";
        else cls += " dim";
        dis = " disabled";
      } else if (answered) {
        if (i === pickedIdx) cls += " picked";
        else cls += " dim";
        dis = " disabled";
      }
      opts += '<button type="button" class="' + cls + '"' + dis + ' onclick="window.__quizAnswer(' + i + ')">' +
        '<span class="idx">' + fa(i + 1) + '</span><span class="opt-text">' + esc(q.options[i]) + "</span></button>";
    }
    opts += "</div>";

    if (isReveal && reveal) {
      var banner = "";
      var tieSeats = state.tiebreakSeats || [];
      if (myRole !== "observer") {
        if (tiebreak && tieSeats.indexOf(mySeat) === -1) {
          banner = '<div class="qz-myresult skip">⚡ این سؤال تایی‌بریک فقط برای بازیکنان هم‌امتیاز صدر جدول است؛ شما تماشا می‌کنی.</div>';
        } else if (!my || my.option == null) {
          banner = '<div class="qz-myresult skip">این سؤال را بی‌پاسخ گذاشتی.</div>';
        } else if (my.correct) {
          banner = '<div class="qz-myresult good">✔ پاسخ درست! ' +
            (tiebreak ? "سرعت پاسخ تو تعیین‌کنندهٔ برنده است." : ("امتیاز این سؤال: +" + fa(my.points))) + "</div>";
        } else {
          banner = '<div class="qz-myresult bad">✘ پاسخ نادرست. گزینهٔ درست: «' + esc(q.options[correctIdx] || "") + "»</div>";
        }
      }
      var explain = '<div class="qz-explain"><div class="etitle">💡 چرا؟</div><div>' + esc(reveal.explanation || "—") + "</div></div>";
      return head + text + opts + banner + explain + htmlRevealResults(reveal, tiebreak) +
        '<div class="qz-nextnote">' + nextNote(reveal.nextAction) + "</div>";
    }

    var foot = "";
    if (myRole === "observer") {
      foot = '<div class="qz-qfoot">👁 حالت تماشاگر: فقط پاسخ‌ها را می‌بینی. پاسخ‌داده‌ها: <strong>' + fa(state.answeredCount || 0) + "</strong></div>";
    } else if (tiebreak && (state.tiebreakSeats || []).indexOf(mySeat) === -1) {
      foot = '<div class="qz-qfoot">⚡ این سؤال فقط برای بازیکنان هم‌امتیاز در صدر است؛ شما فقط تماشا می‌کنی...</div>';
    } else if (answered) {
      var participants = (state.seats || []).filter(function (s) {
        if (s.left) return false;
        return !tiebreak || (state.tiebreakSeats || []).indexOf(s.seat) !== -1;
      }).length;
      foot = '<div class="qz-qfoot">✔ پاسخ شما ثبت شد؛ در انتظار بقیهٔ بازیکنان... <strong>(' +
        fa(state.answeredCount || 0) + " از " + fa(participants) + ")</strong></div>";
    } else {
      foot = '<div class="qz-qfoot">یک گزینه را انتخاب کن؛ پاسخ درست <strong>+۱۰۰</strong> امتیاز و پاسخ سریع‌تر تا <strong>+۵۰</strong> امتیاز جایزه دارد.</div>';
    }
    return head + text + bar + opts + foot;
  }

  function htmlEnded() {
    var fr = state.finalResults;
    if (!fr) {
      return '<div class="qz-wait"><div class="qz-wait-icon">⏳</div><div>در حال محاسبهٔ نتیجهٔ نهایی...</div></div>';
    }
    var shared = Boolean(fr.sharedWin);
    var badges = "";
    if (shared) badges += '<span class="qz-badge tie">🤝 برد مشترک</span>';
    if (fr.tiebreakUsed) badges += '<span class="qz-badge tie">⚡ تایی‌بریک</span>';
    badges += fr.ladderApplied
      ? '<span class="qz-badge">🏅 لدر PvP: برد +' + fa(fr.ladderWin) + " / باخت " + faSigned(fr.ladderLoss) + "</span>"
      : '<span class="qz-badge soft">🤖 روم AI — بدون تغییر لدر</span>';

    var rows = (fr.rankings || []).map(function (r, idx) {
      var me = !r.isBot && isMe(r.name);
      var rankIcon = r.won ? "🥇" : fa(idx + 1);
      var resTxt = r.won
        ? '<span class="won">برنده</span>'
        : (r.left ? '<span class="left-t">خروج (باخت)</span>' : '<span class="lost">باخت</span>');
      var deltaHtml = '<span class="zero-d">—</span>';
      if (fr.ladderApplied) {
        if (Number(r.ladderDelta) > 0) deltaHtml = '<span class="pos-d">' + faSigned(r.ladderDelta) + "</span>";
        else if (Number(r.ladderDelta) < 0) deltaHtml = '<span class="neg-d">' + faSigned(r.ladderDelta) + "</span>";
        else deltaHtml = '<span class="zero-d">' + fa(0) + "</span>";
      }
      var totalHtml = fr.ladderApplied && r.ladderPoints != null ? "<strong>" + fa(r.ladderPoints) + "</strong>" : '<span class="zero-d">—</span>';
      var tags = (me ? ' <span class="qz-tag me">شما</span>' : "") +
        (r.isBot ? ' <span class="qz-tag bot">بات</span>' : "") +
        (r.left ? ' <span class="qz-tag out">خارج</span>' : "") +
        (r.isGuest ? ' <span class="qz-tag">مهمان</span>' : "");
      return '<tr class="' + (me ? "me" : "") + '"><td>' + rankIcon + "</td>" +
        "<td><strong>" + esc(r.name) + "</strong>" + tags + "</td>" +
        "<td><strong>" + fa(r.score || 0) + "</strong></td>" +
        "<td>" + resTxt + "</td><td>" + deltaHtml + "</td><td>" + totalHtml + "</td></tr>";
    }).join("");

    return '<div class="qz-end-title">🏁 ' + esc(fr.message || "بازی تمام شد.") + "</div>" +
      '<div class="qz-end-badges">' + badges + "</div>" +
      '<div class="qz-table-scroll"><table class="qz-rank-table"><thead><tr>' +
      "<th>رتبه</th><th>بازیکن</th><th>امتیاز</th><th>نتیجه</th><th>تغییر لدر</th><th>لدر کل</th>" +
      "</tr></thead><tbody>" + rows + "</tbody></table></div>" +
      '<div class="qz-end-sub">' +
      (isCreator() ? "برای شروع دوباره روی «بازی دوباره» بزن یا به میز برگرد." : "برای بازی بعدی در میز بمان؛ میزبان می‌تواند دوباره بازی را شروع کند.") +
      "</div>";
  }

  function renderMain() {
    var box = byId("mainCard");
    if (!box) return;
    var key = mainKey();
    if (key === lastMainKey) return;
    lastMainKey = key;
    if (fatalMessage) {
      box.innerHTML = '<div class="qz-wait"><div class="qz-wait-icon">⚠️</div>' +
        '<div class="qz-wait-title">امکان ورود به این میز نیست</div><div>' + esc(fatalMessage) + "</div>" +
        '<div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
        '<button type="button" class="qz-btn gold" style="width:auto" onclick="window.__quizGoHost()">بازگشت به میز</button>' +
        '<button type="button" class="qz-btn dark" style="width:auto" onclick="window.__quizGoLobby()">بازگشت به لابی</button>' +
        "</div></div>";
      return;
    }
    if (cancelledMessage) {
      box.innerHTML = '<div class="qz-wait"><div class="qz-wait-icon">🚫</div>' +
        '<div class="qz-wait-title">بازی لغو شد</div><div>' + esc(cancelledMessage) + "</div>" +
        '<div style="margin-top:14px;display:flex;gap:8px;justify-content:center;flex-wrap:wrap">' +
        '<button type="button" class="qz-btn gold" style="width:auto" onclick="window.__quizGoHost()">بازگشت به میز</button>' +
        '<button type="button" class="qz-btn dark" style="width:auto" onclick="window.__quizGoLobby()">بازگشت به لابی</button>' +
        "</div></div>";
      return;
    }
    if (!state) {
      box.innerHTML = '<div class="qz-wait"><div class="qz-wait-icon">⏳</div><div>در حال دریافت وضعیت بازی...</div></div>';
      return;
    }
    if (state.phase === "lobby") { box.innerHTML = htmlLobby(); return; }
    if (state.phase === "starting") { box.innerHTML = htmlStarting(); return; }
    if (state.phase === "question") { box.innerHTML = htmlQuestion(false); updateTimer(); return; }
    if (state.phase === "reveal") { box.innerHTML = htmlQuestion(true); return; }
    if (state.phase === "ended") { box.innerHTML = htmlEnded(); return; }
    box.innerHTML = '<div class="qz-wait">در انتظار...</div>';
  }

  /* ---------------- side ---------------- */
  function renderPlayers() {
    var box = byId("playersList");
    if (!box) return;
    var pc = byId("playersCountChip");
    var obs = byId("obsNote");
    if (!state || !Array.isArray(state.seats)) {
      if (lastPlayersKey !== "nostate") {
        lastPlayersKey = "nostate";
        box.innerHTML = '<div class="qz-mini">در انتظار شروع بازی...</div>';
        if (pc) pc.textContent = "—";
        if (obs) { obs.style.display = "none"; obs.textContent = ""; }
      }
      return;
    }
    var seats = state.seats.slice();
    seats.sort(function (a, b) {
      return (Number(b.score) || 0) - (Number(a.score) || 0) || a.seat - b.seat;
    });
    var key = state.phase + "|" + seats.map(function (s) {
      return [s.seat, s.name, s.score, s.answered ? 1 : 0, s.left ? 1 : 0, s.isBot ? 1 : 0, s.empty ? 1 : 0].join(":");
    }).join(",");
    if (key === lastPlayersKey) return;
    lastPlayersKey = key;
    var rows = seats.map(function (s, idx) {
      var me = !s.isBot && !s.empty && isMe(s.name);
      var stateHtml = "";
      if (s.empty) stateHtml = '<span class="pstate wait">خالی</span>';
      else if (s.left) stateHtml = '<span class="pstate gone">خارج</span>';
      else if (state.phase === "question") stateHtml = s.answered ? '<span class="pstate ans">پاسخ داد</span>' : '<span class="pstate wait">در فکر...</span>';
      var tags = (me ? ' <span class="qz-tag me">شما</span>' : "") + (s.isBot ? ' <span class="qz-tag bot">بات</span>' : "");
      return '<div class="qz-prow' + (me ? " me" : "") + (s.left ? " out" : "") + '">' +
        '<span class="prank">' + fa(idx + 1) + "</span>" +
        '<span class="pname">' + esc(s.empty ? "صندلی " + fa(Number(s.seat) + 1) : s.name) + tags + "</span>" +
        stateHtml + '<span class="ppts">' + fa(s.score || 0) + "</span></div>";
    }).join("");
    box.innerHTML = rows || '<div class="qz-mini">بازیکنی نیست.</div>';
    if (pc) {
      var active = state.seats.filter(function (s) { return !s.left && !s.empty; }).length;
      pc.textContent = fa(active) + " بازیکن" + (state.aiRoom ? " · روم AI" : " · PvP");
    }
    if (obs) {
      var oc = Number(state.observersCount || 0);
      if (oc > 0) { obs.style.display = "block"; obs.textContent = "👁 تماشاچی‌ها: " + fa(oc) + " نفر"; }
      else { obs.style.display = "none"; obs.textContent = ""; }
    }
  }

  function renderSide() {
    var box = byId("sideActions");
    if (!box) return;
    var key = [
      state ? state.phase : "-",
      cancelledMessage ? 1 : 0,
      fatalMessage ? 1 : 0,
      isCreator() ? 1 : 0,
      myRole,
      cancelVotedLocal ? 1 : 0,
      state ? (state.cancelVotesCount || 0) : 0,
      state ? (state.cancelVotesRequired || 0) : 0,
      state && state.aiRoom ? 1 : 0
    ].join("|");
    if (key === lastSideKey) return;
    lastSideKey = key;

    if (fatalMessage) { box.innerHTML = '<div class="hint" style="font-size:11px;color:#d9bfc2;line-height:1.9">اتصال به این میز ممکن نیست.</div>'; return; }
    if (cancelledMessage) { box.innerHTML = '<div class="hint" style="font-size:11px;color:#d9bfc2;line-height:1.9">بازی لغو شد؛ امتیازی ثبت نشد.</div>'; return; }
    if (!state) { box.innerHTML = '<div class="hint" style="font-size:11px;color:#d9bfc2;line-height:1.9">در حال دریافت وضعیت بازی...</div>'; return; }

    var html = "";
    if (state.phase === "ended") {
      html += '<div class="qz-actions">';
      if (isCreator()) {
        html += '<button type="button" class="qz-btn gold" onclick="window.__quizNewMatch()">🔁 بازی دوباره</button>';
      }
      html += '<button type="button" class="qz-btn" onclick="window.__quizGoHost()">بازگشت به میز</button>' +
        '<button type="button" class="qz-btn dark" onclick="window.__quizLeaveToLobby()">بازگشت به لابی</button>';
      html += "</div>";
    } else {
      html += '<div class="qz-actions">';
      if (myRole === "player") {
        var req = Math.max(1, Number(state.cancelVotesRequired) || 3);
        var cnt = Math.min(req, Number(state.cancelVotesCount) || 0);
        html += '<div class="qz-vote-head"><span>🗳 لغو بازی با رأی</span><span>' + fa(cnt) + " از " + fa(req) + "</span></div>" +
          '<div class="qz-vote-bar"><div class="qz-vote-fill" style="width:' + Math.round((cnt / req) * 100) + '%"></div></div>' +
          '<button type="button" class="qz-btn dark" onclick="window.__quizVoteCancel()">' +
          (cancelVotedLocal ? "لغو رأی من" : "رأی به لغو بازی") + "</button>" +
          '<div class="hint">اگر رأی‌ها به حد نصاب برسد، بازی بدون ثبت امتیاز و لدر لغو می‌شود.</div>';
      }
      html += '<button type="button" class="qz-btn red" onclick="window.__quizExit()">' +
        (myRole === "observer" ? "خروج از تماشا" : "خروج از بازی") + "</button>";
      if (myRole === "player") {
        html += '<div class="hint">خروج در میانهٔ بازی = باخت (در روم PvP لدر −۵؛ بدون جریمهٔ اضافه).</div>';
      }
      html += "</div>";
    }
    box.innerHTML = html;
  }

  function updateLocalLadderFromResults() {
    if (!state || state.phase !== "ended" || !state.finalResults) return;
    var fr = state.finalResults;
    if (!fr.ladderApplied || !fr.finishedAt) return;
    if (lastEndedKey === String(fr.finishedAt)) return;
    lastEndedKey = String(fr.finishedAt);
    var rows = fr.rankings || [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r.isBot && isMe(r.name) && r.ladderPoints != null) {
        try { localStorage.setItem("advin_ladder_pts_quiz", String(Number(r.ladderPoints) || 1000)); } catch (e) {}
        break;
      }
    }
  }

  function renderAll() {
    if (state && state.phase === "ended") updateLocalLadderFromResults();
    renderHeader();
    renderMain();
    renderPlayers();
    renderSide();
    updateTimer();
  }

  /* ---------------- actions ---------------- */
  window.__quizAnswer = function (option) {
    if (!state || state.phase !== "question" || !state.question) return;
    if (myRole === "observer") return;
    var q = state.question;
    if (pendingAnswerFor === q.id) return;
    if (state.myAnswer && state.myAnswer.option != null) return;
    var opt = Number(option);
    if (!isFinite(opt)) return;
    pendingAnswerFor = q.id;
    var sent = sendWs({
      type: "MATCH_ACTION",
      roomId: roomId,
      hostCode: hostCode,
      name: username,
      action: { type: "answer", option: opt }
    });
    if (!sent) {
      pendingAnswerFor = "";
      toast("اتصال برقرار نیست؛ دوباره تلاش کن.");
      return;
    }
    state.myAnswer = { option: opt, ms: null };
    lastMainKey = "";
    renderMain();
  };

  window.__quizVoteCancel = function () {
    if (!state) return;
    var sent = sendWs({ type: "VOTE_CANCEL_MATCH", roomId: roomId, hostCode: hostCode, name: username });
    if (!sent) toast("اتصال برقرار نیست؛ دوباره تلاش کن.");
  };

  window.__quizNewMatch = function () {
    if (!isCreator()) { toast("فقط سازندهٔ میز می‌تواند بازی را دوباره شروع کند."); return; }
    pendingAnswerFor = "";
    cancelVotedLocal = false;
    lastEndedKey = "";
    var sent = sendWs({
      type: "MATCH_ACTION",
      roomId: roomId,
      hostCode: hostCode,
      name: username,
      action: { type: "new_match" }
    });
    if (!sent) toast("اتصال برقرار نیست؛ چند لحظه بعد دوباره تلاش کن.");
    else toast("در حال شروع بازی جدید...");
  };

  window.__quizGoHost = function () {
    leavingPage = true;
    cleanupTimers();
    try { if (ws) ws.close(); } catch (e) {}
    location.href = hostQuizUrl();
  };

  window.__quizGoLobby = function () {
    leavingPage = true;
    cleanupTimers();
    try { if (ws) ws.close(); } catch (e) {}
    location.href = lobbyUrl();
  };

  window.__quizLeaveToLobby = function () {
    leavingPage = true;
    var target = lobbyUrl();
    if (isCreator()) {
      navigateAfterSend({ type: "LEAVE_HOST", roomId: roomId, hostCode: hostCode, name: username }, target);
    } else {
      navigateAfterSend({ type: "LEAVE_MATCH_PENALTY", roomId: roomId, hostCode: hostCode, name: username }, target);
    }
  };

  window.__quizExit = function () {
    var isObs = myRole === "observer";
    var doExit = function () {
      leavingPage = true;
      navigateAfterSend({ type: "LEAVE_MATCH_PENALTY", roomId: roomId, hostCode: hostCode, name: username }, lobbyUrl());
    };
    if (isObs) {
      window.advinConfirm({ title: "خروج از تماشا", message: "از تماشای بازی خارج می‌شوی. مطمئنی؟", yesText: "بله", noText: "خیر", onYes: doExit });
      return;
    }
    var inMatch = Boolean(state && state.phase !== "lobby" && state.phase !== "ended");
    if (!inMatch) { doExit(); return; }
    var msg = state.aiRoom
      ? "امتیازی ازت کم نمی‌شه. مطمئنی می‌خوای خارج بشی؟"
      : "اگر از بازی خارج بشی، بازنده محسوب می‌شی و ۵ امتیاز از لدر کوییزت کم می‌شه. مطمئنی می‌خوای خارج بشی؟";
    window.advinConfirm({ title: "خروج از بازی", message: msg, yesText: "بله", noText: "خیر", onYes: doExit });
  };

  /* ---------------- init ---------------- */
  function init() {
    if (!token) { location.replace("/login.html"); return; }
    if (!roomId || !hostCode) { location.replace("/?game=quiz"); return; }
    startTimerLoop();
    connect();
    renderAll();
  }

  window.addEventListener("beforeunload", function () {
    if (leavingPage) return;
    // Refresh/reload/tab-close is treated as a temporary disconnect (no forfeit):
    // the server keeps our seat bound by name and we re-attach on load.
    leavingPage = true;
    cleanupTimers();
  });

  init();
})();
