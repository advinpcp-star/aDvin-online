(function(){
      var WS_URL = (location.protocol === "https:" ? "wss://" : "ws://") + (location.host || "localhost:3000");
      var ws = null, wsStatus = "connecting", reconnectTimer = null, leavingToRoom = false;
      var syncedOnRoomState = false, errorRetryCount = 0;

      var urlParams = new URLSearchParams(location.search);
      var roomCode = urlParams.get("room") || "";
      var hostCode = urlParams.get("host") || "";
      var isSharedMatch = Boolean(hostCode);
      var playerName = urlParams.get("name") || localStorage.getItem("advin_username") || "بازیکن";
      var isAdminSeat0 = urlParams.get("admin") === "1";
      var myRole = (urlParams.get("role") === "observer") ? "observer" : "player";
      var mySeat = myRole === "observer" ? -1 : Math.max(0, Math.min(3, Number(urlParams.get("seat") || 0)));

      var QUICK_PHRASES = [
        "سلام",
        "عالی بودی",
        "خوب بازی کردی یار",
        "چقد خوبی تو",
        "ما بردیم",
        "بازیت ضعیفه یار",
        "حریف برا سلامتی فقط بازی میکنه :))"
      ];

      var CORE = window.HokmCore;
      if (!CORE) throw new Error('hokm-core.js بارگذاری نشده است');
      var SUITS=CORE.SUITS,SUIT_NAME={spade:'پیک',heart:'دل',diamond:'خشت',club:'گشنیز'};
      var RULE_NAME={normal:'حکم عادی',nars:'نرس (بدون بریدن)',tak_nars:'تک‌نرس (بدون بریدن)',saras:'سرس (بدون بریدن)'};
      var RANKS=CORE.RANKS,RLABEL={11:'J',12:'Q',13:'K',14:'A'};
      var NAMES=[playerName,'بازیکن ۲','یار ۲','بازیکن ۳'];
      var NARS_RANK=CORE.NARS_RANK,TAK_NARS=CORE.TAK_NARS;

      var turnSec = Math.max(3, Math.min(120, Number(urlParams.get("turnSec") || 30) || 30));
      var HUMAN_TURN_MS = turnSec * 1000, TRICK_RESOLVE_MS = CORE.TRICK_RESOLVE_MS;
      function botDelay(kind){return CORE.botDelay(kind);}
      var targetScore = [3,5,7].indexOf(Number(urlParams.get("targetScore"))) !== -1 ? Number(urlParams.get("targetScore")) : 7;
      var enabledSpecials = {
        normal: (urlParams.get("normal") || urlParams.get("sp_normal")) !== "0",
        nars: urlParams.get("nars") !== "0",
        tak_nars: urlParams.get("tak_nars") !== "0",
        saras: urlParams.get("saras") !== "0"
      };

      var state=null,serverMatch=null,botTimer=null,turnTick=null,turnDeadline=0,trumpTick=null,trumpDeadline=0,matchSeq=0,freshCardIds={};
      var lastHandHtml='',lastObsHtml='',lastHudHtml='',lastSuitHtml='',lastSpecialHtml='';
      var lastHandKey=null;
      var lastSlotHtml=['','','',''];
      var lagDiag={pingSentAt:0,rtt:null,rttMax:0,loopLag:null,lastStateAt:0,gap:null,gapMax:0,renderMs:null,renderMax:0,frameMs:0,frameMax:0,actionAt:0,pendingAction:false,clickToState:null,clickToStateMax:0,expanded:false,lastLine:''};
      window.__hokmDiag = lagDiag;
      (function(){
        var lastFrame=0;
        function frameStep(now){
          if(lastFrame && !document.hidden){
            var fgap=now-lastFrame;
            if(fgap>lagDiag.frameMs) lagDiag.frameMs=fgap;
            if(fgap>lagDiag.frameMax) lagDiag.frameMax=fgap;
            if(fgap>120){ try{ console.debug('[LAG][device/render] main-thread stall '+Math.round(fgap)+'ms'); }catch(e){} }
          }
          lastFrame=now;
          requestAnimationFrame(frameStep);
        }
        if(window.requestAnimationFrame) requestAnimationFrame(frameStep);
      })();
      function diagVerdict(){
        var parts=[];
        var serverBusy=(lagDiag.loopLag!=null && lagDiag.loopLag>250);
        if(serverBusy) parts.push('سرور پرکار');
        if(lagDiag.rtt!=null && lagDiag.rtt>180 && !serverBusy) parts.push('شبکه');
        if((lagDiag.renderMs!=null && lagDiag.renderMs>40) || lagDiag.frameMs>70) parts.push('دستگاه/رندر');
        if(lagDiag.gap!=null && lagDiag.gap>2600 && (lagDiag.rtt==null || lagDiag.rtt<=180) && !serverBusy && lagDiag.frameMs<=70) parts.push('تایمر بات/سرور');
        return parts.length ? parts.join(' + ') : 'سالم';
      }
      function renderLagDiag(){
        var el=byId('lagDiag'); if(!el) return;
        var fmt=function(v){ return v==null ? '—' : Math.round(v)+'ms'; };
        var verdict=diagVerdict();
        var line='شبکه '+fmt(lagDiag.rtt)+' • بار سرور '+fmt(lagDiag.loopLag)+' • رندر '+fmt(lagDiag.renderMs)+' • فریم '+fmt(lagDiag.frameMs)+' • فاصله استیت '+fmt(lagDiag.gap)+' | منبع: '+verdict;
        if(lagDiag.expanded){
          line+=' || کلیک→پاسخ '+fmt(lagDiag.clickToState)+' • حداکثر: پینگ '+fmt(lagDiag.rttMax)+' رندر '+fmt(lagDiag.renderMax)+' فریم '+fmt(lagDiag.frameMax)+' فاصله '+fmt(lagDiag.gapMax);
        }
        if(line!==lagDiag.lastLine){ el.textContent=line; lagDiag.lastLine=line; }
        var bad=(verdict!=='سالم');
        if(el.className!==('lag-diag'+(lagDiag.expanded?' expanded':'')+(bad?' bad':''))) el.className='lag-diag'+(lagDiag.expanded?' expanded':'')+(bad?' bad':'');
      }
      var lagDiagTick=0;
      setInterval(function(){
        lagDiagTick++;
        if(lagDiagTick % 4 === 1 && ws && ws.readyState===WebSocket.OPEN){ lagDiag.pingSentAt=performance.now(); sendWs({type:'PING',t:Date.now(),name:playerName}); }
        renderLagDiag();
        lagDiag.frameMs=0;
      }, 500);
      if(byId('lagDiag')) byId('lagDiag').addEventListener('click', function(){ lagDiag.expanded=!lagDiag.expanded; lagDiag.lastLine=''; renderLagDiag(); });
      var bubbleTimers={};
      var hasVotedCancel=false;
      var cancelVotedSeats={};
      function syncCancelBadges(){
        var baseSeat = isObserver() ? 0 : Math.max(0, Math.min(3, Number(mySeat || 0)));
        var playedVis = {};
        if(state && Array.isArray(state.trick)){
          for(var ti = 0; ti < state.trick.length; ti++){
            playedVis[Number(state.trick[ti].player)] = true;
          }
        }
        for(var vis = 0; vis < 4; vis++){
          var realSeat = (baseSeat + vis) % 4;
          var voted = Boolean(cancelVotedSeats[realSeat]);
          var node = byId('node' + vis);
          if(node){
            var wantPlayed = Boolean(playedVis[vis]);
            if(node.classList.contains('has-played') !== wantPlayed) node.classList.toggle('has-played', wantPlayed);
            if(node.classList.contains('has-cancel') !== voted) node.classList.toggle('has-cancel', voted);
          }
          var el = byId('cb' + vis);
          if(!el) continue;
          if(voted){
            setText(el, 'بازیکن درخواست لغو بازی داده');
            setClass(el, 'cancel-badge show');
          }else{
            setClass(el, 'cancel-badge');
          }
        }
      }

      function byId(id){return document.getElementById(id);}
      function setText(el,txt){if(!el)return;txt=String(txt);if(el.textContent!==txt)el.textContent=txt;}
      function setClass(el,cls){if(el&&el.className!==cls)el.className=cls;}
      function setStyleWidth(el,pct){if(!el)return;var s=Math.round(pct*10)/10+'%';if(el.style.width!==s)el.style.width=s;}
      function escHtml(v){return String(v==null?'':v).replace(/[&<>"']/g,function(m){return({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]);});}
      function norm(s){return String(s||'').trim().toLowerCase();}
      function fmtSigned(n){var v=Number(n)||0;return v>0?('+'+v):String(v);}
      function fmtScore(n){var v=Number(n)||0;return Number.isInteger(v)?String(v):v.toFixed(1);}
      function isObserver(){return isSharedMatch && myRole === "observer";}
      var modalOpenCache={};
      function setModalOpen(id,open){
        if(open && isObserver() && (id==='trumpModal' || id==='startModal')) return;
        var el=byId(id);if(!el)return;
        var want=Boolean(open);
        if(modalOpenCache[id]===want) return;
        modalOpenCache[id]=want;
        el.className='modal'+(id==='trumpModal'?' trump-dock':'')+(want?' open':'');
        el.style.setProperty('display',want?'flex':'none','important');
      }
      function sendWs(payload){
        try{ if(ws && ws.readyState === WebSocket.OPEN){ ws.send(JSON.stringify(payload)); return true; } }catch(e){}
        return false;
      }
      function clearTrumpTimer(){clearInterval(trumpTick);trumpTick=null;trumpDeadline=0;var pill=byId('trumpTimerPill');if(pill)pill.className='trump-timer-wrap';}
      function clearTurnTimers(){clearTimeout(botTimer);clearInterval(turnTick);botTimer=null;turnTick=null;clearTrumpTimer();var pill=byId('tm0');if(pill)pill.className='timer-pill';}
      function targetLabel(n){return n===3?'۳ دست':n===5?'۵ دست':'۷ دست';}
      function roomReturnUrl(){return '/index.html'+(roomCode?'?room='+encodeURIComponent(roomCode):'');}

      function showBubbleForSeat(realSeat, text){
        var baseSeat = isObserver() ? 0 : Math.max(0, Math.min(3, Number(mySeat || 0)));
        var vis = (Number(realSeat || 0) - baseSeat + 4) % 4;
        var el = byId('bubble' + vis);
        if(!el) return;
        el.textContent = text;
        el.className = 'speech-bubble show';
        clearTimeout(bubbleTimers[vis]);
        bubbleTimers[vis] = setTimeout(function(){
          var cur = byId('bubble' + vis);
          if(cur) cur.className = 'speech-bubble';
        }, 4200);
      }

      function appendGameChat(from, text, realSeat){
        var log = byId('gameChatLog');
        if(log){
          var row = document.createElement('div');
          row.innerHTML = '<strong style="color:#f3c44b">' + escHtml(from) + ':</strong> ' + escHtml(text);
          log.appendChild(row);
          log.scrollTop = log.scrollHeight;
        }
        if(typeof realSeat === 'number' && realSeat >= 0 && realSeat <= 3){
          showBubbleForSeat(realSeat, text);
        }
      }

      function sendGameChatText(text){
        var clean = String(text || '').trim().slice(0, 120);
        if(!clean) return;
        if(isSharedMatch && hostCode){
          sendWs({ type:'GAME_CHAT', roomId:roomCode, hostCode:hostCode, name:playerName, text:clean });
        }else{
          appendGameChat(playerName, clean, 0);
        }
      }

      function initQuickChat(){
        var box = byId('quickChatRow');
        if(!box) return;
        box.innerHTML = QUICK_PHRASES.map(function(txt){
          return '<button type="button" class="quick-chat-btn" data-q="' + escHtml(txt) + '">' + escHtml(txt) + '</button>';
        }).join('');
        box.addEventListener('click', function(e){
          var btn = e.target.closest('.quick-chat-btn');
          if(!btn) return;
          sendGameChatText(btn.getAttribute('data-q') || '');
        });
      }

      function updateCancelVoteButton(votesCount, requiredCount){
        var btn = byId('cancelVoteBtn');
        if(!btn) return;
        if(!isSharedMatch || isObserver()){
          if(btn.style.display !== 'none') btn.style.display = 'none';
          return;
        }
        if(btn.style.display !== 'inline-block') btn.style.display = 'inline-block';
        var v = Number(votesCount || 0);
        var req = Number(requiredCount || 3);
        setText(btn, (hasVotedCancel ? 'لغو شد ✓ (بازپس‌گیری ' : 'لغو بازی (') + v + '/' + req + ')');
        btn.disabled = false;
      }

      function showNoticeAndExit(title, message){
        clearTurnTimers();
        setModalOpen('trumpModal', false);
        setModalOpen('startModal', false);
        setModalOpen('endModal', false);
        setModalOpen('leaveConfirmModal', false);
        byId('noticeTitle').textContent = title;
        byId('noticeText').textContent = message;
        setModalOpen('noticeModal', true);
      }

      function renderXpSummary(summary){
        var box=byId('xpSummaryBox');
        if(!box)return;
        if(!summary || !Array.isArray(summary.players) || !summary.players.length){
          if(box.getAttribute('data-empty') === '1') return;
          box.setAttribute('data-empty','1');
          box.style.display='none';
          box.innerHTML='';
          return;
        }
        box.removeAttribute('data-empty');
        var meKey=norm(playerName || localStorage.getItem('advin_username'));
        var sortedPlayers=summary.players.slice().sort(function(a,b){
          var sa=Number(a.matchEarnedScore != null ? a.matchEarnedScore : (a.ladderDelta || 0));
          var sb=Number(b.matchEarnedScore != null ? b.matchEarnedScore : (b.ladderDelta || 0));
          if(sb!==sa)return sb-sa;
          var ta=Number(a.totalTricks || 0);
          var tb=Number(b.totalTricks || 0);
          if(tb!==ta)return tb-ta;
          if(Boolean(b.won)!==Boolean(a.won))return (b.won?1:0)-(a.won?1:0);
          return Number(b.deltaXp||0)-Number(a.deltaXp||0);
        });
        var rowsHtml=sortedPlayers.map(function(p, idx){
          var gain=Number(p.deltaXp || 0);
          var earnedScore=Number(p.matchEarnedScore != null ? p.matchEarnedScore : (p.ladderDelta || 0));
          var ladderDelta=Number(p.ladderDelta || 0);
          var ladderTotal=Number(p.ladderPoints || 0);
          var totalTricks=Number(p.totalTricks || 0);
          var isMe=!p.isBot && meKey && norm(p.name)===meKey;
          if(isMe){
            localStorage.setItem('advin_level', String(p.level || 1));
            localStorage.setItem('advin_xp', String(p.xp || 0));
            localStorage.setItem('advin_next_xp', String(p.nextLevelXp || 0));
            localStorage.setItem('advin_xp_pct', String(p.xpPct || 0));
            localStorage.setItem('advin_ladder_pts', String(ladderTotal));
            if(typeof p.onlinePoints === 'number') localStorage.setItem('advin_online_pts', String(p.onlinePoints));
          }
          var uidText=p.uid!=null && String(p.uid)!=='' ? String(p.uid) : '-';
          var botTag=p.isBot ? ' <span style="color:#5eead4">[بات]</span>' : '';
          return '<tr>' +
            '<td><strong>#' + (idx + 1) + ' ' + escHtml(p.name) + '</strong>' + botTag + '</td>' +
            '<td style="direction:ltr;text-align:right">' + escHtml(uidText) + '</td>' +
            '<td>Lv.' + (p.level || 1) + '</td>' +
            '<td><strong>' + fmtScore(earnedScore) + '</strong></td>' +
            '<td>' + totalTricks + ' دست</td>' +
            '<td class="' + (p.won ? 'xp-win' : 'xp-lose') + '">' + (p.won ? 'برد' : 'باخت') + '</td>' +
            '<td><span class="xp-gain ' + (gain===0 ? 'zero' : '') + '">+' + gain + ' XP</span></td>' +
            '<td><span class="ladder-gain ' + (ladderDelta<0 ? 'neg' : '') + '">' + fmtSigned(ladderDelta) + '</span></td>' +
            '<td><strong>' + fmtScore(ladderTotal) + '</strong></td>' +
          '</tr>';
        }).join('');
        box.innerHTML=
          '<div class="xp-summary-title"><span>نتیجه، XP و لدر بازیکنان</span><span>رده‌بندی بر اساس امتیاز بازی</span></div>' +
          '<table class="xp-table">' +
            '<thead><tr><th>بازیکن</th><th>UID</th><th>لول</th><th>امتیاز بازی</th><th>کل دست</th><th>نتیجه</th><th>XP</th><th>تغییر لدر</th><th>کل لدر</th></tr></thead>' +
            '<tbody>' + rowsHtml + '</tbody>' +
          '</table>';
        box.style.display='block';
      }

      function updateModeHud(){
        var hud=byId('modeHud');if(!hud)return;
        var activeRule=(state&&state.rule&&state.rule!=='normal')?state.rule:null;
        var netLbl = wsStatus==='online'?'سرور متصل':(wsStatus==='connecting'?'اتصال به سرور...':'حالت محلی');
        var netCls = wsStatus==='online'?'net-ok':(wsStatus==='connecting'?'net-wait':'net-off');
        var modeLbl = isSharedMatch?('میز AI #' + hostCode):'حالت هوش مصنوعی (AI)';
        var chips=['<span class="mode-chip active-trump">'+escHtml(modeLbl)+'</span>'];
        if(isObserver()) chips.push('<span class="mode-chip obs-chip">ناظر</span>');
        chips.push('<span class="mode-chip '+netCls+'">'+netLbl+'</span>');
        chips.push('<span class="mode-chip target">'+targetLabel(targetScore)+'</span>');
        if(enabledSpecials.normal) chips.push('<span class="mode-chip'+(state&&state.rule==='normal'&&state.trump?' active-trump':'')+'">حکم اصلی</span>');
        if(enabledSpecials.nars) chips.push('<span class="mode-chip'+(activeRule==='nars'?' active-rule':'')+'">نرس</span>');
        if(enabledSpecials.saras) chips.push('<span class="mode-chip'+(activeRule==='saras'?' active-rule':'')+'">سرس</span>');
        if(enabledSpecials.tak_nars) chips.push('<span class="mode-chip'+(activeRule==='tak_nars'?' active-rule':'')+'">تک‌نرس</span>');
        if(state&&state.rule==='normal'&&state.trump) chips.push('<span class="mode-chip active-trump">خال: '+escHtml(SUIT_NAME[state.trump]||state.trump)+'</span>');
        var hudHtml=chips.join('');
        if(hudHtml!==lastHudHtml){ hud.innerHTML=hudHtml; lastHudHtml=hudHtml; }
      }

      function renderTrumpButtons(){
        var suitHtml = '';
        if(enabledSpecials.normal !== false){
          suitHtml =
            '<button type="button" onclick="window.pickHokmTrump(\'normal\',\'spade\')">پیک</button>' +
            '<button type="button" onclick="window.pickHokmTrump(\'normal\',\'heart\')">دل</button>' +
            '<button type="button" onclick="window.pickHokmTrump(\'normal\',\'diamond\')">خشت</button>' +
            '<button type="button" onclick="window.pickHokmTrump(\'normal\',\'club\')">گشنیز</button>';
        }
        if(suitHtml !== lastSuitHtml){ byId('suitButtons').innerHTML = suitHtml; lastSuitHtml = suitHtml; }
        var h = '';
        if(enabledSpecials.saras) h += '<button type="button" onclick="window.pickHokmTrump(\'saras\',null)">سرس</button>';
        if(enabledSpecials.nars) h += '<button type="button" onclick="window.pickHokmTrump(\'nars\',null)">نرس</button>';
        if(enabledSpecials.tak_nars) h += '<button type="button" onclick="window.pickHokmTrump(\'tak_nars\',null)">تک‌نرس</button>';
        if(h !== lastSpecialHtml){ byId('specialButtons').innerHTML = h; lastSpecialHtml = h; }
      }

      function startServerCountdown(deadlineMs, isTrumpPhase){
        if(isObserver()) return;
        clearInterval(turnTick);
        clearTrumpTimer();
        var totalMs = Math.max(1000, (Number(turnSec) || 30) * 1000);
        if(!deadlineMs) return;

        var lastSec = -1, lastWarn = null;
        function tick(){
          var rem = Math.max(0, deadlineMs - Date.now());
          var secs = Math.ceil(rem / 1000);
          var pct = Math.max(0, Math.min(100, (rem / totalMs) * 100));
          var warn = rem <= 5000;
          if(secs !== lastSec || warn !== lastWarn){
            lastSec = secs; lastWarn = warn;
            if(isTrumpPhase){
              var tp = byId('trumpTimerPill');
              if(tp){
                setClass(tp, 'trump-timer-wrap show' + (warn ? ' warn' : ''));
                setText(byId('trumpTimerText'), secs + 's');
              }
            }else{
              var pill = byId('tm0');
              if(pill){
                setClass(pill, 'timer-pill show' + (warn ? ' warn' : ''));
                setText(byId('tv0'), secs + 's');
              }
            }
          }
          setStyleWidth(byId(isTrumpPhase ? 'trumpTimerBar' : 'tf0'), pct);
          if(rem <= 0){ clearInterval(turnTick); clearTrumpTimer(); }
        }
        tick();
        turnTick = setInterval(tick, 250);
      }

      function powerOf(r){return CORE.powerOf(state&&state.rule,r);}
      function isNoCutRule(){return CORE.isNoCutRule(state&&state.rule);}
      function makeUniqueDeck(){return CORE.makeDeck();}

      function openEndModal(team1Won, xpSummary){
        var box=byId('endBox'),icon=byId('endIcon'),title=byId('endTitle'),sub=byId('endSub');
        if(box)box.className='modal-box end-box '+(team1Won?'win':'lose');
        if(icon)icon.textContent=team1Won?'🏆':'😔';
        if(title)title.textContent=team1Won?'برنده شدید':'بازنده شدید';
        if(sub)sub.textContent='مسابقه به پایان رسید.';
        byId('endScoreUs').textContent='تیم ۱: '+state.teamA+' دست';
        byId('endScoreThem').textContent='تیم ۲: '+state.teamB+' دست';
        renderXpSummary(xpSummary || (serverMatch && serverMatch.xpSummary) || null);
        setModalOpen('endModal',true);
      }

      function renderObserverPanel(srv){
        var seats = Array.isArray(srv.seats) ? srv.seats : [];
        var ruleText = srv.rule === 'normal'
          ? ('حکم: ' + (srv.trump ? (SUIT_NAME[srv.trump] || srv.trump) : 'در حال انتخاب'))
          : (RULE_NAME[srv.rule] || srv.rule || 'عادی');
        var hakemName = (seats[srv.hakem] && seats[srv.hakem].name) ? seats[srv.hakem].name : 'نامشخص';
        var turnName = (seats[srv.turn] && seats[srv.turn].name) ? seats[srv.turn].name : 'نامشخص';
        var seatChips = seats.map(function(s, idx){
          var n = s && s.name ? s.name : ('صندلی ' + (idx + 1));
          var hc = (s && typeof s.handCount === 'number') ? s.handCount : 0;
          var tp = (Array.isArray(srv.tricksP) && typeof srv.tricksP[idx] === 'number') ? srv.tricksP[idx] : 0;
          return '<span class="obs-seat-chip">' + escHtml(n) + ' · ' + hc + ' برگ · ' + tp + ' دست‌های گرفته شده</span>';
        }).join('');
        var obsHtml =
          '<div class="obs-panel">' +
            '<div class="obs-note">شما ناظر هستید — دست بازیکنان سانسور شده و فقط برگ‌های روی زمین نمایش داده می‌شوند.</div>' +
            '<div class="obs-stats">' +
              '<span class="obs-pill">' + escHtml(ruleText) + '</span>' +
              '<span class="obs-pill">تیم ۱: ' + Number(srv.teamA || 0) + ' دست (این دور: ' + Number(srv.tricksA || 0) + ' دست‌های گرفته شده)</span>' +
              '<span class="obs-pill">تیم ۲: ' + Number(srv.teamB || 0) + ' دست (این دور: ' + Number(srv.tricksB || 0) + ' دست‌های گرفته شده)</span>' +
              '<span class="obs-pill">حاکم: ' + escHtml(hakemName) + '</span>' +
              '<span class="obs-pill">نوبت: ' + escHtml(turnName) + '</span>' +
            '</div>' +
            '<div class="obs-seats">' + seatChips + '</div>' +
          '</div>';
        if(obsHtml !== lastObsHtml){ var hr = byId('handRow'); hr.innerHTML = obsHtml; hr.setAttribute('data-hand-view','obs'); lastObsHtml = obsHtml; lastHandKey = ''; }
      }

      function applyServerMatchState(srv){
        if(!srv) return;
        serverMatch = srv;
        clearTurnTimers();
        setClass(byId('closedBanner'),'closed-banner');

        var obsMode = isObserver();
        var baseSeat = obsMode ? 0 : Math.max(0, Math.min(3, Number(mySeat || 0)));

        targetScore = Number(srv.targetScore) || 7;
        if(Number(srv.turnSec)) turnSec = Number(srv.turnSec);
        if(srv.specials){
          enabledSpecials = {
            normal: srv.specials.normal !== false,
            nars: srv.specials.nars !== false,
            tak_nars: srv.specials.tak_nars !== false,
            saras: srv.specials.saras !== false
          };
        }

        var seats = Array.isArray(srv.seats) ? srv.seats : [];
        var rotNames = ['صندلی ۱','بازیکن ۲','یار ۲','بازیکن ۳'];
        var rotTricks = [0,0,0,0];
        var rotTotalTricks = [0,0,0,0];
        for(var vis = 0; vis < 4; vis++){
          var realSeat = (baseSeat + vis) % 4;
          var sInfo = seats[realSeat];
          var resolvedName = (sInfo && sInfo.name) ? sInfo.name : (vis === 0 ? playerName : ('صندلی ' + (realSeat + 1)));
          if (vis === 0 && (!sInfo || sInfo.isBot) && !obsMode && playerName) { resolvedName = playerName; }
          rotNames[vis] = resolvedName + (sInfo && sInfo.isBot ? ' 🤖' : '');
          rotTricks[vis] = (srv.tricksP && typeof srv.tricksP[realSeat] === 'number') ? srv.tricksP[realSeat] : 0;
          rotTotalTricks[vis] = (srv.totalTricksP && typeof srv.totalTricksP[realSeat] === 'number') ? srv.totalTricksP[realSeat] : rotTricks[vis];
        }
        NAMES = rotNames;

        if(typeof srv.cancelVotesCount === 'number'){
          updateCancelVoteButton(srv.cancelVotesCount, srv.cancelVotesRequired || 3);
        }
        if(Array.isArray(srv.cancelVotesSeats)){
          cancelVotedSeats = {};
          for(var sci = 0; sci < srv.cancelVotesSeats.length; sci++){
            cancelVotedSeats[Number(srv.cancelVotesSeats[sci])] = true;
          }
          syncCancelBadges();
        }

        if(srv.phase === 'lobby'){
          setModalOpen('trumpModal', false);
          setModalOpen('endModal', false);
          renderXpSummary(null);
          setText(byId('status'), srv.statusText || (obsMode ? 'در انتظار شروع بازی (ناظر)...' : 'در انتظار شروع بازی توسط هاست...'));
          if(obsMode) renderObserverPanel(srv);
          setModalOpen('startModal', !obsMode && (mySeat === 0 || isAdminSeat0));
          updateModeHud();
          return;
        }

        setModalOpen('startModal',false);

        var relHakem = (Number(srv.hakem || 0) - baseSeat + 4) % 4;
        var relTurn = (Number(srv.turn || 0) - baseSeat + 4) % 4;

        state = {
          teamA: Number(srv.teamA || 0),
          teamB: Number(srv.teamB || 0),
          tricksA: Number(srv.tricksA || 0),
          tricksB: Number(srv.tricksB || 0),
          hakem: relHakem,
          turn: relTurn,
          rule: srv.rule || 'normal',
          trump: srv.trump || null,
          hands: [obsMode ? [] : (Array.isArray(srv.myHand) ? srv.myHand : []), [], [], []],
          trick: [],
          tricksP: rotTricks,
          totalTricksP: rotTotalTricks,
          busy: srv.phase !== 'playing',
          ended: srv.phase === 'ended',
          dealing: srv.phase === 'trump'
        };

        var trickArr = Array.isArray(srv.trick) ? srv.trick : [];
        for(var t = 0; t < trickArr.length; t++){
          var item = trickArr[t];
          state.trick.push({ player: (Number(item.player) - baseSeat + 4) % 4, card: item.card });
        }

        setText(byId('status'), srv.statusText || (srv.phase === 'trump' ? 'در حال انتخاب حکم...' : 'در حال بازی...'));
        try { updateUi(); } catch(e) { console.warn("updateUi error", e); }

        if(obsMode){
          renderObserverPanel(srv);
          setModalOpen('trumpModal', false);
        }else{
          try {
            var playableMap = {};
            var pIds = Array.isArray(srv.playableIds) ? srv.playableIds : [];
            for(var pi = 0; pi < pIds.length; pi++) playableMap[pIds[pi]] = 1;
            var myTurnPlay = srv.phase === 'playing' && Number(srv.turn) === Number(mySeat) && (!Array.isArray(srv.trick) || srv.trick.length < 4);
            var handCards = (Array.isArray(state.hands[0]) ? state.hands[0] : (Array.isArray(srv.myHand) ? srv.myHand : [])).filter(function(c){ return c && c.id; });
            var handModes = handCards.map(function(c){
              return myTurnPlay ? (playableMap[c.id] ? 'playable' : 'dim') : 'normal';
            });
            renderHand(handCards, handModes);
          } catch(e) {
            console.warn("hand render error", e);
            renderHand([], []);
          }

          // Open the trump modal only for the actual hakem of this hand
          var amHakem = (Number(srv.hakem) === Number(mySeat));
          var shouldOpenTrump = (srv.phase === 'trump') && amHakem;
          if(shouldOpenTrump){
            try { renderTrumpButtons(); } catch(e){}
            setModalOpen('trumpModal', true);
            if(srv.turnDeadline) startServerCountdown(Number(srv.turnDeadline), true);
            else {
              var fallbackDeadline = Date.now() + (Number(srv.turnSec || turnSec || 30) * 1000);
              startServerCountdown(fallbackDeadline, true);
            }
          }else{
            setModalOpen('trumpModal', false);
            if(srv.phase === 'playing' && Number(srv.turn) === Number(mySeat) && srv.turnDeadline){
              startServerCountdown(Number(srv.turnDeadline), false);
            }
          }
        }

        if(srv.phase === 'ended'){
          openEndModal(srv.winnerTeam === 'A', srv.xpSummary || null);
        }else{
          renderXpSummary(null);
          setModalOpen('endModal', false);
        }
      }

      function syncSharedRole(){
        if(!isSharedMatch || !hostCode) return;
        if(isObserver()) sendWs({type:"JOIN_OBSERVER", roomId:roomCode, hostCode:hostCode, name:playerName});
        else sendWs({type:"JOIN_HOST", code:hostCode, name:playerName});
        sendWs({type:"SYNC_MATCH", hostCode:hostCode, name:playerName});
      }

      function connectSocket(){
        if(leavingToRoom) return;
        clearTimeout(reconnectTimer);
        syncedOnRoomState = false;
        wsStatus = "connecting";
        updateModeHud();
        try{
          ws = new WebSocket(WS_URL);
          ws.onopen = function(){
            wsStatus = "online";
            syncedOnRoomState = false;
            updateModeHud();
            if(roomCode) sendWs({type:"ENTER_ROOM", roomId:roomCode, name:playerName});
            if(isSharedMatch && hostCode){
              setTimeout(function(){
                if(!leavingToRoom && ws && ws.readyState === WebSocket.OPEN && !syncedOnRoomState) syncSharedRole();
              }, 220);
            }
          };
          ws.onmessage = function(ev){
            var msg; try{ msg = JSON.parse(ev.data); }catch(e){ return; }
            if(msg && msg.type === "PONG"){
              if(typeof msg.loopLag === "number") lagDiag.loopLag = msg.loopLag;
              if(lagDiag.pingSentAt){
                var rttNow=Math.max(0, performance.now()-lagDiag.pingSentAt);
                lagDiag.pingSentAt=0;
                lagDiag.rtt=rttNow;
                if(rttNow>lagDiag.rttMax) lagDiag.rttMax=rttNow;
                if(rttNow>250){ try{ console.debug('[LAG][network/server] ping RTT '+Math.round(rttNow)+'ms'); }catch(e){} }
              }
              return;
            }
            if(msg && msg.type === "ROOM_STATE" && isSharedMatch && hostCode && !serverMatch && !syncedOnRoomState){
              syncedOnRoomState = true;
              syncSharedRole();
            }
            // Handle MATCH_START for AI tables (sets initial context, then wait for MATCH_STATE)
            if(msg && msg.type === "MATCH_START" && (msg.aiMode || window.__ADVIN_AI_HOKM__) && (!isSharedMatch || !msg.hostCode || msg.hostCode === hostCode)){
              errorRetryCount = 0;
              if(msg.role === "observer"){
                myRole = "observer";
                mySeat = -1;
              } else {
                myRole = "player";
                if(typeof msg.seat === "number") mySeat = Math.max(0, Math.min(3, Number(msg.seat)));
              }
              if(msg.targetScore) targetScore = Number(msg.targetScore) || 7;
              if(msg.turnSec) turnSec = Number(msg.turnSec) || 30;
              if(msg.specials) enabledSpecials = {
                normal: msg.specials.normal !== false,
                nars: msg.specials.nars !== false,
                tak_nars: msg.specials.tak_nars !== false,
                saras: msg.specials.saras !== false
              };
              // Force a sync if state not yet received
              setTimeout(function(){
                if(!serverMatch || (serverMatch && serverMatch.phase === "trump" && (!serverMatch.myHand || !serverMatch.myHand.length))){
                  sendWs({ type: "SYNC_MATCH", hostCode: hostCode, name: playerName, roomId: roomCode });
                }
              }, 400);
            }
            if(msg && msg.type === "MATCH_STATE" && (isSharedMatch || window.__ADVIN_AI_HOKM__) && (!isSharedMatch || !msg.hostCode || msg.hostCode === hostCode)){
              errorRetryCount = 0;
              var isAiQuery = (urlParams.get("ai") === "1" || urlParams.get("aiMode") === "1");
              var seatsArr = (msg.state && Array.isArray(msg.state.seats)) ? msg.state.seats : [];
              var mySeatByName = -1;
              for(var si = 0; si < seatsArr.length; si++){
                if(seatsArr[si] && !seatsArr[si].isBot && norm(seatsArr[si].name) === norm(playerName)){
                  mySeatByName = Number(seatsArr[si].seat);
                  break;
                }
              }
              if(mySeatByName >= 0){
                myRole = "player";
                mySeat = mySeatByName;
              } else if(isAiQuery && urlParams.get("role") === "player"){
                myRole = "player";
                mySeat = Math.max(0, Math.min(3, Number(urlParams.get("seat") || 0)));
              } else {
                if(msg.role === "observer" || msg.role === "player") myRole = msg.role;
                if(typeof msg.mySeat === "number") mySeat = msg.mySeat;
              }
              var nowP = performance.now();
              if(lagDiag.lastStateAt && !lagDiag.pendingAction){
                var stateGap = nowP - lagDiag.lastStateAt;
                if(stateGap > 0 && stateGap < 60000){
                  lagDiag.gap = stateGap;
                  if(stateGap > lagDiag.gapMax) lagDiag.gapMax = stateGap;
                  if(stateGap > 2600){ try{ console.debug('[LAG][server/bot-timer] gap between MATCH_STATE '+Math.round(stateGap)+'ms'); }catch(e){} }
                }
              }
              lagDiag.lastStateAt = nowP;
              if(lagDiag.actionAt){
                var c2s = nowP - lagDiag.actionAt;
                if(c2s >= 0 && c2s < 60000){ lagDiag.clickToState = c2s; if(c2s > lagDiag.clickToStateMax) lagDiag.clickToStateMax = c2s; }
                lagDiag.actionAt = 0;
                lagDiag.pendingAction = false;
              }
              applyServerMatchState(msg.state);
              var renderDone = performance.now() - nowP;
              lagDiag.renderMs = renderDone;
              if(renderDone > lagDiag.renderMax) lagDiag.renderMax = renderDone;
              if(renderDone > 50){ try{ console.debug('[LAG][device/render] applyServerMatchState took '+Math.round(renderDone)+'ms'); }catch(e){} }
            }
            if(msg && msg.type === "GAME_CHAT" && msg.hostCode === hostCode){
              appendGameChat(msg.from || "بازیکن", msg.text || "", msg.seat);
            }
            if(msg && msg.type === "CANCEL_VOTE_UPDATE" && msg.hostCode === hostCode){
              var isRevoked = Boolean(msg.revoked);
              if(norm(msg.voter) === norm(playerName)){
                hasVotedCancel = !isRevoked;
              }
              cancelVotedSeats = {};
              if(Array.isArray(msg.cancelVotesSeats)){
                for(var ci = 0; ci < msg.cancelVotesSeats.length; ci++){
                  cancelVotedSeats[Number(msg.cancelVotesSeats[ci])] = true;
                }
              }
              if(!isRevoked && typeof msg.voterSeat === 'number' && msg.voterSeat >= 0){
                cancelVotedSeats[Number(msg.voterSeat)] = true;
              }
              updateCancelVoteButton(msg.votesCount, msg.required || 3);
              syncCancelBadges();
              appendGameChat(
                "سیستم",
                (msg.voter || "بازیکن") + (isRevoked ? " درخواست لغو بازی را پس گرفت " : " درخواست لغو بازی داد ") + "(" + msg.votesCount + "/" + (msg.required || 3) + ")."
              );
            }
            if(msg && msg.type === "MATCH_CANCELLED" && msg.hostCode === hostCode){
              showNoticeAndExit("بازی لغو شد", msg.message || "بازی لغو شد. هیچ جریمه و امتیازی ثبت نشد.");
            }
            if(msg && msg.type === "PLAYER_LEFT_PENALTY" && msg.hostCode === hostCode){
              var leftName = msg.leftPlayer || "یک بازیکن";
              var penalty = Number(msg.penalty || 50);
              showNoticeAndExit(
                "خروج بازیکن از بازی",
                leftName + " از بازی خارج شد. همه بازیکنان ۰ امتیاز و ۰ XP از این بازی گرفتند و " + penalty + " امتیاز از " + leftName + " کم شد."
              );
            }
            if(msg && msg.type === "ERROR" && isSharedMatch){
              if(!serverMatch && errorRetryCount < 2){
                errorRetryCount++;
                setTimeout(function(){ if(!leavingToRoom && !serverMatch) sendWs({type:"SYNC_MATCH", hostCode:hostCode, name:playerName}); }, 700);
              } else if(msg.message){
                alert(msg.message);
              }
            }
          };
          ws.onclose = function(){ wsStatus = "offline"; updateModeHud(); if(!leavingToRoom) reconnectTimer = setTimeout(connectSocket, 3000); };
          ws.onerror = function(){ wsStatus = "offline"; updateModeHud(); };
        }catch(e){ wsStatus = "offline"; updateModeHud(); }
      }

      function syncSelectionsFromUi(){
        var inputs=document.querySelectorAll('input[name="targetScore"]');
        for(var i=0;i<inputs.length;i++) if(inputs[i].checked){ targetScore = Number(inputs[i].value) || 7; break; }
        enabledSpecials = {
          normal: !!(byId('optNormal') && byId('optNormal').checked),
          nars: !!(byId('optNars') && byId('optNars').checked),
          tak_nars: !!(byId('optTakNars') && byId('optTakNars').checked),
          saras: !!(byId('optSaras') && byId('optSaras').checked)
        };
        if(!enabledSpecials.normal && !enabledSpecials.nars && !enabledSpecials.tak_nars && !enabledSpecials.saras){
          enabledSpecials.normal = true;
          if(byId('optNormal')) byId('optNormal').checked = true;
        }
      }

      function finalizeRound(rule,suit){
        if(isObserver()) return;
        if(isSharedMatch){
          lagDiag.actionAt = performance.now();
          lagDiag.pendingAction = true;
          setModalOpen('trumpModal',false);
          sendWs({ type:"MATCH_ACTION", roomId:roomCode, hostCode:hostCode, name:playerName, action:{ type:"pick_trump", rule:rule, suit:suit } });
          return;
        }
        clearTurnTimers();setModalOpen('trumpModal',false);
        state.rule=rule;state.trump=rule==='normal'?suit:null;updateModeHud();
        var deckRest = state.deckRest.slice();
        for(var i=0;i<4;i++){
          state.hands[i] = state.hands[i].concat(deckRest.splice(0,8)).sort(function(a,b){
            return (SUITS.indexOf(a.suit)-SUITS.indexOf(b.suit))||(powerOf(a.rank)-powerOf(b.rank));
          });
        }
        state.turn=state.hakem;state.busy=false;state.dealing=false;nextTurn();
      }

      function allowedCards(p){return CORE.allowedCards(state.hands[p],state.lead);}
      function isTrickEntryBetter(cur,win){return CORE.isTrickEntryBetter(state,cur,win);}
      function trickWinner(){return CORE.trickWinner(state);}
      function chooseBotTrumpLocal(hand,specials){return CORE.chooseBotTrump(hand,specials);}
      function pickBotCard(p){return CORE.pickBotCard(state,p);}
      function playCard(p,id){
        if(isObserver()) return;
        if(isSharedMatch){
          if(p!==0||!serverMatch||serverMatch.phase!=='playing'||serverMatch.turn!==mySeat)return;
          if(Array.isArray(serverMatch.trick) && serverMatch.trick.length>=4)return;
          lagDiag.actionAt = performance.now();
          lagDiag.pendingAction = true;
          sendWs({ type:"MATCH_ACTION", hostCode:hostCode, name:playerName, action:{ type:"play_card", cardId:id } });
          return;
        }
        if(!state||state.ended||state.busy||state.turn!==p)return;
        var allow=allowedCards(p),idx=-1;
        for(var i=0;i<state.hands[p].length;i++)if(state.hands[p][i].id===id){idx=i;break;}
        if(idx===-1||!allow.some(function(c){return c.id===id;}))return;
        clearTurnTimers();
        var card=state.hands[p].splice(idx,1)[0];
        if(!Array.isArray(state.playLog))state.playLog=[];
        if(!Array.isArray(state.voids))state.voids=[{},{},{},{}];
        if(state.trick.length>0 && card.suit!==state.lead)state.voids[p][state.lead]=true;
        state.playLog.push({seat:p,suit:card.suit,rank:card.rank});
        if(!state.lead)state.lead=card.suit;
        state.trick.push({player:p,card:card});
        if(state.trick.length===4){updateUi();state.busy=true;var seq=matchSeq;botTimer=setTimeout(function(){if(seq===matchSeq)resolveTrick();},TRICK_RESOLVE_MS);}
        else{state.turn=(state.turn+1)%4;nextTurn();}
      }
      function resolveTrick(){
        var win=trickWinner();
        state.tricksP[win.player]++;
        state.totalTricksP[win.player]=(state.totalTricksP[win.player]||0)+1;
        if(win.player%2===0)state.tricksA++;else state.tricksB++;state.trick=[];state.lead=null;
        if(state.tricksA>=7||state.tricksB>=7){
          var ht=state.hakem%2===0;
          if(state.tricksA>=7){state.teamA+=(state.tricksB===0?(ht?2:3):1);if(!ht)state.hakem=(state.hakem+1)%4;}
          else{state.teamB+=(state.tricksA===0?(ht?3:2):1);if(ht)state.hakem=(state.hakem+1)%4;}
          updateUi();
          if(state.teamA>=targetScore||state.teamB>=targetScore){
            clearTurnTimers();state.ended=true;
            var team1Won=state.teamA>=targetScore;
            var matchDelta=targetScore===3?(team1Won?5:-4):(targetScore===5?(team1Won?10:-9):(team1Won?15:-14));
            var rankedSeats=[0,1,2,3].slice().sort(function(a,b){
              return (state.totalTricksP[b]||0)-(state.totalTricksP[a]||0)||(a-b);
            });
            var trickPtsMap={};
            var rewards=[4,3,2,1];
            var idx=0;
            while(idx<rankedSeats.length){
              var j=idx+1;
              while(j<rankedSeats.length && (state.totalTricksP[rankedSeats[j]]||0)===(state.totalTricksP[rankedSeats[idx]]||0))j++;
              var sum=0;
              for(var k=idx;k<j;k++)sum+=rewards[Math.min(k,rewards.length-1)];
              var avg=sum/(j-idx);
              for(var k=idx;k<j;k++)trickPtsMap[rankedSeats[k]]=avg;
              idx=j;
            }
            var localSummary={
              winnerTeam:team1Won?'A':'B',
              isKot:false,
              players:[0,1,2,3].map(function(i){
                var team=i%2===0?'A':'B';
                var won=team1Won?(team==='A'):(team==='B');
                var earned=(trickPtsMap[i]||0)+matchDelta;
                return{name:NAMES[i],uid:'-',level:1,won:won,totalTricks:state.totalTricksP[i]||0,deltaXp:won?100:25,matchEarnedScore:earned,ladderDelta:earned,ladderPoints:0};
              })
            };
            openEndModal(team1Won, localSummary);
            return;
          }
          dealRound();return;
        }
        state.turn=win.player;state.busy=false;nextTurn();
      }
      function dealRound(){
        var seq=matchSeq;clearTurnTimers();freshCardIds={};var deck=makeUniqueDeck();
        state.hands=[deck.slice(0,5),deck.slice(5,10),deck.slice(10,15),deck.slice(15,20)];
        state.deckRest=deck.slice(20,52);
        state.trump=null;state.rule='normal';state.trick=[];state.lead=null;state.playLog=[];state.voids=[{},{},{},{}];state.tricksA=0;state.tricksB=0;state.tricksP=[0,0,0,0];state.busy=true;state.dealing=true;
        updateUi();
        if(state.hakem===0){
          setText(byId('status'),'۵ برگ پخش شد؛ حکم بزنید');
          renderTrumpButtons();setModalOpen('trumpModal',true);
          trumpDeadline=Date.now()+HUMAN_TURN_MS;
          turnTick=setInterval(function(){
            var rem=trumpDeadline-Date.now();
            var tp=byId('trumpTimerPill');
            if(tp){
              setClass(tp,'trump-timer-wrap show'+(rem<=5000?' warn':''));
              setText(byId('trumpTimerText'),Math.max(0,Math.ceil(rem/1000))+'s');
              setStyleWidth(byId('trumpTimerBar'),Math.max(0,Math.min(100,(rem/HUMAN_TURN_MS)*100)));
            }
            if(rem<=0){
              clearInterval(turnTick);
              var autoPick=chooseBotTrumpLocal(state.hands[0],enabledSpecials);
              finalizeRound(autoPick.rule,autoPick.suit);
            }
          },250);
        }else{
          botTimer=setTimeout(function(){
            if(seq!==matchSeq)return;
            var pick=chooseBotTrumpLocal(state.hands[state.hakem],enabledSpecials);
            finalizeRound(pick.rule,pick.suit);
          },botDelay('trump'));
        }
      }
      function nextTurn(){
        if(isSharedMatch)return;
        clearTurnTimers();updateUi();if(!state||state.ended||state.busy)return;var p=state.turn,seq=matchSeq;
        if(p===0){
          setText(byId('status'),'نوبت شما');turnDeadline=Date.now()+HUMAN_TURN_MS;
          turnTick=setInterval(function(){
            if(seq!==matchSeq||!state||state.ended||state.busy||state.turn!==0){clearInterval(turnTick);return;}
            var rem=turnDeadline-Date.now(),pill=byId('tm0');
            if(pill){
              setClass(pill,'timer-pill show'+(rem<=5000?' warn':''));
              setText(byId('tv0'),Math.max(0,Math.ceil(rem/1000))+'s');
              setStyleWidth(byId('tf0'),Math.max(0,Math.min(100,(rem/HUMAN_TURN_MS)*100)));
            }
            if(rem<=0){clearInterval(turnTick);var c=allowedCards(0)[0];if(c)playCard(0,c.id);}
          },250);
        }else{
          botTimer=setTimeout(function(){if(seq===matchSeq){var c=pickBotCard(p);if(c)playCard(p,c.id);}},botDelay('card'));
        }
      }
      function renderPatternCard(c,mode){
        var lbl=RLABEL[c.rank]||String(c.rank),bellyTop=c.rank===13?'♛':lbl,suitLbl=SUIT_NAME[c.suit]||'';
        var cls=handModeClass(c,mode);
        return'<div class="'+cls+'" data-card-id="'+c.id+'"><div class="top-rank"><span>'+lbl+'</span><span class="suit-lbl">'+suitLbl+'</span></div><div class="belly"><span>'+bellyTop+'</span><span class="suit-mid">'+suitLbl+'</span></div></div>';
      }
      function handModeClass(c,mode){return 'p-card s-'+c.suit+(mode==='playable'?' playable':mode==='dim'?' dim':'');}
      function renderHand(cards,modes){
        var hr=byId('handRow');if(!hr)return;
        cards=Array.isArray(cards)?cards:[];
        var ids=[];
        for(var i=0;i<cards.length;i++)ids.push(cards[i].id);
        var key=ids.join('|');
        if(key!==lastHandKey || hr.getAttribute('data-hand-view')!=='cards'){
          var html='';
          for(var j=0;j<cards.length;j++)html+=renderPatternCard(cards[j],(modes&&modes[j])||'normal');
          hr.innerHTML=html;
          hr.setAttribute('data-hand-view','cards');
          lastHandKey=key;
          lastHandHtml=html;
          return;
        }
        var nodes=hr.children;
        for(var k=0;k<cards.length&&k<nodes.length;k++){
          var c=cards[k],mode=(modes&&modes[k])||'normal';
          var cls=handModeClass(c,mode);
          if(nodes[k].className!==cls)nodes[k].className=cls;
          if(nodes[k].getAttribute('data-card-id')!==c.id)nodes[k].setAttribute('data-card-id',c.id);
        }
      }
      function updateUi(){
        if(!state)return;
        updateModeHud();
        var obsMode=isObserver();
        var trumpLabel=state.rule==='saras'?'سرس':state.rule==='nars'?'نرس':state.rule==='tak_nars'?'تک‌نرس':(state.trump?SUIT_NAME[state.trump]:'');
        var team1Holder=(state.hakem%2===0)?state.hakem:0,team2Holder=(state.hakem%2===1)?state.hakem:1;
        for(var i=0;i<4;i++){
          var node=byId('node'+i);if(!node)continue;
          var isHakem=state.hakem===i;
          var nodeCls='player-node'+(i===0?' bot-seat':i===2?' top-seat':'')+(isHakem?' hakem':'')+(!state.ended&&!state.dealing&&state.turn===i?' turn':'');
          if(node.className!==nodeCls) node.className=nodeCls;
          var av=node.querySelector('.avatar');
          if(av && av.textContent)av.textContent='';
          setText(byId('tb'+i),state.tricksP[i]);
          var tag=byId('tt'+i);
          if(tag){
            if(isHakem&&trumpLabel){setText(tag,trumpLabel);setClass(tag,'trump-tag show');}
            else{setText(tag,'');setClass(tag,'trump-tag');}
          }
          var sc=byId('sc'+i);
          if(sc){
            if(i===team1Holder){setText(sc,'تیم ۱: '+state.teamA+' دست');setClass(sc,'score-chip show');}
            else if(i===team2Holder){setText(sc,'تیم ۲: '+state.teamB+' دست');setClass(sc,'score-chip show');}
            else{setText(sc,'');setClass(sc,'score-chip');}
          }
          var tw=byId('tw'+i);
          if(tw){
            if(i===team1Holder&&state.tricksA>0){setText(tw,state.tricksA+' دست‌های گرفته شده');setClass(tw,'team-won-text show');}
            else if(i===team2Holder&&state.tricksB>0){setText(tw,state.tricksB+' دست‌های گرفته شده');setClass(tw,'team-won-text show');}
            else{setText(tw,'');setClass(tw,'team-won-text');}
          }
          var tagEl=node.querySelector('.name-tag');
          if(tagEl){
            if(i===0 && obsMode) setText(tagEl,NAMES[i]+' (ناظر)');
            else setText(tagEl,NAMES[i]+(i===0?' ('+state.hands[0].length+')':''));
          }
        }
        var slots={0:'',1:'',2:'',3:''};
        for(var k=0;k<state.trick.length;k++){var x=state.trick[k];slots[x.player]=renderPatternCard(x.card,'normal');}
        for(var si2=0;si2<4;si2++){ if(slots[si2]!==lastSlotHtml[si2]){ byId('slot'+si2).innerHTML=slots[si2]; lastSlotHtml[si2]=slots[si2]; } }
        if(typeof syncCancelBadges==='function')syncCancelBadges();
        if(!isSharedMatch){
          var myTurn=!state.ended&&!state.busy&&state.turn===0,allow=myTurn?allowedCards(0):[],map={};
          for(var j=0;j<allow.length;j++)map[allow[j].id]=1;
          renderHand(state.hands[0],state.hands[0].map(function(c){return myTurn?(map[c.id]?'playable':'dim'):'normal';}));
        }
      }
      window.pickHokmTrump=function(rule,suit){if(isObserver())return;try{finalizeRound(rule,suit);}catch(e){console.error(e);}};
      byId('startBtn').addEventListener('click',function(){
        syncSelectionsFromUi();
        setModalOpen('startModal',false);
        if(isSharedMatch){
          sendWs({
            type:"START_MATCH",
            roomId:roomCode,
            hostCode:hostCode,
            name:playerName,
            targetScore:targetScore,
            turnSec:turnSec,
            specials:enabledSpecials,
            forceNew:true
          });
          return;
        }
        matchSeq++;
        hasVotedCancel=false;
        cancelVotedSeats={};
        syncCancelBadges();
        updateCancelVoteButton(0,3);
        state={teamA:0,teamB:0,hakem:Math.floor(Math.random()*4),trump:null,rule:'normal',hands:[[],[],[],[]],deckRest:[],trick:[],lead:null,playLog:[],voids:[{},{},{},{}],turn:0,tricksA:0,tricksB:0,tricksP:[0,0,0,0],totalTricksP:[0,0,0,0],busy:false,ended:false,dealing:false};
        dealRound();
      });

      byId('cancelVoteBtn').addEventListener('click',function(){
        if(!isSharedMatch || isObserver()) return;
        sendWs({ type:"VOTE_CANCEL_MATCH", roomId:roomCode, hostCode:hostCode, name:playerName });
      });

      byId('gameChatForm').addEventListener('submit',function(e){
        e.preventDefault();
        var inp = byId('gameChatInput');
        if(!inp) return;
        sendGameChatText(inp.value);
        inp.value = '';
      });

      ['topBackRoomBtn','modalBackRoomBtn'].forEach(function(id){
        byId(id).addEventListener('click',function(){setModalOpen('leaveConfirmModal',true);});
      });
      ['endBackRoomBtn','closedBackRoomBtn','noticeBackRoomBtn'].forEach(function(id){
        byId(id).addEventListener('click',function(){
          leavingToRoom=true;clearTurnTimers();clearTimeout(reconnectTimer);
          try{if(ws)ws.close();}catch(e){}
          location.href=roomReturnUrl();
        });
      });
      byId('confirmLeaveNoBtn').addEventListener('click',function(){setModalOpen('leaveConfirmModal',false);});
      byId('confirmLeaveYesBtn').addEventListener('click',function(){
        leavingToRoom=true;clearTurnTimers();clearTimeout(reconnectTimer);
        if(isSharedMatch && hostCode && !isObserver()){
          sendWs({ type:"LEAVE_MATCH_PENALTY", roomId:roomCode, hostCode:hostCode, name:playerName });
        }
        setTimeout(function(){
          try{if(ws)ws.close();}catch(e){}
          location.href=roomReturnUrl();
        }, 120);
      });
      window.addEventListener('beforeunload',function(){
        leavingToRoom=true;
        clearTurnTimers();
        clearTimeout(reconnectTimer);
      });

      (function(){
        var hr=byId('handRow');
        if(!hr) return;
        hr.addEventListener('click',function(e){
          if(isObserver()) return;
          var el=e.target;
          while(el && el!==hr && !(el.classList && el.classList.contains('p-card'))) el=el.parentNode;
          if(!el || el===hr || !el.classList) return;
          if(!el.classList.contains('playable')) return;
          var cid=el.getAttribute('data-card-id');
          if(cid) playCard(0,cid);
        });
      })();
      initQuickChat();
      if(isSharedMatch){
        setModalOpen('startModal',false);
        byId('status').textContent='در حال اتصال به میز AI...';
        updateCancelVoteButton(0,3);
      }else{
        setModalOpen('startModal',true);
      }
      updateModeHud();
      connectSocket();
    })();
